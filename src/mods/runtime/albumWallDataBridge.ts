import type { MutableRefObject } from 'react';
import type { LocalSong, SongResult } from '@/types';
import type { SubsonicAlbum } from '@/types/navidrome';
import { appDatabase } from '@/services/appDatabase';
import { getPreferredLocalSongCoverUrl } from '@/services/localCoverAssetUrl';
import {
    getNavidromeConfig,
    isNavidromeEnabled,
    navidromeApi,
} from '@/services/navidromeService';
import { getFoliaPlaylists } from '@/services/foliaPlaylist/foliaPlaylistService';
import { buildLocalEntrySong } from '@/services/foliaPlaylist/foliaPlaylistRows';
import { getImportedAlbumName, getImportedArtistNames } from '@/utils/localLibraryNames';
import { useFoliaPlaylistsStore } from '@/stores/useFoliaPlaylistsStore';
import type { FoliumAppActions } from './hostActions';

// src/mods/runtime/albumWallDataBridge.ts
// Read-only multi-source catalog + safe album playback bridge for the 3D Album Wall Ultra mod.
// Lets the gallery browse Local Library, Navidrome, and Folia Playlists beyond the current queue.

export interface AlbumWallTrackDto {
    key: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
    cover: string;
    trackIdx: number;
}

export interface AlbumWallAlbumDto {
    key: string;
    albumId?: string;
    title: string;
    artist: string;
    year: number;
    songCount: number;
    cover: string;
    source: 'local' | 'navidrome' | 'playlists';
    tracks?: AlbumWallTrackDto[];
}

export interface AlbumWallSourcesInfo {
    queue: boolean;
    local: boolean;
    navidrome: boolean;
    playlists: boolean;
}

export interface AlbumWallDataBridge {
    getAvailableSources: () => AlbumWallSourcesInfo;
    getLocalAlbums: () => Promise<AlbumWallAlbumDto[]>;
    getNavidromeAlbums: () => Promise<AlbumWallAlbumDto[]>;
    getNavidromeAlbumTracks: (albumId: string) => Promise<AlbumWallTrackDto[]>;
    getPlaylistAlbums: () => Promise<AlbumWallAlbumDto[]>;
    getCachedTracks: (albumKey: string) => Promise<AlbumWallTrackDto[]>;
    playAlbum: (albumKey: string, startIndex?: number, shuffle?: boolean) => Promise<boolean>;
    enqueueAlbum: (albumKey: string) => Promise<boolean>;
}

const songArtistText = (song: SongResult): string => {
    const raw = (song as unknown as { artists?: unknown; artist?: unknown }).artists;
    if (Array.isArray(raw)) {
        return raw
            .map(a => (typeof a === 'string' ? a : (a && typeof a === 'object' && 'name' in a ? String((a as { name?: unknown }).name || '') : '')))
            .filter(Boolean)
            .join(' / ');
    }
    const single = (song as unknown as { artist?: unknown }).artist;
    return typeof single === 'string' ? single : '';
};

const songAlbumText = (song: SongResult): string => {
    const raw = (song as unknown as { album?: unknown }).album;
    if (typeof raw === 'string') return raw.trim();
    if (raw && typeof raw === 'object' && 'name' in raw) return String((raw as { name?: unknown }).name || '').trim();
    return '';
};

const songCoverUrl = (song: SongResult): string => {
    const s = song as unknown as {
        coverUrl?: unknown;
        album?: { coverUrl?: unknown; picUrl?: unknown };
        navidromeData?: { coverArtUrl?: unknown };
    };
    if (typeof s.coverUrl === 'string' && s.coverUrl) return s.coverUrl;
    if (typeof s.navidromeData?.coverArtUrl === 'string' && s.navidromeData.coverArtUrl) return s.navidromeData.coverArtUrl;
    if (typeof s.album?.coverUrl === 'string' && s.album.coverUrl) return s.album.coverUrl;
    if (typeof s.album?.picUrl === 'string' && s.album.picUrl) return s.album.picUrl;
    return '';
};

const songDurationSec = (song: SongResult): number => {
    const s = song as unknown as { durationMs?: unknown; duration?: unknown };
    if (typeof s.durationMs === 'number' && Number.isFinite(s.durationMs) && s.durationMs > 0) return s.durationMs / 1000;
    if (typeof s.duration === 'number' && Number.isFinite(s.duration) && s.duration > 0) return s.duration > 1000 ? s.duration / 1000 : s.duration;
    return 0;
};

const songDisplayTitle = (song: SongResult): string => {
    const s = song as unknown as { name?: unknown; title?: unknown };
    return String(s.name || s.title || '未知曲目');
};

const songStableKey = (song: SongResult, fallback: string): string => {
    const s = song as unknown as { id?: unknown; sourceRef?: { kind?: string; mediaId?: string } };
    if (s.sourceRef?.kind && s.sourceRef?.mediaId) return `${s.sourceRef.kind}:${s.sourceRef.mediaId}`;
    return s.id !== undefined ? String(s.id) : fallback;
};

