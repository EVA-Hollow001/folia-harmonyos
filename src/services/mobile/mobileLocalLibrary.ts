// src/services/mobile/mobileLocalLibrary.ts
// 鸿蒙手机版完整本地音乐曲库：
// 调用系统 DocumentViewPicker 选歌 → 读取音频并解析真实 ID3/FLAC/M4A 元数据与内嵌封面 → 写入 IndexedDB (saveLocalSongs) → 通知曲库刷新。

import type { LocalSong } from '../../types';
import { saveLocalSongs } from '../db';
import { notifyLocalMusicUpdated } from '../localMusicEvents';
import { parseEmbeddedMetadataAsync } from '../../utils/localMetadataWorkerClient';
import { stageLocalCoverAsset } from '../localCoverAssetService';
import { buildImportedMetadataSnapshot } from '../../utils/localSongMetadata';

export interface MobilePickedAudioItem {
    id: string;
    name: string;
    uri: string;
    url: string;
    size: number;
    mimeType: string;
}

interface MobileBridge {
    pickLocalAudio?: (maxSelect?: number) => Promise<MobilePickedAudioItem[]>;
    pickLocalAudioFolder?: (maxSelect?: number) => Promise<MobilePickedAudioItem[]>;
    listLocalAudio?: () => Promise<MobilePickedAudioItem[]>;
    readLocalAudioSlice?: (id: string, offset?: number, length?: number) => Promise<string | null>;
}

function base64ToUint8Array(b64: string): Uint8Array {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}

const getBridge = (): MobileBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileBridge }).foliaMobile
        : undefined
);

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

interface ParsedMobileMeta {
    title: string;
    artist: string;
    album: string;
    duration: number;
    bitrate: number;
    localCoverAssetId?: string;
    localCoverSource?: 'embedded';
    importedMetadata?: LocalSong['importedMetadata'];
}

async function readMetadataForPickedItem(item: MobilePickedAudioItem): Promise<ParsedMobileMeta> {
    const fallback = parseTitleArtist(item.name);
    const defaultMeta: ParsedMobileMeta = {
        title: fallback.title,
        artist: fallback.artist,
        album: '手机本地音乐',
        duration: 0,
        bitrate: 0,
    };

    const parseSliceBytes = async (sliceBytes: Uint8Array) => {
        const ab = sliceBytes.buffer.slice(sliceBytes.byteOffset, sliceBytes.byteOffset + sliceBytes.byteLength) as ArrayBuffer;
        const file = new File([ab], item.name, { type: item.mimeType || 'audio/mpeg' });
        return await parseEmbeddedMetadataAsync(file, true);
    };

    try {
        const bridge = getBridge();
        let meta: Awaited<ReturnType<typeof parseEmbeddedMetadataAsync>> = null;
        if (bridge?.readLocalAudioSlice) {
            // 优先通过原生头部切片（512KB → 必要时扩至 2MB）解析，超大无损 FLAC 也能毫秒解出标签与封面且不 OOM
            const firstLen = Math.min(item.size > 0 ? item.size : 524288, 524288);
            const firstB64 = await bridge.readLocalAudioSlice(item.id, 0, firstLen);
            if (firstB64) {
                meta = await parseSliceBytes(base64ToUint8Array(firstB64));
            }
            if ((!meta || !meta.cover) && item.size > 524288) {
                const retryLen = Math.min(item.size, 2 * 1024 * 1024);
                const retryB64 = await bridge.readLocalAudioSlice(item.id, 0, retryLen);
                if (retryB64) {
                    const retryMeta = await parseSliceBytes(base64ToUint8Array(retryB64));
                    if (retryMeta) meta = retryMeta;
                }
            }
        } else if (item.size <= 8 * 1024 * 1024) {
            const resp = await fetch(item.url);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const blob = await resp.blob();
            const file = new File([blob], item.name, { type: item.mimeType || blob.type || 'audio/mpeg' });
            meta = await parseEmbeddedMetadataAsync(file, true);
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
            album: meta.album || '手机本地音乐',
            duration: meta.duration || 0,
            bitrate: meta.bitrate || 0,
            localCoverAssetId,
            localCoverSource,
            importedMetadata: buildImportedMetadataSnapshot({
                fileName: item.name,
                embeddedTitle: meta.title,
                fallbackTitle: fallback.title,
                embeddedArtist: meta.artist,
                fallbackArtist: fallback.artist,
                embeddedAlbum: meta.album,
            }),
        };
    } catch {
        return defaultMeta;
    }
}

async function indexPickedAudioItems(items: MobilePickedAudioItem[]): Promise<LocalSong[]> {
    if (!Array.isArray(items) || items.length === 0) return [];
    const songs: LocalSong[] = [];
    for (const item of items) {
        const meta = await readMetadataForPickedItem(item);
        songs.push({
            id: `mobile-local:${item.id}`,
            title: meta.title || item.name,
            artist: meta.artist || '未知艺术家',
            album: meta.album || '手机本地音乐',
            duration: meta.duration || 0,
            fileName: item.name,
            filePath: item.url,
            fileSize: item.size || 0,
            fileLastModified: Date.now(),
            mimeType: item.mimeType || 'audio/mpeg',
            bitrate: meta.bitrate || 0,
            localCoverAssetId: meta.localCoverAssetId,
            localCoverSource: meta.localCoverSource,
            importedMetadata: meta.importedMetadata,
            addedAt: Date.now(),
            source: 'local',
        } as unknown as LocalSong);
    }
    await saveLocalSongs(songs);
    notifyLocalMusicUpdated();
    return songs;
}

export async function importMobileLocalAudio(maxSelect = 200): Promise<LocalSong[]> {
    const bridge = getBridge();
    if (!bridge?.pickLocalAudio) return [];
    const items = await bridge.pickLocalAudio(maxSelect);
    return indexPickedAudioItems(items);
}

export async function importMobileLocalFolder(maxImport = 1000): Promise<LocalSong[]> {
    const bridge = getBridge();
    if (!bridge?.pickLocalAudioFolder) return [];
    const items = await bridge.pickLocalAudioFolder(maxImport);
    return indexPickedAudioItems(items);
}

export function resolveMobileLocalAudioUrl(song: Pick<LocalSong, 'id' | 'filePath'>): string | null {
    const path = String(song.filePath || '');
    if (path.startsWith('https://folia.local/local-audio/')) return path;
    const id = String(song.id || '');
    if (id.startsWith('mobile-local:')) {
        return `https://folia.local/local-audio/${id.slice('mobile-local:'.length)}`;
    }
    return null;
}
