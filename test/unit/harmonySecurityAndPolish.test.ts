import { createRequire } from 'module';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it, vi } from 'vitest';
import { createRangeBackedExternalBlob, parseContentRangeTotal } from '@/services/localMusicService';
import { shouldConvertCoverToDataUrl } from '@/hooks/useMobileAvSessionSync';

const require = createRequire(import.meta.url);
const lanSync = require('../../harmonyos/electron-layer/ohos-lan-sync.cjs') as {
    getInfo: () => { ok: boolean; running: boolean; port: number; pin: string };
    setPin: (pin: string) => { ok: boolean; pin?: string; error?: string };
    regeneratePin: () => { ok: boolean; pin: string };
    isAllowedOrigin: (origin: string | undefined) => boolean;
    verifyPin: (provided: string, expected: string) => boolean;
};
const srMod = require('../../harmonyos/electron-layer/ohos-xengine-sr.cjs') as {
    getToken: () => string;
    hasValidSrToken: (req: { headers?: Record<string, string> }, u: URL) => boolean;
    isAllowedSrOrigin: (origin: string | undefined) => boolean;
    isBlockedSsrfUrl: (rawUrl: string) => boolean;
};

describe('HarmonyOS security hardening helpers', () => {
    it('generates a random 6-digit LAN sync PIN instead of hardcoded folia and validates PIN safely', () => {
        const info = lanSync.getInfo();
        expect(info.running).toBe(false);
        expect(info.pin).toMatch(/^\d{6}$/);
        expect(info.pin).not.toBe('folia');
        expect(lanSync.verifyPin(info.pin, info.pin)).toBe(true);
        expect(lanSync.verifyPin('wrong', info.pin)).toBe(false);
        expect(lanSync.setPin('ab').ok).toBe(false);
        const regen = lanSync.regeneratePin();
        expect(regen.pin).toMatch(/^\d{6}$/);
    });

    it('restricts CORS origins on LAN sync and XEngine SR to trusted local origins', () => {
        for (const fn of [lanSync.isAllowedOrigin, srMod.isAllowedSrOrigin]) {
            expect(fn(undefined)).toBe(true);
            expect(fn('null')).toBe(true);
            expect(fn('https://folia.local')).toBe(true);
            expect(fn('http://127.0.0.1:19761')).toBe(true);
            expect(fn('https://evil.example')).toBe(false);
            expect(fn('http://192.168.1.99:8080')).toBe(false);
        }
        expect(srMod.getToken()).toMatch(/^[a-f0-9]{32}$/);
    });

    it('blocks SSRF targets in XEngine SR image endpoints', () => {
        expect(srMod.isBlockedSsrfUrl('http://127.0.0.1:18923/folia-sync/ping')).toBe(true);
        expect(srMod.isBlockedSsrfUrl('http://localhost/admin')).toBe(true);
        expect(srMod.isBlockedSsrfUrl('http://192.168.1.1/status')).toBe(true);
        expect(srMod.isBlockedSsrfUrl('http://10.0.0.1/secret')).toBe(true);
        expect(srMod.isBlockedSsrfUrl('http://169.254.169.254/latest/meta-data')).toBe(true);
        expect(srMod.isBlockedSsrfUrl('http://[::1]/')).toBe(true);
        expect(srMod.isBlockedSsrfUrl('http://[::ffff:127.0.0.1]/')).toBe(true);
        expect(srMod.isBlockedSsrfUrl('file:///etc/passwd')).toBe(true);
        expect(srMod.isBlockedSsrfUrl('https://p1.music.126.net/cover.jpg')).toBe(false);
    });

    it('validates XEngine SR token from header or query and guards high-cost routes', () => {
        const token = srMod.getToken();
        expect(srMod.hasValidSrToken({ headers: { 'x-folia-sr-token': token } }, new URL('http://127.0.0.1/mnn-status'))).toBe(true);
        expect(srMod.hasValidSrToken({ headers: {} }, new URL(`http://127.0.0.1/fg-live?token=${token}`))).toBe(true);
        expect(srMod.hasValidSrToken({ headers: { 'x-folia-sr-token': 'bad' } }, new URL('http://127.0.0.1/fg-live'))).toBe(false);
        expect(srMod.hasValidSrToken({ headers: {} }, new URL('http://127.0.0.1/mnn-status'))).toBe(false);

        const srcText = readFileSync(resolve(process.cwd(), 'harmonyos/electron-layer/ohos-xengine-sr.cjs'), 'utf8');
        for (const route of ['/mnn-status', '/mnn-htdemucs', '/mnn-beatthis', '/hand-glass', '/fg-live', '/hwcaps']) {
            const idx = srcText.indexOf(`u.pathname === '${route}'`);
            expect(idx, `missing route ${route}`).toBeGreaterThan(-1);
            expect(srcText.slice(idx, idx + 220), `route ${route} missing token guard`).toContain('hasValidSrToken(req, u)');
        }
    });
});

