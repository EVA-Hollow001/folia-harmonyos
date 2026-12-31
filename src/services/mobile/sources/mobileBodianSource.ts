// src/services/mobile/sources/mobileBodianSource.ts
// 鸿蒙手机版波点音乐（bodian）免后端轻量直连音源

import { registerOnlineMusicProvider } from '../../onlineMusic/providerRegistry';
import type { OnlineMusicProvider, OnlineProviderId } from '../../../types/onlineMusic';
import type { SongResult, UnifiedSong } from '../../../types';

const BODIAN_ID = 'bodian' as OnlineProviderId;

interface MobileBridge {
    httpFetch?: (req: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        timeoutMs?: number;
    }) => Promise<{ ok: boolean; status: number; body: string }>;
}

const getBridge = (): MobileBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileBridge }).foliaMobile
        : undefined
);

function decodeHtmlEntities(str: string): string {
    return str
        .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
            const code = parseInt(hex, 16);
            return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        })
        .replace(/&#(\d+);/g, (_, dec: string) => {
            const code = parseInt(dec, 10);
            return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        })
        .replace(/&nbsp;/gi, ' ')
        .replace(/&apos;|&#39;/gi, "'")
        .replace(/&quot;/gi, '"')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&');
}

function parseLooseJson(raw: string): Record<string, unknown> {
    const text = (raw || '{}').trim();
    if (!text) return {};
    try {
        return JSON.parse(text) as Record<string, unknown>;
    } catch {
        // 酷我 search.kuwo.cn/r.s 返回单引号伪 JSON（如 {'ARTISTPIC':'','abslist':[...]}），
        // 这里逐字符将单引号键/值安全转为标准双引号 JSON，避免使用 eval/new Function。
        let out = '';
        let inSingle = false;
        let inDouble = false;
        for (let i = 0; i < text.length; i += 1) {
            const ch = text[i];
            if (inSingle) {
                if (ch === '\\' && i + 1 < text.length) {
                    const next = text[i + 1];
                    i += 1;
                    if (next === "'") out += "'";
                    else if (next === '"') out += '\\"';
                    else if (next === '\\') out += '\\\\';
                    else if (next === 'n' || next === 'r' || next === 't' || next === 'b' || next === 'f' || next === '/' || next === 'u') {
                        out += '\\' + next;
                    } else {
                        out += next;
                    }
                } else if (ch === "'") {
                    out += '"';
                    inSingle = false;
                } else if (ch === '"') {
                    out += '\\"';
                } else if (ch === '\n') {
                    out += '\\n';
                } else if (ch === '\r') {
                    out += '\\r';
                } else if (ch === '\t') {
                    out += '\\t';
                } else {
                    out += ch;
                }
                continue;
            }
            if (inDouble) {
                if (ch === '\\' && i + 1 < text.length) {
                    out += ch + text[i + 1];
                    i += 1;
                } else {
                    if (ch === '"') inDouble = false;
                    out += ch;
                }
                continue;
            }
            if (ch === "'") {
                out += '"';
                inSingle = true;
            } else if (ch === '"') {
                out += ch;
                inDouble = true;
            } else {
                out += ch;
            }
        }
        return JSON.parse(out) as Record<string, unknown>;
    }
}

