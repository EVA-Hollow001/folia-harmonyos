// src/services/externalAudioService.ts
// 外部拉起音频（ohos.want.action.viewData / folia://）的共享解析与索引服务。
// 约束：不依赖 src/stores。

import type { LocalSong } from '../types';
import { deleteLocalSongs, getLocalSongs, saveLocalSongs } from './db';
import { notifyLocalMusicUpdated } from './localMusicEvents';
import { parseEmbeddedMetadataAsync } from '../utils/localMetadataWorkerClient';
import { stageLocalCoverAsset } from './localCoverAssetService';
import { buildImportedMetadataSnapshot } from '../utils/localSongMetadata';

export interface ElectronExternalAudioItem {
    id: string;
    name: string;
    uri: string;
    url: string;
    size: number;
    mimeType: string;
    mtimeMs?: number;
}

export interface ExternalAudioOpenPayload {
    seq: string;
    item: ElectronExternalAudioItem;
}

const EMBEDDED_COVER_EXT_RE = /\.(mp3|flac|m4a|mp4|aac|ogg|opus)$/i;
const electronExternalUrlBySongId = new Map<string, string>();
let initialPendingPromise: Promise<{ platform: 'mobile' | 'electron'; payload: ExternalAudioOpenPayload } | null> | null = null;

function parseTitleArtist(fileName: string): { title: string; artist: string } {
    const clean = fileName.replace(/\.[a-z0-9]{2,5}$/i, '').trim();
    const parts = clean.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) {
        return {
            artist: parts[0].trim() || '未知艺术家',
            title: parts.slice(1).join(' - ').trim() || clean,
        };
    }
    return { title: clean || fileName, artist: '未知艺术家' };
}

export function buildFallbackImportedMetadata(fileName: string, title: string, artist: string, album: string): LocalSong['importedMetadata'] {
    return buildImportedMetadataSnapshot({
        fileName,
        fallbackTitle: title,
        fallbackArtist: artist,
        embeddedAlbum: album,
    });
}

export function parseExternalAudioPayload(raw: unknown): ExternalAudioOpenPayload | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as { seq?: unknown; item?: unknown };
    if (!obj.item || typeof obj.item !== 'object') return null;
    const item = obj.item as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const uri = typeof item.uri === 'string' ? item.uri.trim() : '';
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    const size = typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0 ? item.size : 0;
    const mimeType = typeof item.mimeType === 'string' && item.mimeType.trim() ? item.mimeType.trim() : 'audio/mpeg';
    const mtimeMs = typeof item.mtimeMs === 'number' && Number.isFinite(item.mtimeMs) && item.mtimeMs > 0
        ? item.mtimeMs
        : undefined;
    if (!id || !name || !url) return null;
    const seq = typeof obj.seq === 'string' ? obj.seq : '';
    return {
        seq,
        item: {
            id,
            name,
            uri,
            url,
            size,
            mimeType,
            mtimeMs,
        },
    };
}

export function resolveElectronExternalAudioUrl(song: Pick<LocalSong, 'id' | 'filePath'>): string | null {
    const id = String(song.id || '');
    return electronExternalUrlBySongId.get(id) ?? null;
}

export async function resolveLiveElectronExternalAudioUrl(song: Pick<LocalSong, 'id' | 'filePath'>): Promise<string | null> {
    const id = String(song.id || '');
    if (!id.startsWith('electron-ext:')) return null;
    const remembered = electronExternalUrlBySongId.get(id);
    if (remembered) return remembered;
    const getter = typeof window !== 'undefined' ? window.electron?.externalAudio?.getUrl : undefined;
    if (!getter) return null;
    const rawId = id.slice('electron-ext:'.length);
    if (!rawId) return null;
    try {
        const liveUrl = await getter(rawId);
        if (typeof liveUrl === 'string' && liveUrl.startsWith('http://127.0.0.1:')) {
            electronExternalUrlBySongId.set(id, liveUrl);
            return liveUrl;
        }
    } catch {
        // ignore
    }
    return null;
}

export function forgetElectronExternalAudioUrl(songId: string): void {
    electronExternalUrlBySongId.delete(songId);
}

