// src/services/onlineMusic/neteasePublicRaw.ts
// 网易云音乐公开只读 raw 适配层：当宿主未安装独立网易云音源 mod 时，
// 为 Folium 实验接口 `platform.raw`（如歌曲评论模组 `song-comments`）提供安全的只读查询兜底。
// 仅开放 search / cloudsearch / comment_hot / comment_music / comment_new / song_detail / lyric 七个只读端点；
// 绝不向 providerRegistry 注册，避免污染音源切换列表。

import type { JsonValue, OnlineRawRequestProvider, ProviderRawEndpoint } from '../../types/onlineMusic';

interface MobileHttpBridge {
    httpFetch?: (req: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        timeoutMs?: number;
        responseType?: string;
    }) => Promise<{ ok: boolean; status: number; body: string; error?: string }>;
}

const NETEASE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const DIGITS_ONLY = /^\d+$/;
const DIGITS_CSV = /^\d+(,\d+)*$/;

const PUBLIC_ENDPOINTS: Readonly<Record<string, ProviderRawEndpoint>> = Object.freeze({
    search: { access: 'read', omni: 'searchSongs' },
    cloudsearch: { access: 'read', omni: 'searchSongs' },
    comment_hot: { access: 'read' },
    comment_music: { access: 'read' },
    comment_new: { access: 'read' },
    song_detail: { access: 'read', omni: 'getSongDetail' },
    lyric: { access: 'read', omni: 'getLyrics' },
});

const RESOURCE_PREFIX_BY_TYPE: Readonly<Record<number, string>> = Object.freeze({
    0: 'R_SO_4_',
    1: 'R_MV_5_',
    2: 'A_PL_0_',
    3: 'R_AL_3_',
});

const toFiniteNonNegative = (value: unknown, fallback: number): number => {
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num) || num < 0) return fallback;
    return Math.floor(num);
};

const isNonNegativeNumberParam = (value: unknown): boolean => {
    if (value === undefined) return true;
    const num = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(num) && num >= 0;
};

async function neteaseGetJson(url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
    }
    const mobileBridge = typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileHttpBridge }).foliaMobile
        : undefined;

    if (mobileBridge?.httpFetch) {
        const resp = await mobileBridge.httpFetch({
            url,
            method: 'GET',
            headers: {
                'User-Agent': NETEASE_UA,
                Referer: 'https://music.163.com/',
            },
            responseType: 'text',
            timeoutMs: 15000,
        });
        if (signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        if (!resp || resp.status === 0 || resp.status >= 400) {
            throw new Error(resp?.error || `NetEase HTTP ${resp?.status ?? 0}`);
        }
        return JSON.parse(resp.body || '{}') as Record<string, unknown>;
    }

    const resp = await fetch(url, {
        method: 'GET',
        signal,
        headers: {
            Referer: 'https://music.163.com/',
        },
    });
    if (!resp.ok) {
        throw new Error(`NetEase HTTP ${resp.status}`);
    }
    return (await resp.json()) as Record<string, unknown>;
}

const hasSongs = (payload: Record<string, unknown>): boolean => {
    const result = payload.result;
    if (!result || typeof result !== 'object') return false;
    const songs = (result as Record<string, unknown>).songs;
    return Array.isArray(songs) && songs.length > 0;
};

let cachedProvider: OnlineRawRequestProvider | null = null;

