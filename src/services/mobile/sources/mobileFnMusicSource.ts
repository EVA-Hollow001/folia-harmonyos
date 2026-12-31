// src/services/mobile/sources/mobileFnMusicSource.ts
// 鸿蒙手机版内置飞牛音乐（fnOS）免后端直连音源
// 完整支持：
// - FN ID 自动探 5ddd.com / fnos.net 双中继集群（含路径式 5ddd.com/<fnid> 改写）
// - 公网 DDNS 域名 / 自签 HTTPS / 局域网 IP[:端口] / 反代路径直连（未填协议时智能探测 https/http）
// - 密码登录（SHA-256 + 持久 deviceId）+ 自动将 music-token 写入 ArkWeb CookieJar 支持 <audio>/<img> 直播

import { registerOnlineMusicProvider } from '../../onlineMusic/providerRegistry';
import type { OnlineMusicProvider, OnlineProviderId, ProviderCollection } from '../../../types/onlineMusic';
import type { SongResult, UnifiedSong } from '../../../types';
import { sha256Hex } from './mobileMd5';

const FNMUSIC_ID = 'fnmusic' as OnlineProviderId;
const CONFIG_KEY = 'folia_mobile_fnmusic_config_v1';
const DEVICE_ID_KEY = 'folia_mobile_fnmusic_device_id';
const FN_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

interface FnConfig {
    baseUrl: string;
    token: string;
    username: string;
}

interface MobileBridge {
    httpFetch?: (req: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        responseType?: string;
        timeoutMs?: number;
        allowSelfSigned?: boolean;
    }) => Promise<{ ok: boolean; status: number; body: string; error?: string }>;
    setWebCookie?: (url: string, cookie: string) => Promise<void>;
    vaultGet?: (key: string) => Promise<string | null>;
    vaultSet?: (key: string, value: string) => Promise<boolean>;
}

const getBridge = (): MobileBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileBridge }).foliaMobile
        : undefined
);

function getOrCreateDeviceId(): string {
    try {
        const existing = localStorage.getItem(DEVICE_ID_KEY);
        if (existing && existing.length >= 16) return existing;
    } catch {
        // ignore
    }
    const bytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    const id = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
    try {
        localStorage.setItem(DEVICE_ID_KEY, id);
    } catch {
        // ignore
    }
    return id;
}

export function readFnMusicConfig(): FnConfig {
    try {
        const raw = localStorage.getItem(CONFIG_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as Partial<FnConfig>;
            return {
                baseUrl: String(parsed.baseUrl || ''),
                token: String(parsed.token || ''),
                username: String(parsed.username || ''),
            };
        }
    } catch {
        // ignore
    }
    return { baseUrl: '', token: '', username: '' };
}

function syncFnCookiesToWeb(cfg: FnConfig): void {
    const bridge = getBridge();
    if (!bridge?.setWebCookie || !cfg.baseUrl) return;
    const extra = cfg.baseUrl.toLowerCase().startsWith('https://') ? '; SameSite=None; Secure' : '';
    if (cfg.token) {
        void bridge.setWebCookie(cfg.baseUrl, `music-token=${encodeURIComponent(cfg.token)}; Path=/${extra}`).catch(() => undefined);
    }
    if (cfg.baseUrl.includes('.fnos.net')) {
        void bridge.setWebCookie(cfg.baseUrl, `mode=relay; Path=/${extra}`).catch(() => undefined);
    }
}

let fnHydratePromise: Promise<void> | null = null;
function ensureFnMusicHydrated(): Promise<void> {
    if (!fnHydratePromise) {
        fnHydratePromise = (async () => {
            const bridge = getBridge();
            if (!bridge?.vaultGet) return;
            try {
                const raw = await bridge.vaultGet(CONFIG_KEY);
                if (!raw) return;
                const cur = readFnMusicConfig();
                if (!cur.baseUrl || !cur.token) {
                    const parsed = JSON.parse(raw) as Partial<FnConfig>;
                    if (parsed.baseUrl) {
                        try { localStorage.setItem(CONFIG_KEY, raw); } catch { /* ignore */ }
                        syncFnCookiesToWeb({
                            baseUrl: String(parsed.baseUrl || ''),
                            token: String(parsed.token || ''),
                            username: String(parsed.username || ''),
                        });
                    }
                }
            } catch {
                // ignore
            }
        })();
    }
    return fnHydratePromise;
}

function saveFnMusicConfig(cfg: FnConfig): void {
    const raw = JSON.stringify(cfg);
    try {
        localStorage.setItem(CONFIG_KEY, raw);
    } catch {
        // ignore
    }
    void getBridge()?.vaultSet?.(CONFIG_KEY, raw)?.catch(() => undefined);
    syncFnCookiesToWeb(cfg);
}