export async function pruneStaleElectronExternalSongs(): Promise<void> {
    const getter = typeof window !== 'undefined' ? window.electron?.externalAudio?.getUrl : undefined;
    if (!getter) return;
    try {
        const songs = await getLocalSongs();
        const extSongs = songs.filter((s) => String(s.id || '').startsWith('electron-ext:'));
        if (extSongs.length === 0) return;
        const staleIds: string[] = [];
        for (const s of extSongs) {
            const liveUrl = await resolveLiveElectronExternalAudioUrl(s);
            if (!liveUrl) {
                staleIds.push(s.id);
                electronExternalUrlBySongId.delete(s.id);
            }
        }
        if (staleIds.length > 0) {
            await deleteLocalSongs(staleIds);
            notifyLocalMusicUpdated();
        }
    } catch {
        // ignore startup prune errors
    }
}

/** StrictMode-safe idempotent cold-start pending intent fetch. */
export function consumeInitialExternalAudio(
    isMobile: boolean,
): Promise<{ platform: 'mobile' | 'electron'; payload: ExternalAudioOpenPayload } | null> {
    if (initialPendingPromise) return initialPendingPromise;
    initialPendingPromise = (async () => {
        if (isMobile) {
            const mobileApi = typeof window !== 'undefined'
                ? (window as unknown as { foliaMobile?: { consumePendingExternalAudio?: () => Promise<unknown> } }).foliaMobile
                : undefined;
            if (!mobileApi?.consumePendingExternalAudio) return null;
            try {
                const raw = await mobileApi.consumePendingExternalAudio();
                const payload = parseExternalAudioPayload(raw);
                return payload ? { platform: 'mobile', payload } : null;
            } catch {
                return null;
            }
        }
        const electronApi = typeof window !== 'undefined' ? window.electron?.externalAudio : undefined;
        if (!electronApi?.consumePending) return null;
        try {
            const raw = await electronApi.consumePending();
            const payload = parseExternalAudioPayload(raw);
            return payload ? { platform: 'electron', payload } : null;
        } catch {
            return null;
        }
    })();
    return initialPendingPromise;
}

export function __resetElectronExternalAudioUrlCacheForTests(): void {
    electronExternalUrlBySongId.clear();
    initialPendingPromise = null;
}