export function getPublicNeteaseRawProvider(): OnlineRawRequestProvider {
    if (cachedProvider) return cachedProvider;
    cachedProvider = {
        backend: { name: 'netease-public-readonly', version: '1.0.0' },
        reservedParams: ['cookie', 'realIP'],
        credentialFields: ['cookie', 'token'],
        describeEndpoint: (endpoint: string): ProviderRawEndpoint | null => (
            Object.hasOwn(PUBLIC_ENDPOINTS, endpoint) ? PUBLIC_ENDPOINTS[endpoint] : null
        ),
        checkParams: (endpoint: string, params: Record<string, JsonValue>): string | null => {
            if (endpoint === 'comment_hot' || endpoint === 'comment_music' || endpoint === 'comment_new' || endpoint === 'lyric') {
                const rawId = params.id === undefined || params.id === null ? '' : String(params.id).trim();
                if (!DIGITS_ONLY.test(rawId)) return 'id must be digits';
                if (!isNonNegativeNumberParam(params.limit)) return 'limit must be a non-negative number';
                if (!isNonNegativeNumberParam(params.offset)) return 'offset must be a non-negative number';
                if (!isNonNegativeNumberParam(params.type)) return 'type must be a non-negative number';
                if (!isNonNegativeNumberParam(params.before)) return 'before must be a non-negative number';
                return null;
            }
            if (endpoint === 'search' || endpoint === 'cloudsearch') {
                const kw = typeof params.keywords === 'string'
                    ? params.keywords.trim()
                    : (typeof params.s === 'string' ? params.s.trim() : '');
                if (!kw) return 'keywords must be a non-empty string';
                if (!isNonNegativeNumberParam(params.limit)) return 'limit must be a non-negative number';
                if (!isNonNegativeNumberParam(params.offset)) return 'offset must be a non-negative number';
                if (!isNonNegativeNumberParam(params.type)) return 'type must be a non-negative number';
                return null;
            }
            if (endpoint === 'song_detail') {
                const rawIds = params.ids === undefined || params.ids === null ? '' : String(params.ids).trim();
                if (!DIGITS_CSV.test(rawIds)) return 'ids must be comma-separated digits';
                return null;
            }
            return 'unsupported endpoint';
        },
        request: async (endpoint: string, params: Record<string, JsonValue>, signal: AbortSignal): Promise<unknown> => {
            if (endpoint === 'search' || endpoint === 'cloudsearch') {
                const keywords = String(params.keywords ?? params.s ?? '').trim();
                const type = toFiniteNonNegative(params.type, 1);
                const limit = Math.max(1, Math.min(100, toFiniteNonNegative(params.limit, 10)));
                const offset = toFiniteNonNegative(params.offset, 0);
                const primaryUrl = endpoint === 'cloudsearch'
                    ? `https://music.163.com/api/cloudsearch/pc?s=${encodeURIComponent(keywords)}&type=${type}&limit=${limit}&offset=${offset}`
                    : `https://music.163.com/api/search/get/web?s=${encodeURIComponent(keywords)}&type=${type}&limit=${limit}&offset=${offset}`;
                const primary = await neteaseGetJson(primaryUrl, signal);
                if (primary.code === 200 && hasSongs(primary)) return primary;
                const fallbackUrl = endpoint === 'cloudsearch'
                    ? `https://music.163.com/api/search/get/web?s=${encodeURIComponent(keywords)}&type=${type}&limit=${limit}&offset=${offset}`
                    : `https://music.163.com/api/cloudsearch/pc?s=${encodeURIComponent(keywords)}&type=${type}&limit=${limit}&offset=${offset}`;
                const fallback = await neteaseGetJson(fallbackUrl, signal).catch(() => primary);
                return hasSongs(fallback) || fallback.code === 200 ? fallback : primary;
            }

            if (endpoint === 'comment_hot') {
                const id = String(params.id).trim();
                const type = toFiniteNonNegative(params.type, 0);
                const prefix = RESOURCE_PREFIX_BY_TYPE[type] ?? 'R_SO_4_';
                const limit = Math.max(1, Math.min(100, toFiniteNonNegative(params.limit, 20)));
                const offset = toFiniteNonNegative(params.offset, 0);
                const url = `https://music.163.com/api/v1/resource/comments/${prefix}${id}?limit=${limit}&offset=${offset}`;
                const raw = await neteaseGetJson(url, signal);
                return {
                    code: typeof raw.code === 'number' ? raw.code : 200,
                    hotComments: Array.isArray(raw.hotComments) ? raw.hotComments : [],
                    comments: Array.isArray(raw.comments) ? raw.comments : [],
                    total: Number(raw.total ?? 0) || 0,
                    moreHot: Boolean(raw.moreHot),
                    more: Boolean(raw.more),
                };
            }

            if (endpoint === 'comment_music') {
                const id = String(params.id).trim();
                const limit = Math.max(1, Math.min(100, toFiniteNonNegative(params.limit, 20)));
                const offset = toFiniteNonNegative(params.offset, 0);
                const beforeVal = params.before !== undefined ? toFiniteNonNegative(params.before, 0) : 0;
                const beforeQs = beforeVal > 0 ? `&before=${beforeVal}` : '';
                const url = `https://music.163.com/api/v1/resource/comments/R_SO_4_${id}?limit=${limit}&offset=${offset}${beforeQs}`;
                const raw = await neteaseGetJson(url, signal);
                return {
                    code: typeof raw.code === 'number' ? raw.code : 200,
                    comments: Array.isArray(raw.comments) ? raw.comments : [],
                    hotComments: Array.isArray(raw.hotComments) ? raw.hotComments : [],
                    total: Number(raw.total ?? 0) || 0,
                    more: Boolean(raw.more),
                };
            }

            if (endpoint === 'comment_new') {
                const id = String(params.id).trim();
                const type = toFiniteNonNegative(params.type, 0);
                const prefix = RESOURCE_PREFIX_BY_TYPE[type] ?? 'R_SO_4_';
                const limit = Math.max(1, Math.min(100, toFiniteNonNegative(params.pageSize ?? params.limit, 20)));
                const pageNo = Math.max(1, toFiniteNonNegative(params.pageNo, 1));
                const offset = params.offset !== undefined ? toFiniteNonNegative(params.offset, 0) : (pageNo - 1) * limit;
                const url = `https://music.163.com/api/v1/resource/comments/${prefix}${id}?limit=${limit}&offset=${offset}`;
                const raw = await neteaseGetJson(url, signal);
                const comments = Array.isArray(raw.comments) ? raw.comments : [];
                return {
                    code: typeof raw.code === 'number' ? raw.code : 200,
                    data: {
                        comments,
                        totalCount: Number(raw.total ?? 0) || 0,
                        hasMore: Boolean(raw.more),
                    },
                };
            }

            if (endpoint === 'song_detail') {
                const ids = String(params.ids).trim();
                const url = `https://music.163.com/api/song/detail/?ids=[${ids}]`;
                return neteaseGetJson(url, signal);
            }

            if (endpoint === 'lyric') {
                const id = String(params.id).trim();
                const url = `https://music.163.com/api/song/lyric?id=${id}&lv=1&kv=1&tv=-1`;
                return neteaseGetJson(url, signal);
            }

            throw new Error(`Unsupported NetEase public endpoint: ${endpoint}`);
        },
    };
    return cachedProvider;
}
