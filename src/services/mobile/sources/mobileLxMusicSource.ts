// src/services/mobile/sources/mobileLxMusicSource.ts
// 鸿蒙手机版洛雪自定义源（lxmusic）完整多脚本库运行时：
// - 支持系统文件选择器多选批量导入 (.js / .json / .txt)
// - 支持多行 URL 批量下载导入
// - 支持直接粘贴 JS / { script } JSON 包装导入
// - 自动解析 @name / @version / @author / @description 注释头，支持启用/停用/设为主源/删除
// - 持久化至 localStorage + PreferencesVault（自动兼容迁移 v1 单脚本）

import { registerOnlineMusicProvider } from '../../onlineMusic/providerRegistry';
import type { OnlineMusicProvider, OnlineProviderId } from '../../../types/onlineMusic';
import type { SongResult, UnifiedSong } from '../../../types';
import { md5Hex } from './mobileMd5';

const LX_ID = 'lxmusic' as OnlineProviderId;
const LX_SCRIPT_V1_KEY = 'folia_mobile_lx_script_v1';
export const LX_SCRIPTS_V2_KEY = 'folia_mobile_lx_scripts_v2';

export interface MobileLxScriptRecord {
    id: string;
    name: string;
    version?: string;
    author?: string;
    description?: string;
    code: string;
    enabled: boolean;
    primary: boolean;
    importedAt: number;
    fileName?: string;
    platforms: string[];
}

interface MobileBridge {
    httpFetch?: (req: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        timeoutMs?: number;
        allowSelfSigned?: boolean;
    }) => Promise<{ ok: boolean; status: number; headers: Record<string, string>; body: string; error?: string }>;
    pickTextFiles?: (maxSelect?: number, extensions?: string[]) => Promise<Array<{ name: string; content: string; size: number }>>;
    vaultGet?: (key: string) => Promise<string | null>;
    vaultSet?: (key: string, value: string) => Promise<boolean>;
}

const getBridge = (): MobileBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileBridge }).foliaMobile
        : undefined
);

type LxRequestHandler = (payload: { source: string; action: string; info: Record<string, unknown> }) => Promise<unknown>;

interface RuntimeEntry {
    record: MobileLxScriptRecord;
    handler: LxRequestHandler | null;
}

let runtimeEntries: RuntimeEntry[] = [];

function normalizeLxCode(raw: string): string {
    const text = raw.replace(/^\uFEFF/, '').trim();
    if (text.startsWith('{') && text.endsWith('}')) {
        try {
            const wrapped = JSON.parse(text) as Record<string, unknown>;
            for (const key of ['script', 'source', 'code', 'js', 'rawScript']) {
                const value = wrapped[key];
                if (typeof value === 'string' && value.trim().length > 0) return value.trim();
            }
        } catch {
            // not JSON wrapper
        }
    }
    return text;
}

function parseLxHeader(code: string, fallbackName: string): { name: string; version?: string; author?: string; description?: string } {
    const info: { name: string; version?: string; author?: string; description?: string } = {
        name: fallbackName.replace(/\.(js|json|txt)$/i, '').trim().slice(0, 48) || '自定义音源',
    };
    const header = code.slice(0, 4000);
    const block = /\/\*\*?([\s\S]*?)\*\//.exec(header);
    const pattern = /@(\w+)[ \t]+(.+)/g;
    for (let m = pattern.exec(block ? block[1] : ''); m; m = pattern.exec(block ? block[1] : '')) {
        const val = m[2].trim();
        if (m[1] === 'name' && val) info.name = val.slice(0, 48);
        else if (m[1] === 'version') info.version = val.slice(0, 32);
        else if (m[1] === 'author') info.author = val.slice(0, 48);
        else if (m[1] === 'description') info.description = val.slice(0, 120);
    }
    return info;
}

function readRecords(): MobileLxScriptRecord[] {
    try {
        const raw = localStorage.getItem(LX_SCRIPTS_V2_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as MobileLxScriptRecord[];
            if (Array.isArray(parsed)) return parsed;
        }
    } catch {
        // ignore
    }
    // 自动迁移旧版单脚本
    try {
        const v1 = localStorage.getItem(LX_SCRIPT_V1_KEY) || '';
        if (v1.trim()) {
            const code = normalizeLxCode(v1);
            const hdr = parseLxHeader(code, '已迁移自定义源');
            const migrated: MobileLxScriptRecord[] = [{
                id: 'lx_migrated_1',
                name: hdr.name,
                version: hdr.version,
                author: hdr.author,
                description: hdr.description,
                code,
                enabled: true,
                primary: true,
                importedAt: Date.now(),
                platforms: ['tx', 'wy', 'kg', 'kw'],
            }];
            saveRecords(migrated);
            return migrated;
        }
    } catch {
        // ignore
    }
    return [];
}