interface ParsedExternalMeta {
    title: string;
    artist: string;
    album: string;
    duration: number;
    bitrate: number;
    trackNumber?: number;
    discNumber?: number;
    replayGain?: number;
    replayGainTrackGain?: number;
    replayGainTrackPeak?: number;
    replayGainAlbumGain?: number;
    replayGainAlbumPeak?: number;
    localCoverAssetId?: string;
    localCoverSource?: 'embedded';
    importedMetadata: LocalSong['importedMetadata'];
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function readMetadataForElectronItem(item: ElectronExternalAudioItem): Promise<ParsedExternalMeta> {
    const fallback = parseTitleArtist(item.name);
    const defaultMeta: ParsedExternalMeta = {
        title: fallback.title,
        artist: fallback.artist,
        album: '外部打开的音频',
        duration: 0,
        bitrate: 0,
        importedMetadata: buildFallbackImportedMetadata(item.name, fallback.title, fallback.artist, '外部打开的音频'),
    };

    const reader = typeof window !== 'undefined' ? window.electron?.externalAudio?.readRange : undefined;
    if (!reader) return defaultMeta;

    const parseSlice = async (rawSlice: Uint8Array | ArrayBuffer | null) => {
        if (!rawSlice) return null;
        const bytes = rawSlice instanceof Uint8Array
            ? rawSlice
            : (rawSlice instanceof ArrayBuffer ? new Uint8Array(rawSlice) : null);
        if (!bytes || bytes.byteLength === 0) return null;
        const file = new File([toExactArrayBuffer(bytes)], item.name, { type: item.mimeType || 'audio/mpeg' });
        return await parseEmbeddedMetadataAsync(file, true);
    };

    try {
        const firstLen = Math.min(item.size > 0 ? item.size : 524288, 524288);
        let meta = await parseSlice(await reader(item.id, 0, firstLen));
        if ((!meta || !meta.cover) && item.size > 524288 && EMBEDDED_COVER_EXT_RE.test(item.name)) {
            const retryLen = Math.min(item.size, 2 * 1024 * 1024);
            const retryMeta = await parseSlice(await reader(item.id, 0, retryLen));
            if (retryMeta) meta = retryMeta;
        }
        if (!meta) return defaultMeta;

        let localCoverAssetId: string | undefined;
        let localCoverSource: 'embedded' | undefined;
        if (meta.cover && meta.coverAssetId) {
            stageLocalCoverAsset(meta.coverAssetId, meta.cover);
            localCoverAssetId = meta.coverAssetId;
            localCoverSource = 'embedded';
        }
        return {
            title: meta.title || fallback.title,
            artist: meta.artist || fallback.artist,
            album: meta.album || '外部打开的音频',
            duration: meta.duration || 0,
            bitrate: meta.bitrate || 0,
            trackNumber: meta.trackNumber,
            discNumber: meta.discNumber,
            replayGain: meta.replayGain,
            replayGainTrackGain: meta.replayGainTrackGain,
            replayGainTrackPeak: meta.replayGainTrackPeak,
            replayGainAlbumGain: meta.replayGainAlbumGain,
            replayGainAlbumPeak: meta.replayGainAlbumPeak,
            localCoverAssetId,
            localCoverSource,
            importedMetadata: buildImportedMetadataSnapshot({
                fileName: item.name,
                embeddedTitle: meta.title,
                fallbackTitle: fallback.title,
                embeddedArtist: meta.artist,
                embeddedArtists: meta.artists,
                fallbackArtist: fallback.artist,
                embeddedAlbum: meta.album,
            }),
        };
    } catch {
        return defaultMeta;
    }
}

export async function indexElectronExternalAudioItem(item: ElectronExternalAudioItem): Promise<LocalSong | null> {
    if (!item || !item.id || !item.url) return null;
    const songId = `electron-ext:${item.id}`;
    electronExternalUrlBySongId.set(songId, item.url);

    const existingSongs = await getLocalSongs();
    const rawPrev = existingSongs.find((s) => s.id === songId);
    // Only merge with previous record if it refers to the same file (guards against legacy colliding IDs)
    const prev = rawPrev && rawPrev.fileName === item.name && (!rawPrev.fileSize || !item.size || rawPrev.fileSize === item.size)
        ? rawPrev
        : undefined;
    const meta = await readMetadataForElectronItem(item);
    const now = Date.now();
    const keepCustomTitle = Boolean(prev && prev.titleOrigin && prev.titleOrigin !== 'import');
    const keepExistingCover = Boolean(prev?.localCoverAssetId && prev.localCoverSource && prev.localCoverSource !== 'embedded');
    const baseRecord = prev ? ({ ...prev } as Record<string, unknown>) : {};

    const song = {
        ...baseRecord,
        id: songId,
        title: keepCustomTitle ? prev!.title : (meta.title || item.name),
        titleOrigin: prev?.titleOrigin ?? 'import',
        artist: meta.artist || (baseRecord.artist as string | undefined) || '未知艺术家',
        album: meta.album || (baseRecord.album as string | undefined) || '外部打开的音频',
        duration: meta.duration || prev?.duration || 0,
        fileName: item.name,
        filePath: item.url,
        fileSize: item.size || prev?.fileSize || 0,
        fileLastModified: item.mtimeMs ?? now,
        mimeType: item.mimeType || prev?.mimeType || 'audio/mpeg',
        bitrate: meta.bitrate || prev?.bitrate || 0,
        trackNumber: meta.trackNumber ?? prev?.trackNumber,
        discNumber: meta.discNumber ?? prev?.discNumber,
        replayGain: meta.replayGain ?? prev?.replayGain,
        replayGainTrackGain: meta.replayGainTrackGain ?? prev?.replayGainTrackGain,
        replayGainTrackPeak: meta.replayGainTrackPeak ?? prev?.replayGainTrackPeak,
        replayGainAlbumGain: meta.replayGainAlbumGain ?? prev?.replayGainAlbumGain,
        replayGainAlbumPeak: meta.replayGainAlbumPeak ?? prev?.replayGainAlbumPeak,
        localCoverAssetId: keepExistingCover ? prev!.localCoverAssetId : (meta.localCoverAssetId ?? prev?.localCoverAssetId),
        localCoverSource: keepExistingCover ? prev!.localCoverSource : (meta.localCoverSource ?? prev?.localCoverSource),
        importedMetadata: meta.importedMetadata ?? prev?.importedMetadata ?? buildFallbackImportedMetadata(item.name, meta.title, meta.artist, meta.album),
        addedAt: prev?.addedAt ?? now,
        source: 'local',
    } as unknown as LocalSong;

    await saveLocalSongs([song]);
    notifyLocalMusicUpdated();
    return song;
}
