import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalSong, SongResult } from '@/types';

const env = vi.hoisted(() => ({
    records: new Map<string, LocalSong>(),
    mobileUrlMap: new Map<string, string>(),
    fileResult: null as File | null,
}));

vi.mock('@/services/db', () => ({
    getLocalSong: async (id: string) => env.records.get(id),
}));
vi.mock('@/services/localMusicService', () => ({
    getAudioFromLocalSong: async () => null,
    getFileFromLocalSong: async () => env.fileResult,
    ensureLocalSongCoverAsset: async (song: LocalSong) => song,
}));
vi.mock('@/services/mobile/mobileLocalLibrary', () => ({
    resolveMobileLocalAudioUrl: (song: Pick<LocalSong, 'id' | 'filePath'>) => env.mobileUrlMap.get(song.id) ?? null,
}));
vi.mock('@/services/navidromeService', () => ({
    getNavidromeConfig: () => null,
    navidromeApi: {
        getStreamUrl: () => '',
        getSong: async () => null,
    },
}));

const { loadLocalSongHifiSource, loadQueuedSongHifiSource } = await import('@/components/app/playback/source/songAudioSource');
const { readLocalSourceSpec } = await import('@/services/hifi/sourceSpec');

const mobileSong = {
    id: 'mobile-local:abc123',
    fileName: 'track.flac',
    filePath: 'mobile-local:abc123',
    fileLastModified: 1700000000000,
} as unknown as LocalSong;

const mobileQueued = {
    id: 'mobile-local:abc123',
    name: 'Track',
    isLocal: true,
    localRef: { songId: 'mobile-local:abc123' },
} as unknown as SongResult;

beforeEach(() => {
    env.records.clear();
    env.mobileUrlMap.clear();
    env.fileResult = null;
    env.records.set(mobileSong.id, mobileSong);
});

describe('mobile local HiFi source resolution', () => {
    it('returns a zero-byte File sentinel for mobile-local songs in loadLocalSongHifiSource and loadQueuedSongHifiSource', async () => {
        env.mobileUrlMap.set(mobileSong.id, 'https://folia.local/local-audio/abc123');

        const loaded = await loadLocalSongHifiSource(mobileSong);
        expect(loaded).not.toBeNull();
        expect(loaded?.file).toBeInstanceOf(File);
        expect(loaded?.file.size).toBe(0);
        expect(loaded?.file.name).toBe('track.flac');
        expect(loaded?.localSong).toBe(mobileSong);

        const queued = await loadQueuedSongHifiSource(mobileQueued);
        expect(queued?.kind).toBe('local');
        if (queued?.kind === 'local') {
            expect(queued.file).toBeInstanceOf(File);
            expect(queued.file.size).toBe(0);
            expect(queued.localSong).toBe(mobileSong);
        }
    });

    it('returns null when neither a File handle nor a mobile local URL exists', async () => {
        expect(await loadLocalSongHifiSource(mobileSong)).toBeNull();
        expect(await loadQueuedSongHifiSource(mobileQueued)).toBeNull();
    });

    it('readLocalSourceSpec short-circuits zero-byte sentinel blobs cleanly', async () => {
        const sentinel = new File([], 'track.flac', { type: 'application/octet-stream' });
        const spec = await readLocalSourceSpec(sentinel, 'track.flac');
        expect(spec.origin).toBe('local');
        expect(spec.codec).toBeNull();
        expect(spec.sampleRate).toBeNull();
    });
});