function saveRecords(records: MobileLxScriptRecord[]): void {
    const raw = JSON.stringify(records);
    try {
        localStorage.setItem(LX_SCRIPTS_V2_KEY, raw);
    } catch {
        // ignore
    }
    void getBridge()?.vaultSet?.(LX_SCRIPTS_V2_KEY, raw)?.catch(() => undefined);
}

function compileLxScript(
    code: string,
    scriptMeta?: { name?: string; version?: string; author?: string; description?: string },
): { ok: boolean; handler: LxRequestHandler | null; platforms: string[]; error?: string } {
    const clean = normalizeLxCode(code);
    if (clean.length < 30 || /^\s*<(!doctype|html)/i.test(clean)) {
        return { ok: false, handler: null, platforms: [], error: '内容不是有效的洛雪 JS 脚本' };
    }
    try {
        const listeners = new Map<string, LxRequestHandler>();
        let declaredPlatforms: string[] = [];
        const lxApi = {
            version: '2.0.0',
            env: 'mobile',
            currentScriptInfo: {
                name: scriptMeta?.name ?? '自定义音源',
                version: scriptMeta?.version ?? '',
                author: scriptMeta?.author ?? '',
                description: scriptMeta?.description ?? '',
                rawScript: clean,
            },
            EVENT_NAMES: {
                request: 'request',
                inited: 'inited',
                updateAlert: 'updateAlert',
            },
            on: (eventName: string, handler: LxRequestHandler) => {
                if (typeof handler === 'function') listeners.set(eventName, handler);
            },
            send: (eventName: string, data: unknown) => {
                if (eventName === 'inited' && data && typeof data === 'object') {
                    const sources = (data as { sources?: Record<string, unknown> }).sources;
                    if (sources && typeof sources === 'object') {
                        declaredPlatforms = Object.keys(sources);
                    }
                }
                return Promise.resolve();
            },
            request: (
                url: string,
                options: { method?: string; headers?: Record<string, string>; body?: unknown; form?: Record<string, unknown>; json?: unknown; timeout?: number } | undefined,
                callback: (err: Error | null, resp?: { statusCode: number; headers: Record<string, string>; body: unknown }, body?: unknown) => void,
            ) => {
                const bridge = getBridge();
                if (!bridge?.httpFetch) {
                    callback(new Error('httpFetch unavailable'));
                    return () => undefined;
                }
                const headers: Record<string, string> = { ...(options?.headers ?? {}) };
                const hasCt = Object.keys(headers).some(k => k.toLowerCase() === 'content-type');
                let bodyStr: string | undefined;
                if (options?.form && typeof options.form === 'object') {
                    const params = new URLSearchParams();
                    for (const [k, v] of Object.entries(options.form)) {
                        params.append(k, v === undefined || v === null ? '' : String(v));
                    }
                    bodyStr = params.toString();
                    if (!hasCt) headers['Content-Type'] = 'application/x-www-form-urlencoded';
                } else if (options?.json !== undefined) {
                    bodyStr = JSON.stringify(options.json);
                    if (!hasCt) headers['Content-Type'] = 'application/json';
                } else if (options?.body !== undefined && options?.body !== null) {
                    bodyStr = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
                }
                void bridge.httpFetch({
                    url,
                    method: options?.method ?? 'GET',
                    headers,
                    body: bodyStr,
                    timeoutMs: options?.timeout ?? 15000,
                    allowSelfSigned: true,
                }).then(
                    (res) => {
                        if (!res || res.status === 0) {
                            callback(new Error((res && res.error) || 'network error'));
                            return;
                        }
                        let parsed: unknown = res.body;
                        try {
                            parsed = JSON.parse(res.body);
                        } catch {
                            // keep text
                        }
                        callback(null, { statusCode: res.status, headers: res.headers, body: parsed }, parsed);
                    },
                    (err) => callback(err instanceof Error ? err : new Error(String(err))),
                );
                return () => undefined;
            },
            utils: {
                buffer: {
                    from: (input: string | Uint8Array | ArrayLike<number>, encoding = 'utf8') => {
                        if (input instanceof Uint8Array) return new Uint8Array(input);
                        if (typeof input !== 'string') return Uint8Array.from(input);
                        const enc = String(encoding || 'utf8').toLowerCase();
                        if (enc === 'base64') {
                            const bin = atob(input.replace(/\s+/g, ''));
                            const out = new Uint8Array(bin.length);
                            for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
                            return out;
                        }
                        if (enc === 'hex') {
                            const clean = input.replace(/[^0-9a-f]/gi, '');
                            const len = Math.floor(clean.length / 2);
                            const out = new Uint8Array(len);
                            for (let i = 0; i < len; i += 1) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
                            return out;
                        }
                        return new TextEncoder().encode(input);
                    },
                    bufToString: (buf: Uint8Array, format = 'utf8') => {
                        const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
                        const fmt = String(format || 'utf8').toLowerCase();
                        if (fmt === 'hex') {
                            let hex = '';
                            for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
                            return hex;
                        }
                        if (fmt === 'base64') {
                            let bin = '';
                            const chunk = 0x8000;
                            for (let i = 0; i < bytes.length; i += chunk) {
                                bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
                            }
                            return btoa(bin);
                        }
                        return new TextDecoder().decode(bytes);
                    },
                },
                crypto: {
                    md5: (str: string) => md5Hex(String(str)),
                    randomBytes: (size: number) => {
                        const n = Math.max(0, Math.floor(Number(size) || 0));
                        const arr = new Uint8Array(n);
                        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
                            crypto.getRandomValues(arr);
                        } else {
                            for (let i = 0; i < n; i += 1) arr[i] = Math.floor(Math.random() * 256);
                        }
                        return arr;
                    },
                },
            },
        };

        const sandboxOverlay: Record<PropertyKey, unknown> = { lx: lxApi };
        const sandboxGlobal = new Proxy(sandboxOverlay, {
            has(target, prop) {
                return prop in target || prop in globalThis;
            },
            get(target, prop) {
                if (prop in target) return target[prop];
                const val = Reflect.get(globalThis, prop);
                if (typeof val === 'function' && !/^[A-Z]/.test(String(prop))) {
                    return val.bind(globalThis);
                }
                return val;
            },
            set(target, prop, value) {
                target[prop] = value;
                return true;
            },
        });
        const run = new Function('lx', 'globalThis', clean);
        run(lxApi, sandboxGlobal);
        const handler = listeners.get('request') ?? null;
        return {
            ok: true,
            handler,
            platforms: declaredPlatforms.length > 0 ? declaredPlatforms : ['tx', 'wy', 'kg', 'kw'],
        };
    } catch (err) {
        return { ok: false, handler: null, platforms: [], error: err instanceof Error ? err.message : String(err) };
    }
}