describe('range-backed external audio lazy blob', () => {
    it('parses total size from Content-Range headers', () => {
        expect(parseContentRangeTotal('bytes 0-0/104857600')).toBe(104857600);
        expect(parseContentRangeTotal('bytes */42')).toBe(42);
        expect(parseContentRangeTotal('invalid')).toBeNull();
        expect(parseContentRangeTotal(null)).toBeNull();
    });

    it('fetches only requested byte slices via HTTP Range headers', async () => {
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ({
            ok: true,
            status: 206,
            arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
            headers: new Headers({ 'Content-Range': 'bytes 10-13/1000' }),
            _range: (init?.headers as Record<string, string>)?.Range,
        }));
        vi.stubGlobal('fetch', fetchMock);
        try {
            const blob = createRangeBackedExternalBlob('http://127.0.0.1:12345/ext/1', 1000, 'audio/flac');
            expect(blob.size).toBe(1000);
            expect(blob.type).toBe('audio/flac');
            const sub = blob.slice(10, 14);
            expect(sub.size).toBe(4);
            const ab = await sub.arrayBuffer();
            expect(new Uint8Array(ab)).toEqual(new Uint8Array([1, 2, 3, 4]));
            expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:12345/ext/1', {
                headers: { Range: 'bytes=10-13' },
            });
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('mobile local cover URL detection', () => {
    it('flags WebView-private cover URLs for data-URL conversion and leaves public/data URLs alone', () => {
        expect(shouldConvertCoverToDataUrl('blob:https://folia.local/abc-123')).toBe(true);
        expect(shouldConvertCoverToDataUrl('/__folia_cover/deadbeef')).toBe(true);
        expect(shouldConvertCoverToDataUrl('https://folia.local/mobile-media/1')).toBe(true);
        expect(shouldConvertCoverToDataUrl('data:image/jpeg;base64,AAA')).toBe(false);
        expect(shouldConvertCoverToDataUrl('https://y.gtimg.cn/cover.jpg')).toBe(false);
    });
});

describe('HarmonyOS USB direct live handoff guards', () => {
    it('wires onDirectModeChanged(true) to handoffOhaudioToDirect and releases AC before ohaudio loadfile', () => {
        const mpvSrc = readFileSync(resolve(process.cwd(), 'harmonyos/electron-layer/ohos-hifi-mpv.cjs'), 'utf8');
        expect(mpvSrc).toContain('handoffOhaudioToDirectFn');
        const directCbIdx = mpvSrc.indexOf('const onDirectModeChanged = (enabled) => {');
        expect(directCbIdx).toBeGreaterThan(-1);
        const directCbSlice = mpvSrc.slice(directCbIdx, directCbIdx + 420);
        expect(directCbSlice).toContain("handoffOhaudioToDirectFn('direct mode enabled')");
        expect(mpvSrc).toContain('releasing USB AC before ohaudio/mpv loadfile');
        expect(mpvSrc).toContain('usbDac.claimAudioControl(false)');
    });

    it('honors forWebActive in ohos-usb-dac setDirectEnabled and forwards it from ohos-system-features', () => {
        const dacSrc = readFileSync(resolve(process.cwd(), 'harmonyos/electron-layer/ohos-usb-dac.cjs'), 'utf8');
        expect(dacSrc).toContain('async function setDirectEnabled(enabled, deviceName, opts)');
        expect(dacSrc).toContain('const forWebActive = Boolean(opts && opts.forWebActive);');
        expect(dacSrc).toContain('claimAudioControl(false, { forWeb: true })');
        expect(dacSrc).toContain('global.__ohosHifiOnDirectModeChanged(true)');

        const sysSrc = readFileSync(resolve(process.cwd(), 'harmonyos/electron-layer/ohos-system-features.cjs'), 'utf8');
        expect(sysSrc).toContain('forWebActive: Boolean(p.forWebActive)');
    });

    it('hardens UAC2 PCM altSelection, CT7601 init delays, ISO buffering, reconnect, and proxy chunk chaining', () => {
        for (const relPath of [
            'harmonyos/electron-layer/native/ohos_usb_dac_napi.cpp',
            'harmonyos/mobile-arkui/entry/src/main/cpp/ohos_usb_dac_mobile.cpp',
        ]) {
            const cppSrc = readFileSync(resolve(process.cwd(), relPath), 'utf8');
            expect(cppSrc, `${relPath} missing DSD RAW rejection`).toContain('(a.bmFormats & 0x80000000u) == 0');
            expect(cppSrc, `${relPath} should not blanket-skip CT7601 Alt>=3 PCM`).not.toContain('vendorId == 0x2fc6 && a.altSetting >= 3');
            expect(cppSrc, `${relPath} missing Alt 0 reset`).toContain('si0.altsetting = 0;');
            expect(cppSrc, `${relPath} missing CT7601 control delay`).toContain('isComtrue ? 20000 : 10000');
            expect(cppSrc, `${relPath} missing 4KB page cap`).toContain('nominalPktBytes > 3584');
            expect(cppSrc, `${relPath} missing 128 TRB segment cap`).toContain('128 / kPktsPerUrb');
            expect(cppSrc, `${relPath} missing USBDEVFS_FORBID_SUSPEND`).toContain('USBDEVFS_FORBID_SUSPEND');
            expect(cppSrc, `${relPath} missing lastUrbTotalActual`).toContain('lastUrbTotalActual');
            expect(cppSrc, `${relPath} missing isoPeakAbs`).toContain('isoPeakAbs');
            expect(cppSrc, `${relPath} missing reconnect_at_eof`).toContain('reconnect_at_eof');
            expect(cppSrc, `${relPath} missing reconnect_on_network_error`).toContain('reconnect_on_network_error');
            expect(cppSrc, `${relPath} missing ringAvailBytes`).toContain('ringAvailBytes');
            expect(cppSrc, `${relPath} missing decReadErrCount`).toContain('decReadErrCount');
            expect(cppSrc, `${relPath} missing isoPktErrCount`).toContain('isoPktErrCount');
            expect(cppSrc, `${relPath} missing altSummary`).toContain('altSummary');
            expect(cppSrc, `${relPath} missing pcmPeakAbs`).toContain('pcmPeakAbs');
            expect(cppSrc, `${relPath} missing fuReadback`).toContain('fuReadback');
            expect(cppSrc, `${relPath} missing isoSampleHex`).toContain('isoSampleHex');
            expect(cppSrc, `${relPath} missing pendingSeq wakeup`).toContain('g_sysVol.pendingSeq++;');
            expect(cppSrc, `${relPath} missing 0x0101 unmute`).toContain('0x0101');
            expect(cppSrc, `${relPath} missing 0x0102 unmute`).toContain('0x0102');
        }
        const proxySrc = readFileSync(resolve(process.cwd(), 'harmonyos/mobile-arkui/entry/src/main/ets/bridge/MobileHifiHttpProxy.ets'), 'utf8');
        expect(proxySrc).toContain('CHUNK_SIZE');
        expect(proxySrc).toContain('chainedActive');
        expect(proxySrc).toContain('parseContentRange');
    });
});
