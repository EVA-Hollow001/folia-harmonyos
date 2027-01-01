// src/services/mobile/mobileModsBridge.ts
// 鸿蒙手机版轻量 Folium 前端 Mod 运行时桥接

import type { ModRuntimeInfo, ModSecretChange, ModsListPayload } from '../../mods/types';
import { isHarmonyMobile } from './harmonyMobileHost';

interface MobileModEntry {
    id: string;
    name: string;
    version: string;
    author: string | null;
    description: string | null;
    enabled: boolean;
    clientUrl: string | null;
    iconUrl?: string | null;
    previewUrl?: string | null;
    permissions: string[];
    hasMain: boolean;
    status: string;
    error: string | null;
    folium?: number;
    experimental?: string[];
    embedOrigins?: string[];
    kind?: string;
    sources?: Array<{ localId: string; id: string; name?: string; state: string; requires?: string[]; keepForMatching?: boolean }>;
}

interface MobileModsNativeBridge {
    listMobileMods?: () => Promise<MobileModEntry[]>;
    setMobileModEnabled?: (modId: string, enabled: boolean) => Promise<MobileModEntry[]>;
    installMobileModZip?: () => Promise<{ ok: boolean; id?: string; error?: string }>;
    uninstallMobileMod?: (modId: string) => Promise<MobileModEntry[]>;
    restoreMobileBuiltinMods?: () => Promise<MobileModEntry[]>;
    getNativeCapabilities?: () => Promise<{ mpvLoaded?: boolean; ffmpegLoaded?: boolean; ffmpegVersion?: string }>;
    vaultGet?: (key: string) => Promise<string | null>;
    vaultSet?: (key: string, value: string) => Promise<boolean>;
    httpFetch?: (req: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        responseType?: 'text' | 'base64';
    }) => Promise<{ ok: boolean; status: number; headers: Record<string, string>; body: string; isBase64?: boolean; error?: string }>;
}

const modsListeners = new Set<(mods: ModRuntimeInfo[]) => void>();
const secretListeners = new Set<(change: ModSecretChange) => void>();

export function subscribeMobileModsState(callback: (mods: ModRuntimeInfo[]) => void): () => void {
    modsListeners.add(callback);
    return () => {
        modsListeners.delete(callback);
    };
}

export function notifyMobileModsChanged(mods: ModRuntimeInfo[]): void {
    modsListeners.forEach((cb) => {
        try { cb(mods); } catch { /* ignore */ }
    });
}

export async function notifyMobileModsReload(): Promise<ModRuntimeInfo[]> {
    const payload = await mobileListMods();
    notifyMobileModsChanged(payload.mods);
    return payload.mods;
}

export function subscribeMobileModSecretChanges(callback: (change: ModSecretChange) => void): () => void {
    secretListeners.add(callback);
    return () => {
        secretListeners.delete(callback);
    };
}

const getBridge = (): MobileModsNativeBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileModsNativeBridge }).foliaMobile
        : undefined
);

const LEGACY_PERMISSION_MAP: Record<string, string> = {
    'ui.stage': 'stageLayers',
    'runtime.playback': 'playback.read',
};

function normalizeMobilePermissions(list: string[] | undefined): string[] {
    if (!Array.isArray(list)) return [];
    const out: string[] = [];
    for (const raw of list) {
        const mapped = Object.prototype.hasOwnProperty.call(LEGACY_PERMISSION_MAP, raw)
            ? LEGACY_PERMISSION_MAP[raw]
            : raw;
        if (mapped && !out.includes(mapped)) out.push(mapped);
    }
    return out;
}

function toRuntimeInfo(m: MobileModEntry): ModRuntimeInfo {
    return {
        id: m.id,
        name: m.name,
        version: m.version,
        author: m.author,
        description: m.description,
        permissions: normalizeMobilePermissions(m.permissions),
        status: m.status as ModRuntimeInfo['status'],
        error: m.error,
        enabled: m.enabled,
        uninstallable: true,
        trustStale: false,
        signature: { status: 'unsigned', reason: null, keyId: null, keyLabel: null, signedAt: null },
        devSource: false,
        experimental: Array.isArray(m.experimental) ? m.experimental : [],
        embedOrigins: Array.isArray(m.embedOrigins) ? m.embedOrigins : [],
        folia: null,
        hasMain: m.hasMain,
        clientUrl: m.clientUrl,
        iconUrl: m.iconUrl ?? null,
        previewUrl: m.previewUrl ?? null,
        folium: m.folium === 2 ? 2 : 1,
        tier: 'user',
        kind: m.kind === 'source' ? 'source' : 'standard',
        contexts: null,
        locales: null,
        sources: Array.isArray(m.sources)
            ? m.sources.map((s) => ({
                localId: s.localId,
                id: s.id,
                name: s.name || s.localId,
                state: (s.state === 'disabled' ? 'disabled' : 'enabled') as 'enabled' | 'disabled',
                requires: Array.isArray(s.requires) ? s.requires : [],
                keepForMatching: Boolean(s.keepForMatching),
                takeover: false,
            }))
            : [],
    };
}