function reloadRuntime(records?: MobileLxScriptRecord[]): void {
    const list = records ?? readRecords();
    runtimeEntries = list.map((record) => {
        if (!record.enabled) return { record, handler: null };
        const compiled = compileLxScript(record.code, {
            name: record.name,
            version: record.version,
            author: record.author,
            description: record.description,
        });
        return { record, handler: compiled.handler };
    });
}

export function listLxScripts(): Array<Omit<MobileLxScriptRecord, 'code'> & { codeLength: number }> {
    return readRecords().map(({ code, ...rest }) => ({ ...rest, codeLength: code.length }));
}

export function getLxScriptInfo(): { loaded: boolean; name: string; length: number; count: number } {
    const list = readRecords();
    const active = list.find(x => x.primary && x.enabled) ?? list.find(x => x.enabled);
    return {
        loaded: Boolean(active),
        name: active ? active.name : '',
        length: active ? active.code.length : 0,
        count: list.length,
    };
}

export function importLxScriptCode(rawText: string, fileName = '粘贴脚本.js'): { ok: boolean; record?: MobileLxScriptRecord; error?: string } {
    const code = normalizeLxCode(rawText);
    const hdr = parseLxHeader(code, fileName);
    const compiled = compileLxScript(code, hdr);
    if (!compiled.ok) return { ok: false, error: compiled.error };
    const list = readRecords();
    const hasPrimary = list.some(x => x.primary);
    const rec: MobileLxScriptRecord = {
        id: `lx_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        name: hdr.name,
        version: hdr.version,
        author: hdr.author,
        description: hdr.description,
        code,
        enabled: true,
        primary: !hasPrimary,
        importedAt: Date.now(),
        fileName,
        platforms: compiled.platforms,
    };
    const next = [rec, ...list].slice(0, 32);
    saveRecords(next);
    reloadRuntime(next);
    return { ok: true, record: rec };
}

export async function importLxScriptsFromFiles(): Promise<{ imported: number; failed: string[] }> {
    const bridge = getBridge();
    if (!bridge?.pickTextFiles) return { imported: 0, failed: ['当前版本不支持文件选择器'] };
    const files = await bridge.pickTextFiles(50, ['.js', '.json', '.txt']);
    let imported = 0;
    const failed: string[] = [];
    for (const f of files) {
        const res = importLxScriptCode(f.content, f.name);
        if (res.ok) imported += 1;
        else failed.push(`${f.name}: ${res.error || '解析失败'}`);
    }
    return { imported, failed };
}

export async function importLxScriptsFromUrls(multilineUrls: string): Promise<{ imported: number; failed: string[] }> {
    const bridge = getBridge();
    if (!bridge?.httpFetch) return { imported: 0, failed: ['网络桥不可用'] };
    const urls = multilineUrls
        .split(/[\r\n\s]+/)
        .map(s => s.trim())
        .filter(s => /^https?:\/\//i.test(s));
    let imported = 0;
    const failed: string[] = [];
    for (const url of urls) {
        try {
            const resp = await bridge.httpFetch({ url, method: 'GET', timeoutMs: 20000, allowSelfSigned: true });
            if (!resp.ok || !resp.body) {
                failed.push(`${url}: HTTP ${resp.status}`);
                continue;
            }
            const nameGuess = url.split('?')[0].split('/').pop() || '远程音源.js';
            let decodedName = nameGuess;
            try {
                decodedName = decodeURIComponent(nameGuess);
            } catch {
                decodedName = nameGuess;
            }
            const res = importLxScriptCode(resp.body, decodedName);
            if (res.ok) imported += 1;
            else failed.push(`${url}: ${res.error || '解析失败'}`);
        } catch (err) {
            failed.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return { imported, failed };
}

export function toggleLxScript(id: string, enabled: boolean): void {
    const next = readRecords().map(r => (r.id === id ? { ...r, enabled } : r));
    saveRecords(next);
    reloadRuntime(next);
}

export function setPrimaryLxScript(id: string): void {
    const next = readRecords().map(r => ({ ...r, primary: r.id === id, enabled: r.id === id ? true : r.enabled }));
    saveRecords(next);
    reloadRuntime(next);
}

export function removeLxScript(id: string): void {
    const next = readRecords().filter(r => r.id !== id);
    if (next.length > 0 && !next.some(r => r.primary)) next[0].primary = true;
    saveRecords(next);
    reloadRuntime(next);
}

export function loadLxScript(scriptText: string, name = '自定义源'): { ok: boolean; error?: string } {
    if (!scriptText.trim()) return { ok: false, error: '请输入脚本文本' };
    return importLxScriptCode(scriptText, name);
}

export async function resolveLxMusicUrl(source: string, songInfo: Record<string, unknown>, quality = '320k'): Promise<string | null> {
    if (runtimeEntries.length === 0) reloadRuntime();
    const ordered = runtimeEntries
        .filter(e => e.record.enabled && e.handler)
        .sort((a, b) => (b.record.primary ? 1 : 0) - (a.record.primary ? 1 : 0));
    for (const entry of ordered) {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        try {
            const timeoutPromise = new Promise<never>((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error('lx script timeout')), 12000);
            });
            const res = await Promise.race([
                Promise.resolve(entry.handler!({
                    source,
                    action: 'musicUrl',
                    info: { musicInfo: songInfo, type: quality },
                })),
                timeoutPromise,
            ]);
            if (typeof res === 'string' && /^https?:\/\//i.test(res)) return res;
        } catch {
            // try next script
        } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
        }
    }
    return null;
}

export function registerMobileLxMusicSource(): void {
    reloadRuntime();

    const provider: OnlineMusicProvider = {
        id: LX_ID,
        displayName: '洛雪源',
        shortName: '洛雪',
        capabilities: {
            search: false,
            playback: true,
            lyrics: false,
            auth: false,
            userLibrary: false,
            playlists: false,
            albums: false,
            artists: false,
            recommendations: false,
            mutations: false,
            wordByWordLyrics: false,
        },
        normalizeSong: (raw: unknown) => raw as UnifiedSong,
        playback: {
            getAudioSource: async (song: SongResult) => {
                const info = song as unknown as { source?: string; sourceSongId?: string; title?: string; artist?: string };
                const url = await resolveLxMusicUrl('tx', {
                    songmid: info.sourceSongId || song.id,
                    name: info.title || '',
                    singer: info.artist || '',
                });
                return url ? { url, fetchedAt: Date.now(), quality: 'high' } : null;
            },
        } as unknown as OnlineMusicProvider['playback'],
    };
    registerOnlineMusicProvider(provider);
    // 启动异步从 PreferencesVault 回读洛雪脚本库（防 WebView 清理 localStorage 丢脚本）
    const bridge = getBridge();
    if (bridge?.vaultGet) {
        void bridge.vaultGet(LX_SCRIPTS_V2_KEY).then((raw) => {
            if (!raw) return;
            if (readRecords().length === 0) {
                try {
                    const parsed = JSON.parse(raw) as MobileLxScriptRecord[];
                    if (Array.isArray(parsed) && parsed.length > 0) {
                        localStorage.setItem(LX_SCRIPTS_V2_KEY, raw);
                        reloadRuntime(parsed);
                    }
                } catch { /* ignore */ }
            }
        }).catch(() => undefined);
    }
}
