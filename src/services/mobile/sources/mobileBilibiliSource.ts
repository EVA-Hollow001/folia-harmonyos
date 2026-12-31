// src/services/mobile/sources/mobileBilibiliSource.ts
// 鸿蒙手机版内置 B 站免后端音源（纯 JS + foliaMobile.httpFetch）
// 支持：官方 Web 二维码扫码登录、WBI 签名搜索、收藏夹读取、DASH 最高码率纯音频流获取。

import { registerOnlineMusicProvider } from '../../onlineMusic/providerRegistry';
import type { OnlineMusicProvider, OnlineProviderId, ProviderCollection } from '../../../types/onlineMusic';
import type { SongResult, UnifiedSong } from '../../../types';
import { clearDomainCookies, ensureMobileCookieJarHydrated, getCookieHeader, getCookieValue, ingestSetCookies } from './mobileCookieJar';
import { md5Hex } from './mobileMd5';

const BILI_PROVIDER_ID = 'bilibili' as OnlineProviderId;
const BILI_COOKIE_DOMAIN = 'bilibili.com';
const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
    27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
    37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
    22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

interface MobileBridge {
    httpFetch?: (req: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        responseType?: string;
        timeoutMs?: number;
    }) => Promise<{ ok: boolean; status: number; headers: Record<string, string>; setCookies?: string[]; body: string; isBase64: boolean }>;
}

const getBridge = (): MobileBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileBridge }).foliaMobile
        : undefined
);

let biliBuvidPromise: Promise<void> | null = null;

async function ensureBiliBuvid(): Promise<void> {
    if (getCookieValue(BILI_COOKIE_DOMAIN, 'buvid3')) return;
    if (biliBuvidPromise) return biliBuvidPromise;
    const bridge = getBridge();
    if (!bridge?.httpFetch) return;
    biliBuvidPromise = (async () => {
        try {
            const resp = await bridge.httpFetch!({
                url: 'https://api.bilibili.com/x/frontend/finger/spi',
                method: 'GET',
                headers: {
                    'User-Agent': BILI_UA,
                    Referer: 'https://www.bilibili.com/',
                },
                responseType: 'text',
                timeoutMs: 12000,
            });
            if (resp.setCookies?.length) ingestSetCookies(BILI_COOKIE_DOMAIN, resp.setCookies);
            const parsed = JSON.parse(resp.body || '{}') as { data?: { b_3?: string; b_4?: string } };
            const cookies: string[] = [];
            if (parsed?.data?.b_3) cookies.push(`buvid3=${parsed.data.b_3}; Domain=.bilibili.com; Path=/`);
            if (parsed?.data?.b_4) cookies.push(`buvid4=${parsed.data.b_4}; Domain=.bilibili.com; Path=/`);
            if (cookies.length > 0) ingestSetCookies(BILI_COOKIE_DOMAIN, cookies);
        } catch {
            // 忽略风控指纹获取失败，继续尝试主请求
        } finally {
            biliBuvidPromise = null;
        }
    })();
    return biliBuvidPromise;
}

async function biliFetchJson(url: string): Promise<Record<string, unknown>> {
    await ensureMobileCookieJarHydrated();
    const bridge = getBridge();
    if (!bridge?.httpFetch) throw new Error('foliaMobile.httpFetch unavailable');
    if (!url.includes('/finger/spi') && !getCookieValue(BILI_COOKIE_DOMAIN, 'buvid3')) {
        await ensureBiliBuvid();
    }
    const cookie = getCookieHeader(BILI_COOKIE_DOMAIN);
    const resp = await bridge.httpFetch({
        url,
        method: 'GET',
        headers: {
            'User-Agent': BILI_UA,
            Referer: 'https://www.bilibili.com/',
            ...(cookie ? { Cookie: cookie } : {}),
        },
        responseType: 'text',
        timeoutMs: 18000,
    });
    if (resp.setCookies?.length) ingestSetCookies(BILI_COOKIE_DOMAIN, resp.setCookies);
    try {
        return JSON.parse(resp.body || '{}') as Record<string, unknown>;
    } catch {
        return { code: resp.status || -1, message: 'non-json response' };
    }
}

let cachedWbiKey = '';
let cachedWbiAt = 0;
let wbiPromise: Promise<string> | null = null;

