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

async function bdFetchJson(url: string): Promise<Record<string, unknown>> {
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
    return JSON.parse(resp.body || '{}') as Record<string, unknown>;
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
                const limit = options?.limit ?? 30;
                const page = Math.floor((options?.offset ?? 0) / limit) + 1;
                const res = await bdFetchJson(`https://search.kuwo.cn/r.s?all=${encodeURIComponent(keyword)}&ft=music&rformat=json&encoding=utf8&rn=${limit}&pn=${page - 1}&vipver=1&client=kt`);
                const rawList = Array.isArray(res.abslist) ? res.abslist as Array<Record<string, unknown>> : [];
                const songs: SongResult[] = rawList.map(item => {
                    const rid = String(item.MUSICRID || '').replace(/^MUSIC_/, '');
                    return {
                        id: `bodian:${rid}`,
                        title: String(item.SONGNAME || item.NAME || ''),
                        artist: String(item.ARTIST || ''),
                        album: String(item.ALBUM || '波点音乐'),
                        duration: Number(item.DURATION ?? 0) * 1000,
                        coverUrl: '',
                        source: 'online',
                        providerId: BODIAN_ID,
                        sourceSongId: rid,
                        onlineSource: { providerId: BODIAN_ID, songId: rid },
                    } as unknown as SongResult;
                }).filter(s => Boolean((s as unknown as { sourceSongId: string }).sourceSongId));
                return {
                    items: songs,
                    total: Number(res.TOTAL ?? songs.length),
                    hasMore: songs.length >= limit,
                    nextOffset: (options?.offset ?? 0) + songs.length,
                };
            },
        } as unknown as OnlineMusicProvider['search'],
        playback: {
            getAudioSource: async (song: SongResult) => {
                const rid = String((song as unknown as { sourceSongId?: string }).sourceSongId || song.id).replace(/^bodian:/, '');
                const res = await bdFetchJson(`https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=${encodeURIComponent(rid)}&format=mp3`);
                const url = String(res.url || '');
                return url.startsWith('http') ? { url, fetchedAt: Date.now(), quality: 'high' } : null;
            },
        } as unknown as OnlineMusicProvider['playback'],
    };
    registerOnlineMusicProvider(provider);
}