function isPrivateIpOrLocal(hostname: string): boolean {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.local')) return true;
    const parts = h.split('.').map(Number);
    if (parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
        const [a, b] = parts;
        if (a === 127 || a === 10) return true;
        if (a === 192 && b === 168) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 169 && b === 254) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
    }
    return false;
}

/**
 * 智能解析用户输入：
 * 1) 纯 FN ID → https://<id>.5ddd.com, https://<id>.fnos.net
 * 2) 路径式 5ddd.com/<id> 或 fnos.net/<id> → 改写为子域名
 * 3) 带协议 http(s)://... → 原样直连
 * 4) 无协议 DDNS / IP[:端口] / 反代域名 →
 *    - 私网 IP 或 :5666 → 先 http 再 https
 *    - 公网 DDNS 域名或 :5667 / :443 → 先 https 再 http
 */
export function resolveFnServerCandidates(input: string): string[] {
    const s = input.trim();
    if (!s) return [];
    if (FN_ID_PATTERN.test(s) && s.toLowerCase() !== 'localhost') {
        return [`https://${s.toLowerCase()}.5ddd.com`, `https://${s.toLowerCase()}.fnos.net`];
    }
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(s)) {
        try {
            const u = new URL(s);
            const host = u.hostname.toLowerCase();
            const firstSeg = u.pathname.split('/').filter(Boolean)[0] ?? '';
            if ((host === '5ddd.com' || host === 'www.5ddd.com') && FN_ID_PATTERN.test(firstSeg)) {
                return [`https://${firstSeg.toLowerCase()}.5ddd.com`];
            }
            if ((host === 'fnos.net' || host === 'www.fnos.net') && FN_ID_PATTERN.test(firstSeg)) {
                return [`https://${firstSeg.toLowerCase()}.fnos.net`];
            }
            if (host.endsWith('.5ddd.com') || host.endsWith('.fnos.net')) {
                return [`https://${u.host}`];
            }
            return [`${u.origin}${u.pathname}`.replace(/\/(?:music\/api\/v1|music)\/?$/i, '').replace(/\/+$/, '')];
        } catch {
            return [s.replace(/\/+$/, '')];
        }
    }

    // 未带协议：区分私网/5666 与 公网 DDNS/5667/443
    const probeUrl = `http://${s}`;
    try {
        const u = new URL(probeUrl);
        const host = u.hostname.toLowerCase();
        const firstSeg = u.pathname.split('/').filter(Boolean)[0] ?? '';
        if ((host === '5ddd.com' || host === 'www.5ddd.com') && FN_ID_PATTERN.test(firstSeg)) {
            return [`https://${firstSeg.toLowerCase()}.5ddd.com`];
        }
        if ((host === 'fnos.net' || host === 'www.fnos.net') && FN_ID_PATTERN.test(firstSeg)) {
            return [`https://${firstSeg.toLowerCase()}.fnos.net`];
        }
        if (host.endsWith('.5ddd.com') || host.endsWith('.fnos.net')) {
            return [`https://${u.host}`];
        }
        const cleaned = `${u.host}${u.pathname}`.replace(/\/(?:music\/api\/v1|music)\/?$/i, '').replace(/\/+$/, '');
        if (isPrivateIpOrLocal(host) || u.port === '5666') {
            return [`http://${cleaned}`, `https://${cleaned}`];
        }
        return [`https://${cleaned}`, `http://${cleaned}`];
    } catch {
        return [`https://${s.replace(/\/+$/, '')}`, `http://${s.replace(/\/+$/, '')}`];
    }
}

async function fnRequest(baseUrl: string, path: string, token: string, opts?: { method?: string; body?: unknown }): Promise<{ ok: boolean; status: number; json: Record<string, unknown>; rawError?: string }> {
    const bridge = getBridge();
    if (!bridge?.httpFetch) throw new Error('foliaMobile.httpFetch unavailable');
    const isRelayNew = baseUrl.includes('.5ddd.com');
    const isRelayOld = baseUrl.includes('.fnos.net');
    const cookies: string[] = [];
    if (token) cookies.push(`music-token=${encodeURIComponent(token)}`);
    if (isRelayOld) cookies.push('mode=relay');
    const resp = await bridge.httpFetch({
        url: `${baseUrl}/music/api/v1${path}`,
        method: opts?.method ?? 'GET',
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
        },
        body: opts?.body ? JSON.stringify(opts.body) : undefined,
        // 对非官方中继（含 DDNS、局域网 IP、自签名证书 NAS）放行证书校验
        allowSelfSigned: !isRelayNew && !isRelayOld,
        timeoutMs: 15000,
    });
    if (!resp.body) {
        return { ok: false, status: resp.status, json: {}, rawError: resp.error || `HTTP ${resp.status} 空响应` };
    }
    try {
        const json = JSON.parse(resp.body) as Record<string, unknown>;
        return { ok: resp.ok, status: resp.status, json };
    } catch {
        return { ok: false, status: resp.status, json: {}, rawError: `非 JSON 响应 (HTTP ${resp.status})` };
    }
}

