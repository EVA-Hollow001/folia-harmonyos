import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import {
    __resetElectronExternalAudioUrlCacheForTests,
    buildFallbackImportedMetadata,
    parseExternalAudioPayload,
    resolveElectronExternalAudioUrl,
} from '../../src/services/externalAudioService';

const require = createRequire(import.meta.url);
const extAudio = require('../../harmonyos/electron-layer/ohos-external-audio.cjs');

function httpRequest(url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { headers }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            res.on('end', () => resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks),
            }));
        });
        req.on('error', reject);
    });
}

describe('ohos-external-audio helpers', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        __resetElectronExternalAudioUrlCacheForTests();
        for (const dir of tempDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('unwraps file://, folia://, and raw audio paths while rejecting flags and http URLs', () => {
        expect(extAudio.unwrapIncomingTarget('file://docs/storage/Users/currentUser/Music/song.flac')).toEqual({
            kind: 'audio',
            target: 'file://docs/storage/Users/currentUser/Music/song.flac',
        });
        expect(extAudio.unwrapIncomingTarget('folia://open')).toEqual({ kind: 'focus-only' });
        expect(extAudio.unwrapIncomingTarget('folia://')).toEqual({ kind: 'focus-only' });
        expect(extAudio.unwrapIncomingTarget(
            'folia://play?uri=' + encodeURIComponent('file://docs/storage/Users/currentUser/Music/a.mp3'),
        )).toEqual({
            kind: 'audio',
            target: 'file://docs/storage/Users/currentUser/Music/a.mp3',
        });
        expect(extAudio.unwrapIncomingTarget('/storage/Users/currentUser/Music/a.wav')).toEqual({
            kind: 'audio',
            target: '/storage/Users/currentUser/Music/a.wav',
        });
        expect(extAudio.unwrapIncomingTarget('--remote-debugging-port=9222')).toBeNull();
        expect(extAudio.unwrapIncomingTarget('https://example.com/song.mp3')).toBeNull();
        expect(extAudio.unwrapIncomingTarget('/tmp/index.html')).toBeNull();
    });

    it('decodes percent-encoded Chinese filenames and file://docs/ paths', () => {
        const candidates = extAudio.resolveCandidatePaths(
            'file://docs/storage/Users/currentUser/Music/%E5%91%A8%E6%9D%B0%E4%BC%A6%20-%20%E6%99%B4%E5%A4%A9.flac',
        );
        expect(candidates[0]).toBe('/storage/Users/currentUser/Music/周杰伦 - 晴天.flac');
        expect(candidates).toContain('/storage/Users/currentUser/Music/%E5%91%A8%E6%9D%B0%E4%BC%A6%20-%20%E6%99%B4%E5%A4%A9.flac');

        const shareCandidates = extAudio.resolveCandidatePaths('file://com.lonx.lyrico.oh/data/test.mp3');
        expect(shareCandidates).toContain('/data/storage/el2/share/r/com.lonx.lyrico.oh/data/test.mp3');
        expect(shareCandidates).toContain('/data/storage/el2/share/rw/com.lonx.lyrico.oh/data/test.mp3');

        const docsCandidates = extAudio.resolveCandidatePaths('file://docs/storage/Users/currentUser/Music/a.flac');
        expect(docsCandidates).toContain('/data/storage/el2/share/r/docs/storage/Users/currentUser/Music/a.flac');
        expect(docsCandidates).toContain('/data/storage/el2/share/rw/docs/storage/Users/currentUser/Music/a.flac');

        expect(extAudio.unwrapIncomingTarget('/storage/Users/currentUser/Music/Nocturne in C# Minor.flac')).toEqual({
            kind: 'audio',
            target: '/storage/Users/currentUser/Music/Nocturne in C# Minor.flac',
        });
        expect(extAudio.makeExternalId('/a/b.flac')).toBe(extAudio.makeExternalId('/a/b.flac'));
        expect(extAudio.makeExternalId('/a/b.flac')).not.toBe(extAudio.makeExternalId('/a/c.flac'));
    });

    it('resolves a readable local audio file and rejects non-audio extensions', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folia-ext-audio-'));
        tempDirs.push(dir);
        const flacPath = path.join(dir, 'sample.flac');
        fs.writeFileSync(flacPath, Buffer.from('fLaC0123456789'));
        const htmlPath = path.join(dir, 'note.html');
        fs.writeFileSync(htmlPath, '<html></html>');

        const resolved = extAudio.resolveReadableAudioFile(flacPath);
        expect(resolved).not.toBeNull();
        expect(resolved?.name).toBe('sample.flac');
        expect(resolved?.mimeType).toBe('audio/flac');
        expect(resolved?.size).toBe(14);
        expect(extAudio.resolveReadableAudioFile(`file://${htmlPath}`)).toBeNull();
    });

    it('serves loopback audio with token auth, full 200, byte-range 206, and invalid-range 416', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folia-ext-srv-'));
        tempDirs.push(dir);
        const audioPath = path.join(dir, 'bytes.mp3');
        const payload = Buffer.from('ABCDEFGHIJ');
        fs.writeFileSync(audioPath, payload);

        const entries = new Map([
            ['ext_1', { id: 'ext_1', fsPath: audioPath, mimeType: 'audio/mpeg' }],
        ]);
        const server = extAudio.createExternalAudioServer(entries, 'secret123');
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const addr = server.address() as { port: number };
        const base = `http://127.0.0.1:${addr.port}/ext-audio/ext_1`;

        try {
            const badToken = await httpRequest(`${base}?token=wrong`);
            expect(badToken.status).toBe(403);

            const full = await httpRequest(`${base}?token=secret123`);
            expect(full.status).toBe(200);
            expect(full.headers['accept-ranges']).toBe('bytes');
            expect(full.body.toString()).toBe('ABCDEFGHIJ');

            const partial = await httpRequest(`${base}?token=secret123`, { Range: 'bytes=2-5' });
            expect(partial.status).toBe(206);
            expect(partial.headers['content-range']).toBe('bytes 2-5/10');
            expect(partial.body.toString()).toBe('CDEF');

            const suffix = await httpRequest(`${base}?token=secret123`, { Range: 'bytes=-3' });
            expect(suffix.status).toBe(206);
            expect(suffix.body.toString()).toBe('HIJ');

            const invalid = await httpRequest(`${base}?token=secret123`, { Range: 'bytes=99-120' });
            expect(invalid.status).toBe(416);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});

describe('externalAudioService helpers', () => {
    it('validates payloads and resolves electron-ext URLs', () => {
        expect(parseExternalAudioPayload(null)).toBeNull();
        expect(parseExternalAudioPayload({ seq: '1', item: { id: 'x' } })).toBeNull();

        const valid = parseExternalAudioPayload({
            seq: '123_1',
            item: {
                id: 'ext_1',
                name: 'test.flac',
                uri: 'file://docs/storage/test.flac',
                url: 'http://127.0.0.1:45678/ext-audio/ext_1?token=abc',
                size: 1024,
                mimeType: 'audio/flac',
                mtimeMs: 1700000000000,
            },
        });
        expect(valid?.seq).toBe('123_1');
        expect(valid?.item.id).toBe('ext_1');

        // No blind fallback to dead persisted loopback URLs when session map is empty
        expect(resolveElectronExternalAudioUrl({
            id: 'electron-ext:ext_1',
            filePath: 'http://127.0.0.1:45678/ext-audio/ext_1?token=abc',
        })).toBeNull();
        expect(resolveElectronExternalAudioUrl({
            id: 'local_123',
            filePath: 'http://127.0.0.1:45678/ext-audio/ext_1?token=abc',
        })).toBeNull();

        const fallbackMeta = buildFallbackImportedMetadata('Artist - Song.flac', 'Song', 'Artist', '外部打开的音频');
        expect(fallbackMeta.artistNames).toEqual(['Artist']);
    });
});