async function getWbiMixinKey(): Promise<string> {
    if (cachedWbiKey && Date.now() - cachedWbiAt < 3600_000) return cachedWbiKey;
    if (wbiPromise) return wbiPromise;
    wbiPromise = (async () => {
        try {
            const nav = await biliFetchJson('https://api.bilibili.com/x/web-interface/nav');
            const wbi = ((nav.data as Record<string, unknown> | undefined)?.wbi_img as Record<string, unknown> | undefined) ?? {};
            const imgUrl = String(wbi.img_url || '');
            const subUrl = String(wbi.sub_url || '');
            const imgKey = imgUrl.slice(imgUrl.lastIndexOf('/') + 1, imgUrl.lastIndexOf('.'));
            const subKey = subUrl.slice(subUrl.lastIndexOf('/') + 1, subUrl.lastIndexOf('.'));
            if (!imgKey || !subKey) return '';
            const orig = imgKey + subKey;
            cachedWbiKey = MIXIN_KEY_ENC_TAB.map(n => orig[n] ?? '').join('').slice(0, 32);
            cachedWbiAt = Date.now();
            return cachedWbiKey;
        } finally {
            wbiPromise = null;
        }
    })();
    return wbiPromise;
}

async function signWbi(params: Record<string, string | number>): Promise<string> {
    const mixin = await getWbiMixinKey();
    const wts = Math.floor(Date.now() / 1000);
    const full: Record<string, string> = { wts: String(wts) };
    Object.entries(params).forEach(([k, v]) => {
        full[k] = String(v).replace(/[!'()*]/g, '');
    });
    const query = Object.keys(full)
        .sort()
        .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(full[k])}`)
        .join('&');
    if (!mixin) return query;
    const wRid = md5Hex(query + mixin);
    return `${query}&w_rid=${wRid}`;
}

function stripTags(html: string): string {
    return html
        .replace(/<[^>]+>/g, '')
        .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
            const code = parseInt(hex, 16);
            return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        })
        .replace(/&#(\d+);/g, (_, dec: string) => {
            const code = parseInt(dec, 10);
            return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        })
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&apos;|&#39;/gi, "'")
        .replace(/&quot;/gi, '"')
        .replace(/&amp;/gi, '&');
}

function parseDurationSec(dur: string | number | undefined): number {
    if (typeof dur === 'number') return Number.isFinite(dur) && dur > 0 ? dur : 0;
    const parts = String(dur || '').split(':').map(s => s.trim()).filter(Boolean).map(Number);
    if (parts.some(n => !Number.isFinite(n) || n < 0)) return 0;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 1) return parts[0];
    return 0;
}

function normalizeCover(pic: string | undefined): string {
    if (!pic) return '';
    return pic.startsWith('//') ? `https:${pic}` : pic.replace(/^http:\/\//, 'https://');
}

export async function biliGenerateQr(): Promise<{ qrcodeKey: string; url: string }> {
    const res = await biliFetchJson('https://passport.bilibili.com/x/passport-login/web/qrcode/generate');
    const data = (res.data as Record<string, unknown> | undefined) ?? {};
    const qrcodeKey = String(data.qrcode_key || '');
    const url = String(data.url || '');
    if (Number(res.code ?? -1) !== 0 || !qrcodeKey || !url) {
        throw new Error(String(res.message || `获取 B 站登录二维码失败（code=${String(res.code ?? -1)}）`));
    }
    return { qrcodeKey, url };
}

export async function biliPollQr(qrcodeKey: string): Promise<{ code: number; message: string }> {
    const res = await biliFetchJson(`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qrcodeKey)}`);
    const data = (res.data as Record<string, unknown> | undefined) ?? {};
    return { code: Number(data.code ?? -1), message: String(data.message || '') };
}

export async function biliLogout(): Promise<void> {
    cachedWbiKey = '';
    cachedWbiAt = 0;
    clearDomainCookies(BILI_COOKIE_DOMAIN);
}

const upgradeHttpUrl = (url: string): string => (url.startsWith('http://') ? `https://${url.slice(7)}` : url);