let cachedMobileFfmpeg: { available: boolean; path: string | null; version: string | null; candidates: string[] } | null = null;

export async function mobileGetFfmpegStatus(): Promise<{ available: boolean; path: string | null; version: string | null; candidates: string[] }> {
    if (cachedMobileFfmpeg?.available) return cachedMobileFfmpeg;
    if (!isHarmonyMobile()) {
        return { available: false, path: null, version: null, candidates: [] };
    }
    try {
        const caps = await getBridge()?.getNativeCapabilities?.();
        const avail = Boolean(caps?.ffmpegLoaded || caps?.mpvLoaded);
        const status = avail
            ? {
                available: true,
                path: 'embedded://libffmpeg.so',
                version: caps?.ffmpegVersion || 'embedded (libffmpeg.so)',
                candidates: ['embedded://libffmpeg.so'],
            }
            : { available: false, path: null, version: null, candidates: [] };
        if (avail) cachedMobileFfmpeg = status;
        return status;
    } catch {
        return { available: false, path: null, version: null, candidates: [] };
    }
}

export async function mobileListMods(): Promise<ModsListPayload> {
    if (!isHarmonyMobile()) {
        return { mods: [], ffmpeg: { available: false, path: null, version: null, candidates: [] }, directories: [], startSkipped: false };
    }
    const [list, ffmpeg] = await Promise.all([
        getBridge()?.listMobileMods?.().then((r) => r ?? []) ?? Promise.resolve([]),
        mobileGetFfmpegStatus(),
    ]);
    return {
        mods: list.map(toRuntimeInfo),
        ffmpeg,
        directories: ['mobile-mods'],
        startSkipped: false,
    };
}

export async function mobileRestoreBuiltinMods(): Promise<{ ok: boolean; mods: ModRuntimeInfo[] }> {
    const list = (await getBridge()?.restoreMobileBuiltinMods?.()) ?? [];
    const mods = list.map(toRuntimeInfo);
    notifyMobileModsChanged(mods);
    return { ok: true, mods };
}

export async function mobileSetModEnabled(modId: string, enabled: boolean): Promise<{ ok: boolean; mods: ModRuntimeInfo[] }> {
    const list = (await getBridge()?.setMobileModEnabled?.(modId, enabled)) ?? [];
    const mods = list.map(toRuntimeInfo);
    notifyMobileModsChanged(mods);
    return { ok: true, mods };
}

export async function mobileInstallModFromPickedZip(): Promise<{ ok: boolean; id?: string; error?: string }> {
    const res = (await getBridge()?.installMobileModZip?.()) ?? { ok: false, error: 'mobile bridge unavailable' };
    if (res.ok) {
        void notifyMobileModsReload();
    }
    return res;
}

export async function mobileUninstallMod(modId: string): Promise<{ ok: boolean; mods: ModRuntimeInfo[] }> {
    const list = (await getBridge()?.uninstallMobileMod?.(modId)) ?? [];
    const mods = list.map(toRuntimeInfo);
    notifyMobileModsChanged(mods);
    return { ok: true, mods };
}