const localYearOf = (song: LocalSong): number => {
    const raw = (song as unknown as { year?: unknown }).year;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 1900 && raw < 2200) return raw;
    if (typeof raw === 'string') {
        const y = parseInt(raw.slice(0, 4), 10);
        if (y > 1900 && y < 2200) return y;
    }
    return 0;
};

const fisherYatesCopy = <T,>(arr: readonly T[]): T[] => {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = out[i];
        out[i] = out[j];
        out[j] = tmp;
    }
    return out;
};

const toTrackDtos = (songs: readonly SongResult[], coverFallback: string): AlbumWallTrackDto[] => (
    songs.map((song, idx) => ({
        key: songStableKey(song, `t-${idx}`),
        title: songDisplayTitle(song),
        artist: songArtistText(song),
        album: songAlbumText(song),
        duration: songDurationSec(song),
        cover: songCoverUrl(song) || coverFallback,
        trackIdx: idx,
    }))
);

export const installAlbumWallDataBridge = (actionsRef: MutableRefObject<FoliumAppActions>): (() => void) => {
    if (typeof window === 'undefined') return () => {};
    const albumSongsMap = new Map<string, SongResult[]>();
    const albumCoverMap = new Map<string, string>();
    const navidromeAlbumMeta = new Map<string, SubsonicAlbum>();

    const fetchNavidromeTracksInternal = async (albumId: string): Promise<SongResult[]> => {
        const key = `nd:${albumId}`;
        const existing = albumSongsMap.get(key);
        if (existing && existing.length > 0) return existing;
        const cfg = getNavidromeConfig();
        if (!isNavidromeEnabled() || !cfg) return [];
        const detail = await navidromeApi.getAlbum(cfg, albumId);
        if (!detail || !Array.isArray(detail.song) || detail.song.length === 0) return [];
        navidromeAlbumMeta.set(albumId, detail);
        const mapped: SongResult[] = detail.song.map(s => navidromeApi.toNavidromeSong(cfg, s, detail));
        albumSongsMap.set(key, mapped);
        if (detail.coverArt) {
            albumCoverMap.set(key, navidromeApi.getCoverArtUrl(cfg, detail.coverArt, 600));
        }
        return mapped;
    };

    const bridge: AlbumWallDataBridge = {
        getAvailableSources: () => ({
            queue: true,
            local: true,
            navidrome: isNavidromeEnabled() && Boolean(getNavidromeConfig()),
            playlists: useFoliaPlaylistsStore.getState().playlists.length > 0 || true,
        }),

        getLocalAlbums: async () => {
            try {
                const songs = await appDatabase.local_music.toArray();
                const groups = new Map<string, { meta: AlbumWallAlbumDto; list: SongResult[] }>();
                for (const song of songs) {
                    const albumName = (song.onlineMetadata?.album?.name || getImportedAlbumName(song) || '未知专辑').trim() || '未知专辑';
                    const key = `local:${albumName}`;
                    const artist = (
                        song.onlineMetadata?.artists?.map(a => a.name).filter(Boolean).join(' / ')
                        || getImportedArtistNames(song).join(' / ')
                        || ''
                    ).trim();
                    const cover = getPreferredLocalSongCoverUrl(song) || song.onlineMetadata?.coverUrl || '';
                    const year = localYearOf(song);
                    const songResult = buildLocalEntrySong(song);
                    let group = groups.get(key);
                    if (!group) {
                        group = {
                            meta: {
                                key,
                                title: albumName,
                                artist,
                                year,
                                songCount: 0,
                                cover,
                                source: 'local',
                            },
                            list: [],
                        };
                        groups.set(key, group);
                    }
                    if (!group.meta.cover && cover) group.meta.cover = cover;
                    if (!group.meta.artist && artist) group.meta.artist = artist;
                    if (!group.meta.year && year) group.meta.year = year;
                    group.list.push(songResult);
                    group.meta.songCount = group.list.length;
                }
                const out: AlbumWallAlbumDto[] = [];
                groups.forEach(({ meta, list }, key) => {
                    albumSongsMap.set(key, list);
                    if (meta.cover) albumCoverMap.set(key, meta.cover);
                    out.push({ ...meta, tracks: toTrackDtos(list, meta.cover) });
                });
                return out;
            } catch (err) {
                console.warn('[AlbumWallBridge] getLocalAlbums failed', err);
                return [];
            }
        },

        getNavidromeAlbums: async () => {
            try {
                const cfg = getNavidromeConfig();
                if (!isNavidromeEnabled() || !cfg) return [];
                let list = await navidromeApi.getAlbumList2(cfg, 'newest', 200, 0);
                if (!list || list.length === 0) {
                    list = await navidromeApi.getAlbumList2(cfg, 'alphabeticalByName', 200, 0);
                }
                if (!list) return [];
                return list.map((a): AlbumWallAlbumDto => {
                    const key = `nd:${a.id}`;
                    const cover = a.coverArt ? navidromeApi.getCoverArtUrl(cfg, a.coverArt, 600) : '';
                    navidromeAlbumMeta.set(a.id, a);
                    if (cover) albumCoverMap.set(key, cover);
                    return {
                        key,
                        albumId: a.id,
                        title: a.name || '未知专辑',
                        artist: a.artist || '',
                        year: typeof a.year === 'number' ? a.year : 0,
                        songCount: typeof a.songCount === 'number' ? a.songCount : 0,
                        cover,
                        source: 'navidrome',
                    };
                });
            } catch (err) {
                console.warn('[AlbumWallBridge] getNavidromeAlbums failed', err);
                return [];
            }
        },

        getNavidromeAlbumTracks: async (albumId: string) => {
            try {
                const list = await fetchNavidromeTracksInternal(albumId);
                return toTrackDtos(list, albumCoverMap.get(`nd:${albumId}`) || '');
            } catch (err) {
                console.warn('[AlbumWallBridge] getNavidromeAlbumTracks failed', err);
                return [];
            }
        },

        getPlaylistAlbums: async () => {
            try {
                const playlists = await getFoliaPlaylists();
                const groups = new Map<string, { meta: AlbumWallAlbumDto; list: SongResult[]; seenSong: Set<string> }>();
                for (const pl of playlists) {
                    for (const entry of pl.entries || []) {
                        const song = entry.song;
                        if (!song) continue;
                        const albumName = songAlbumText(song) || '未知专辑';
                        const key = `pl:${albumName}`;
                        const sk = songStableKey(song, entry.key);
                        const artist = songArtistText(song);
                        const cover = songCoverUrl(song);
                        let group = groups.get(key);
                        if (!group) {
                            group = {
                                meta: {
                                    key,
                                    title: albumName,
                                    artist,
                                    year: 0,
                                    songCount: 0,
                                    cover,
                                    source: 'playlists',
                                },
                                list: [],
                                seenSong: new Set<string>(),
                            };
                            groups.set(key, group);
                        }
                        if (group.seenSong.has(sk)) continue;
                        group.seenSong.add(sk);
                        if (!group.meta.cover && cover) group.meta.cover = cover;
                        if (!group.meta.artist && artist) group.meta.artist = artist;
                        group.list.push(song);
                        group.meta.songCount = group.list.length;
                    }
                }
                const out: AlbumWallAlbumDto[] = [];
                groups.forEach(({ meta, list }, key) => {
                    albumSongsMap.set(key, list);
                    if (meta.cover) albumCoverMap.set(key, meta.cover);
                    out.push({ ...meta, tracks: toTrackDtos(list, meta.cover) });
                });
                return out;
            } catch (err) {
                console.warn('[AlbumWallBridge] getPlaylistAlbums failed', err);
                return [];
            }
        },

        getCachedTracks: async (albumKey: string) => {
            if (albumKey.startsWith('nd:') && (!albumSongsMap.has(albumKey) || (albumSongsMap.get(albumKey)?.length ?? 0) === 0)) {
                const list = await fetchNavidromeTracksInternal(albumKey.slice(3));
                return toTrackDtos(list, albumCoverMap.get(albumKey) || '');
            }
            const list = albumSongsMap.get(albumKey) || [];
            return toTrackDtos(list, albumCoverMap.get(albumKey) || '');
        },

        playAlbum: async (albumKey: string, startIndex = 0, shuffle = false) => {
            try {
                let list = albumSongsMap.get(albumKey);
                if ((!list || list.length === 0) && albumKey.startsWith('nd:')) {
                    list = await fetchNavidromeTracksInternal(albumKey.slice(3));
                }
                if (!list || list.length === 0) return false;
                const playList = shuffle ? fisherYatesCopy(list) : list.slice();
                const safeIdx = shuffle ? 0 : Math.max(0, Math.min(playList.length - 1, startIndex));
                await actionsRef.current.playQueueSong(playList[safeIdx], playList, false);
                return true;
            } catch (err) {
                console.warn('[AlbumWallBridge] playAlbum failed', err);
                return false;
            }
        },

        enqueueAlbum: async (albumKey: string) => {
            try {
                let list = albumSongsMap.get(albumKey);
                if ((!list || list.length === 0) && albumKey.startsWith('nd:')) {
                    list = await fetchNavidromeTracksInternal(albumKey.slice(3));
                }
                if (!list || list.length === 0) return false;
                for (const song of list) {
                    actionsRef.current.enqueue(song);
                }
                return true;
            } catch (err) {
                console.warn('[AlbumWallBridge] enqueueAlbum failed', err);
                return false;
            }
        },
    };

    const win = window as unknown as { __foliaAlbumWallData?: AlbumWallDataBridge };
    win.__foliaAlbumWallData = bridge;
    return () => {
        if (win.__foliaAlbumWallData === bridge) {
            delete win.__foliaAlbumWallData;
        }
    };
};