function resolveKuwoCoverUrl(item: Record<string, unknown>): string {
    const raw = String(item.hts_MVPIC || item.web_albumpic_short || item.web_artistpic_short || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw.replace(/^http:\/\//i, 'https://');
    const rel = raw.replace(/^\/+/, '').replace(/^120\//, '300/');
    return `https://img4.kuwo.cn/star/albumcover/${rel}`;
}

async function bdFetchText(url: string): Promise<string> {
    const bridge = getBridge();
    if (!bridge?.httpFetch) throw new Error('foliaMobile.httpFetch unavailable');
    const resp = await bridge.httpFetch({
        url,
        method: 'GET',
        headers: {
            'User-Agent': 'Mozilla/5.0 (Linux; HarmonyOS) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
            Referer: 'https://bodian.kuwo.cn/',
        },
        timeoutMs: 15000,
    });
    if (!resp || !resp.ok || resp.status >= 400) {
        return '';
    }
    return resp.body || '';
}

async function bdFetchJson(url: string): Promise<Record<string, unknown>> {
    const body = await bdFetchText(url);
    if (!body) return {};
    try {
        return parseLooseJson(body);
    } catch {
        return {};
    }
}

export function registerMobileBodianSource(): void {
    const provider: OnlineMusicProvider = {
        id: BODIAN_ID,
        displayName: '波点音乐',
        shortName: '波点',
        capabilities: {
            search: true,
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
        search: {
            searchSongs: async (keyword: string, options?: { limit?: number; offset?: number }) => {
                const limit = Math.max(1, Math.min(100, Number(options?.limit) || 30));
                const offset = Math.max(0, Number(options?.offset) || 0);
                const page = Math.floor(offset / limit) + 1;
                const res = await bdFetchJson(`https://search.kuwo.cn/r.s?all=${encodeURIComponent(keyword)}&ft=music&rformat=json&encoding=utf8&rn=${limit}&pn=${page - 1}&vipver=1&client=kt`);
                const rawList = Array.isArray(res.abslist) ? res.abslist as Array<Record<string, unknown>> : [];
                const songs: SongResult[] = rawList.map(item => {
                    const rid = String(item.MUSICRID || '').replace(/^MUSIC_/, '');
                    const title = decodeHtmlEntities(String(item.SONGNAME || item.NAME || ''));
                    const artistName = decodeHtmlEntities(String(item.ARTIST || ''));
                    const albumName = decodeHtmlEntities(String(item.ALBUM || '波点音乐'));
                    const durationMs = Math.max(0, Number(item.DURATION ?? 0) || 0) * 1000;
                    const coverUrl = resolveKuwoCoverUrl(item);
                    return {
                        id: `bodian:${rid}`,
                        name: title || rid,
                        artists: [{ id: `bodian-ar:${artistName || 'unknown'}`, name: artistName || '未知艺术家' }],
                        album: { id: `bodian-al:${albumName || 'default'}`, name: albumName || '波点音乐', ...(coverUrl ? { coverUrl } : {}) },
                        durationMs,
                        sourceRef: { kind: 'online', providerId: BODIAN_ID, mediaId: rid },
                        title,
                        artist: artistName,
                        duration: durationMs,
                        coverUrl,
                        source: 'online',
                        providerId: BODIAN_ID,
                        sourceSongId: rid,
                        onlineSource: { providerId: BODIAN_ID, songId: rid },
                    } as unknown as SongResult;
                }).filter(s => Boolean((s as unknown as { sourceSongId: string }).sourceSongId));
                const total = Number(res.TOTAL ?? 0) || 0;
                return {
                    items: songs,
                    total: total || songs.length,
                    hasMore: total > 0 ? (offset + songs.length) < total && songs.length > 0 : songs.length >= limit,
                    nextOffset: offset + songs.length,
                };
            },
        } as unknown as OnlineMusicProvider['search'],
        playback: {
            getAudioSource: async (song: SongResult) => {
                const rid = String((song as unknown as { sourceSongId?: string }).sourceSongId || song.id).replace(/^bodian:/, '');
                const rawBody = (await bdFetchText(`https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=${encodeURIComponent(rid)}&format=mp3`)).trim();
                let url = '';
                if (/^https?:\/\//i.test(rawBody)) {
                    url = rawBody;
                } else if (rawBody) {
                    try {
                        const parsed = parseLooseJson(rawBody);
                        url = String(parsed.url || '').trim();
                    } catch {
                        url = '';
                    }
                }
                if (!/^https?:\/\//i.test(url)) return null;
                return { url, fetchedAt: Date.now(), quality: 'high' };
            },
        } as unknown as OnlineMusicProvider['playback'],
    };
    registerOnlineMusicProvider(provider);
}