export async function mobileInvokeModNetFetch(
    _modId: string,
    url: string,
    init: unknown,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const api = getBridge();
    if (!api?.httpFetch) return { ok: false, error: 'mobile httpFetch unavailable' };
    const opts = (init && typeof init === 'object') ? init as Record<string, unknown> : {};
    const method = typeof opts.method === 'string' ? opts.method : 'GET';
    const headers = (opts.headers && typeof opts.headers === 'object') ? opts.headers as Record<string, string> : {};
    const body = typeof opts.body === 'string'
        ? opts.body
        : (opts.body && typeof opts.body === 'object' ? JSON.stringify(opts.body) : undefined);
    const responseType: 'text' | 'base64' = opts.responseType === 'base64' ? 'base64' : 'text';
    try {
        const res = await api.httpFetch({ url, method, headers, body, responseType });
        if (!res || res.status === 0) return { ok: false, error: (res && res.error) || 'network error' };
        return {
            ok: true,
            result: {
                status: res.status,
                statusText: '',
                headers: res.headers || {},
                body: res.isBase64 ? '' : (res.body || ''),
                ...(res.isBase64 ? { bodyBase64: res.body || '' } : {}),
            },
        };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

const memSecretsCache = new Map<string, Record<string, string>>();
const secretsHydratePromises = new Map<string, Promise<Record<string, string>>>();

function ensureSecretsLoaded(storeKey: string): Promise<Record<string, string>> {
    const cached = memSecretsCache.get(storeKey);
    if (cached) return Promise.resolve(cached);
    const pending = secretsHydratePromises.get(storeKey);
    if (pending) return pending;
    const promise = (async () => {
        let data: Record<string, string> = {};
        try {
            const raw = localStorage.getItem(storeKey) || (await getBridge()?.vaultGet?.(storeKey)) || '';
            if (raw) {
                const parsed = JSON.parse(raw) as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    data = parsed as Record<string, string>;
                }
            }
        } catch {
            data = {};
        }
        memSecretsCache.set(storeKey, data);
        secretsHydratePromises.delete(storeKey);
        return data;
    })();
    secretsHydratePromises.set(storeKey, promise);
    return promise;
}

export async function mobileInvokeModSecrets(
    modId: string,
    operation: 'get' | 'has' | 'set' | 'declare' | 'state',
    key?: string | readonly string[],
    value?: string | null,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    if (operation === 'declare') return { ok: true, result: true };
    const storeKey = `folia_mod_secrets_${modId}`;
    const data = await ensureSecretsLoaded(storeKey);
    if (operation === 'state') {
        return { ok: true, result: { persistent: true, stored: Object.keys(data) } };
    }
    const keyName = typeof key === 'string' ? key : '';
    if (operation === 'get') {
        return { ok: true, result: keyName && Object.prototype.hasOwnProperty.call(data, keyName) ? data[keyName] : null };
    }
    if (operation === 'has') {
        return { ok: true, result: Boolean(keyName && Object.prototype.hasOwnProperty.call(data, keyName) && data[keyName]) };
    }
    if (operation === 'set' && keyName) {
        if (value === null || value === undefined || value === '') {
            delete data[keyName];
        } else {
            data[keyName] = String(value);
        }
        const raw = JSON.stringify(data);
        try { localStorage.setItem(storeKey, raw); } catch { /* quota fallback to vault */ }
        void getBridge()?.vaultSet?.(storeKey, raw)?.catch(() => undefined);
        secretListeners.forEach((cb) => {
            try { cb({ modId, key: keyName }); } catch { /* ignore */ }
        });
        return { ok: true, result: true };
    }
    return { ok: true, result: null };
}

const memStorageFallback = new Map<string, Record<string, unknown>>();
const storageHydratePromises = new Map<string, Promise<Record<string, unknown>>>();

function ensureStorageLoaded(storeKey: string): Promise<Record<string, unknown>> {
    const cached = memStorageFallback.get(storeKey);
    if (cached) return Promise.resolve(cached);
    const pending = storageHydratePromises.get(storeKey);
    if (pending) return pending;
    const promise = (async () => {
        let data: Record<string, unknown> = {};
        try {
            const raw = localStorage.getItem(storeKey) || (await getBridge()?.vaultGet?.(storeKey)) || '';
            if (raw) {
                const parsed = JSON.parse(raw) as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    data = parsed as Record<string, unknown>;
                }
            }
        } catch {
            data = {};
        }
        memStorageFallback.set(storeKey, data);
        storageHydratePromises.delete(storeKey);
        return data;
    })();
    storageHydratePromises.set(storeKey, promise);
    return promise;
}

export async function mobileInvokeModStorage(
    modId: string,
    operation: 'get' | 'set' | 'has' | 'delete' | 'keys',
    key?: string,
    value?: unknown,
): Promise<{ ok: boolean; result?: unknown }> {
    const storeKey = `folia_mod_storage_${modId}`;
    const data = await ensureStorageLoaded(storeKey);
    if (operation === 'get') return { ok: true, result: key ? data[key] : undefined };
    if (operation === 'has') return { ok: true, result: key ? key in data : false };
    if (operation === 'keys') return { ok: true, result: Object.keys(data) };
    if (operation === 'set' && key) {
        data[key] = value;
        try {
            const raw = JSON.stringify(data);
            try { localStorage.setItem(storeKey, raw); } catch { /* quota fallback to memory+vault */ }
            void getBridge()?.vaultSet?.(storeKey, raw)?.catch(() => undefined);
        } catch { /* ignore non-serializable */ }
        return { ok: true, result: true };
    }
    if (operation === 'delete' && key) {
        delete data[key];
        try {
            const raw = JSON.stringify(data);
            try { localStorage.setItem(storeKey, raw); } catch { /* ignore */ }
            void getBridge()?.vaultSet?.(storeKey, raw)?.catch(() => undefined);
        } catch { /* ignore */ }
        return { ok: true, result: true };
    }
    return { ok: true };
}