export async function biliGetAudioUrl(bvid: string): Promise<string | null> {
    const view = await biliFetchJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
    const cid = Number((view.data as Record<string, unknown> | undefined)?.cid ?? 0);
    if (!cid) return null;
    // fnval=4048 开启 Hi-Res FLAC / 杜比 / 全量 DASH 音频流
    const q = await signWbi({ bvid, cid, fnval: 4048, fnver: 0, fourk: 1 });
    const play = await biliFetchJson(`https://api.bilibili.com/x/player/wbi/playurl?${q}`);
    const playData = (play.data as Record<string, unknown> | undefined) ?? {};
    const dash = (playData.dash as Record<string, unknown> | undefined) ?? {};
    const flacAudio = ((dash.flac as Record<string, unknown> | undefined)?.audio as { baseUrl?: string; base_url?: string } | undefined);
    const flacUrl = flacAudio?.baseUrl || flacAudio?.base_url || '';
    if (flacUrl) return upgradeHttpUrl(flacUrl);
    const audios = Array.isArray(dash.audio) ? dash.audio as Array<{ baseUrl?: string; base_url?: string; bandwidth?: number }> : [];
    if (audios.length > 0) {
        audios.sort((a, b) => Number(b.bandwidth ?? 0) - Number(a.bandwidth ?? 0));
        const dashUrl = audios[0].baseUrl || audios[0].base_url || '';
        if (dashUrl) return upgradeHttpUrl(dashUrl);
    }
    const durl = Array.isArray(playData.durl) ? playData.durl as Array<{ url?: string }> : [];
    return durl[0]?.url ? upgradeHttpUrl(durl[0].url) : null;
}