export async function loginFnMusic(serverInput: string, username: string, password: string): Promise<{ ok: boolean; baseUrl?: string; error?: string }> {
    const candidates = resolveFnServerCandidates(serverInput);
    if (candidates.length === 0) return { ok: false, error: '请输入 DDNS 域名、NAS IP:端口 或 FN ID' };
    if (!username.trim() || !password) return { ok: false, error: '请填写账号与密码' };
    const hashed = await sha256Hex(password);
    const deviceId = getOrCreateDeviceId();
    const errors: string[] = [];
    for (const base of candidates) {
        try {
            const { json, rawError } = await fnRequest(base, '/user/password-login', '', {
                method: 'POST',
                body: { username: username.trim(), password: hashed, deviceId },
            });
            const code = Number(json.code ?? -1);
            const data = (json.data as Record<string, unknown> | undefined) ?? {};
            if ((code === 0 || code === 200) && data.userToken) {
                saveFnMusicConfig({
                    baseUrl: base,
                    token: String(data.userToken),
                    username: username.trim(),
                });
                return { ok: true, baseUrl: base };
            }
            if (code === 120001) return { ok: false, error: '账号或密码错误' };
            errors.push(`${base}: ${String(json.msg || rawError || `code=${code}`)}`);
        } catch (err) {
            errors.push(`${base}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return { ok: false, error: `连接飞牛失败（${errors.slice(0, 2).join('；')}）` };
}

export function logoutFnMusic(): void {
    const prev = readFnMusicConfig();
    const bridge = getBridge();
    if (bridge?.setWebCookie && prev.baseUrl) {
        const extra = prev.baseUrl.toLowerCase().startsWith('https://') ? '; SameSite=None; Secure' : '';
        void bridge.setWebCookie(prev.baseUrl, `music-token=; Path=/; Max-Age=0${extra}`).catch(() => undefined);
        if (prev.baseUrl.includes('.fnos.net')) {
            void bridge.setWebCookie(prev.baseUrl, `mode=; Path=/; Max-Age=0${extra}`).catch(() => undefined);
        }
    }
    saveFnMusicConfig({ baseUrl: prev.baseUrl, token: '', username: '' });
}

function mapTrack(t: Record<string, unknown>, baseUrl: string): SongResult {
    const guid = String(t.guid || t.id || '');
    const coverId = String(t.coverId || t.albumCoverId || '');
    const pic = coverId && baseUrl ? `${baseUrl}/music/api/v1/static/cover?coverId=${encodeURIComponent(coverId)}` : '';
    const title = String(t.title || t.name || '未知曲目');
    const artistName = String(t.artistName || t.artist || '未知艺术家');
    const albumName = String(t.albumTitle || t.album || '飞牛音乐');
    const rawDur = Number(t.duration ?? 0) || 0;
    const durationMs = Math.max(0, rawDur * (rawDur < 86400 ? 1000 : 1));
    return {
        id: `fnmusic:${guid}`,
        name: title,
        artists: [{ id: `fnmusic-ar:${artistName}`, name: artistName }],
        album: { id: `fnmusic-al:${albumName}`, name: albumName, ...(pic ? { coverUrl: pic } : {}) },
        durationMs,
        sourceRef: { kind: 'online', providerId: FNMUSIC_ID, mediaId: guid },
        title,
        artist: artistName,
        duration: durationMs,
        coverUrl: pic,
        picUrl: pic,
        source: 'online',
        providerId: FNMUSIC_ID,
        sourceSongId: guid,
        onlineSource: { providerId: FNMUSIC_ID, songId: guid },
    } as unknown as SongResult;
}

export function registerMobileFnMusicSource(): void {
    const savedCfg = readFnMusicConfig();
    if (savedCfg.baseUrl && savedCfg.token) {
        syncFnCookiesToWeb(savedCfg);
    }

    const provider: OnlineMusicProvider = {
        id: FNMUSIC_ID,
        displayName: '飞牛音乐',
        shortName: '飞牛',
        capabilities: {
            search: true,
            playback: true,
            lyrics: false,
            auth: true,
            userLibrary: true,
            playlists: true,
            albums: false,
            artists: false,
            recommendations: false,
            mutations: false,
            wordByWordLyrics: false,
        },
        normalizeSong: (raw: unknown) => raw as UnifiedSong,
        auth: {
            getLoginStatus: async () => {
                await ensureFnMusicHydrated();
                const cfg = readFnMusicConfig();
                if (!cfg.baseUrl || !cfg.token) return { status: 'anonymous', user: null };
                return { status: 'authenticated', user: { id: cfg.username, nickname: cfg.username || 'fnOS 用户', avatarUrl: '' } };
            },
            logout: async () => {
                logoutFnMusic();
            },
        } as unknown as OnlineMusicProvider['auth'],
        search: {
            searchSongs: async (keyword: string, options?: { limit?: number }) => {
                await ensureFnMusicHydrated();
                const cfg = readFnMusicConfig();
                if (!cfg.baseUrl || !cfg.token) return { items: [], total: 0, hasMore: false, nextOffset: 0 };
                const limit = Math.max(1, Math.min(100, Number(options?.limit) || 50));
                const { json } = await fnRequest(cfg.baseUrl, `/search?keyword=${encodeURIComponent(keyword)}&type=track&limit=${limit}`, cfg.token);
                const tracks = Array.isArray((json.data as Record<string, unknown> | undefined)?.tracks)
                    ? (json.data as Record<string, unknown>).tracks as Array<Record<string, unknown>>
                    : [];
                return {
                    items: tracks.map(t => mapTrack(t, cfg.baseUrl)),
                    total: tracks.length,
                    hasMore: false,
                    nextOffset: tracks.length,
                };
            },
        } as unknown as OnlineMusicProvider['search'],
        library: {
            getPlaylists: async (): Promise<ProviderCollection[]> => {
                await ensureFnMusicHydrated();
                const cfg = readFnMusicConfig();
                if (!cfg.baseUrl || !cfg.token) return [];
                const { json } = await fnRequest(cfg.baseUrl, '/playlist/list', cfg.token);
                const list = Array.isArray((json.data as Record<string, unknown> | undefined)?.list)
                    ? (json.data as Record<string, unknown>).list as Array<Record<string, unknown>>
                    : [];
                return list.map(p => {
                    const coverId = String(p.coverId || p.cover || '');
                    const coverUrl = coverId && cfg.baseUrl ? `${cfg.baseUrl}/music/api/v1/static/cover?coverId=${encodeURIComponent(coverId)}` : '';
                    return {
                        id: String(p.guid || p.id || ''),
                        providerId: FNMUSIC_ID,
                        kind: 'playlist',
                        name: String(p.name || '歌单'),
                        trackCount: Number(p.trackCount ?? 0),
                        coverUrl,
                        owned: true,
                    } as unknown as ProviderCollection;
                });
            },
            getPlaylistTracks: async (playlistId: string) => {
                await ensureFnMusicHydrated();
                const cfg = readFnMusicConfig();
                if (!cfg.baseUrl || !cfg.token) return [];
                const { json } = await fnRequest(cfg.baseUrl, `/playlist/tracks?guid=${encodeURIComponent(playlistId)}&limit=500`, cfg.token);
                const list = Array.isArray((json.data as Record<string, unknown> | undefined)?.list)
                    ? (json.data as Record<string, unknown>).list as Array<Record<string, unknown>>
                    : [];
                return list.map(t => mapTrack(t, cfg.baseUrl));
            },
        } as unknown as OnlineMusicProvider['library'],
        playback: {
            getAudioSource: async (song: SongResult) => {
                await ensureFnMusicHydrated();
                const cfg = readFnMusicConfig();
                if (!cfg.baseUrl || !cfg.token) return null;
                syncFnCookiesToWeb(cfg);
                const cookies: string[] = [`music-token=${encodeURIComponent(cfg.token)}`];
                if (cfg.baseUrl.includes('.fnos.net')) cookies.push('mode=relay');
                const guid = String((song as unknown as { sourceSongId?: string }).sourceSongId || song.id).replace(/^fnmusic:/, '');
                return {
                    url: `${cfg.baseUrl}/music/api/v1/track/stream?guid=${encodeURIComponent(guid)}`,
                    fetchedAt: Date.now(),
                    quality: 'lossless',
                    headers: { Cookie: cookies.join('; ') },
                };
            },
        } as unknown as OnlineMusicProvider['playback'],
    };
    registerOnlineMusicProvider(provider);
    void ensureFnMusicHydrated();
}