export function registerMobileBilibiliSource(): void {
    const provider: OnlineMusicProvider = {
        id: BILI_PROVIDER_ID,
        displayName: '哔哩哔哩',
        shortName: 'B站',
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
                await ensureMobileCookieJarHydrated();
                const sess = getCookieValue(BILI_COOKIE_DOMAIN, 'SESSDATA');
                if (!sess) return { status: 'anonymous', user: null };
                const nav = await biliFetchJson('https://api.bilibili.com/x/web-interface/nav');
                const data = (nav.data as Record<string, unknown> | undefined) ?? {};
                if (!data.isLogin) return { status: 'anonymous', user: null };
                return {
                    status: 'authenticated',
                    user: {
                        id: String(data.mid || ''),
                        nickname: String(data.uname || 'B站用户'),
                        avatarUrl: normalizeCover(String(data.face || '')),
                    },
                };
            },
            logout: async () => {
                await biliLogout();
            },
        } as unknown as OnlineMusicProvider['auth'],
        search: {
            searchSongs: async (keyword: string, options?: { limit?: number; offset?: number }) => {
                const limit = Math.max(1, Math.min(50, Number(options?.limit) || 20));
                const offset = Math.max(0, Number(options?.offset) || 0);
                const page = Math.floor(offset / limit) + 1;
                const q = await signWbi({ search_type: 'video', keyword, page });
                const res = await biliFetchJson(`https://api.bilibili.com/x/web-interface/wbi/search/type?${q}`);
                const data = (res.data as Record<string, unknown> | undefined) ?? {};
                const list = Array.isArray(data.result) ? data.result as Array<Record<string, unknown>> : [];
                const songs: SongResult[] = list
                    .filter(item => Boolean(item.bvid))
                    .map(item => {
                        const bvid = String(item.bvid);
                        const pic = normalizeCover(String(item.pic || ''));
                        const title = stripTags(String(item.title || bvid));
                        const author = String(item.author || 'UP主');
                        const durationMs = parseDurationSec(item.duration as string | number | undefined) * 1000;
                        return {
                            id: `bilibili:${bvid}`,
                            name: title,
                            artists: [{ id: `bilibili-ar:${author}`, name: author }],
                            album: { id: 'bilibili-al:default', name: '哔哩哔哩', ...(pic ? { coverUrl: pic } : {}) },
                            durationMs,
                            sourceRef: { kind: 'online', providerId: BILI_PROVIDER_ID, mediaId: bvid },
                            title,
                            artist: author,
                            duration: durationMs,
                            coverUrl: pic,
                            picUrl: pic,
                            source: 'online',
                            providerId: BILI_PROVIDER_ID,
                            sourceSongId: bvid,
                            onlineSource: { providerId: BILI_PROVIDER_ID, songId: bvid },
                        } as unknown as SongResult;
                    });
                const total = Number(data.numResults ?? 0) || 0;
                return {
                    items: songs,
                    total: total || songs.length,
                    hasMore: total > 0 ? (offset + songs.length) < total && songs.length > 0 : songs.length >= 20,
                    nextOffset: offset + songs.length,
                };
            },
        } as unknown as OnlineMusicProvider['search'],
        library: {
            getPlaylists: async (): Promise<ProviderCollection[]> => {
                await ensureMobileCookieJarHydrated();
                let mid = getCookieValue(BILI_COOKIE_DOMAIN, 'DedeUserID');
                if (!mid) {
                    const nav = await biliFetchJson('https://api.bilibili.com/x/web-interface/nav');
                    const navData = (nav.data as Record<string, unknown> | undefined) ?? {};
                    if (navData.isLogin && navData.mid) mid = String(navData.mid);
                }
                if (!mid) return [];
                const res = await biliFetchJson(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(mid)}`);
                const list = Array.isArray((res.data as Record<string, unknown> | undefined)?.list)
                    ? (res.data as Record<string, unknown>).list as Array<Record<string, unknown>>
                    : [];
                return list.map(f => ({
                    id: String(f.id || ''),
                    providerId: BILI_PROVIDER_ID,
                    kind: 'playlist',
                    name: String(f.title || '收藏夹'),
                    trackCount: Number(f.media_count ?? 0),
                    coverUrl: normalizeCover(String(f.cover || '')),
                    owned: true,
                } as unknown as ProviderCollection));
            },
            getPlaylistTracks: async (playlistId: string) => {
                const allMedias: Array<Record<string, unknown>> = [];
                for (let pn = 1; pn <= 5; pn += 1) {
                    const res = await biliFetchJson(`https://api.bilibili.com/x/v3/fav/resource/list?media_id=${encodeURIComponent(playlistId)}&ps=40&pn=${pn}`);
                    const data = (res.data as Record<string, unknown> | undefined) ?? {};
                    const medias = Array.isArray(data.medias) ? data.medias as Array<Record<string, unknown>> : [];
                    allMedias.push(...medias);
                    if (!data.has_more || medias.length === 0) break;
                }
                return allMedias
                    .filter(m => Boolean(m.bvid))
                    .map(m => {
                        const bvid = String(m.bvid);
                        const pic = normalizeCover(String(m.cover || ''));
                        const title = String(m.title || bvid);
                        const author = String((m.upper as Record<string, unknown> | undefined)?.name || 'UP主');
                        const durationMs = Math.max(0, Number(m.duration ?? 0) || 0) * 1000;
                        return {
                            id: `bilibili:${bvid}`,
                            name: title,
                            artists: [{ id: `bilibili-ar:${author}`, name: author }],
                            album: { id: 'bilibili-al:fav', name: 'B站收藏夹', ...(pic ? { coverUrl: pic } : {}) },
                            durationMs,
                            sourceRef: { kind: 'online', providerId: BILI_PROVIDER_ID, mediaId: bvid },
                            title,
                            artist: author,
                            duration: durationMs,
                            coverUrl: pic,
                            picUrl: pic,
                            source: 'online',
                            providerId: BILI_PROVIDER_ID,
                            sourceSongId: bvid,
                            onlineSource: { providerId: BILI_PROVIDER_ID, songId: bvid },
                        } as unknown as SongResult;
                    });
            },
        } as unknown as OnlineMusicProvider['library'],
        playback: {
            getAudioSource: async (song: SongResult) => {
                const rawId = String((song as unknown as { sourceSongId?: string }).sourceSongId || song.id).replace(/^bilibili:/, '');
                const url = await biliGetAudioUrl(rawId);
                if (!url) return null;
                const cookie = getCookieHeader(BILI_COOKIE_DOMAIN);
                return {
                    url,
                    fetchedAt: Date.now(),
                    quality: 'high',
                    headers: {
                        Referer: 'https://www.bilibili.com/',
                        'User-Agent': BILI_UA,
                        ...(cookie ? { Cookie: cookie } : {}),
                    },
                };
            },
        } as unknown as OnlineMusicProvider['playback'],
    };

    registerOnlineMusicProvider(provider);
}
