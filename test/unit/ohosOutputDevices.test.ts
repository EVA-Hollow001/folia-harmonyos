import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const ohosMpv = require('../../harmonyos/electron-layer/ohos-hifi-mpv.cjs');

describe('HarmonyOS output device filtering', () => {
    it('keeps only real music playback device types and rejects call/earpiece/non-music types', () => {
        const musicTypes = [
            { type: 2, typeName: '本机扬声器' },
            { type: 3, typeName: '有线耳机' },
            { type: 4, typeName: '有线耳机' },
            { type: 8, typeName: '蓝牙耳机' },
            { type: 22, typeName: 'USB 声卡' },
            { type: 23, typeName: '数字输出' },
            { type: 25, typeName: 'USB 声卡' },
            { type: 27, typeName: '数字输出' },
            { type: 28, typeName: '数字输出' },
            { type: 31, typeName: '星闪耳机' },
        ];
        for (const d of musicTypes) {
            expect(ohosMpv.isMusicPlaybackDevice(d)).toBe(true);
        }

        const rejectedTypes = [
            { type: 0, typeName: '音频输出' },
            { type: 1, typeName: '听筒' },
            { type: 7, typeName: '蓝牙通话' },
            { type: 15, typeName: '麦克风' },
            { type: 24, typeName: '远端投播' },
            { type: 26, typeName: '音频配件' },
            { type: 30, typeName: '助听设备' },
            { type: 8, typeName: '蓝牙通话' },
            { type: 2, typeName: '听筒' },
            { type: 99, typeName: '未知设备' },
            null,
        ];
        for (const d of rejectedTypes) {
            expect(ohosMpv.isMusicPlaybackDevice(d)).toBe(false);
        }
    });

    it('normalizes stale non-music keys back to auto while preserving valid devices', () => {
        expect(ohosMpv.normalizeAndResolveOhosDevice('ohaudio/type:1/default')).toBe('auto');
        expect(ohosMpv.normalizeAndResolveOhosDevice('ohaudio/type:7/AA-BB-CC')).toBe('auto');
        expect(ohosMpv.normalizeAndResolveOhosDevice('ohaudio/type:15/default')).toBe('auto');
        expect(ohosMpv.normalizeAndResolveOhosDevice('ohaudio/type:24/default')).toBe('auto');
        expect(ohosMpv.normalizeAndResolveOhosDevice('ohaudio/type:26/default')).toBe('auto');
        expect(ohosMpv.normalizeAndResolveOhosDevice('ohaudio/type:30/default')).toBe('auto');

        expect(ohosMpv.normalizeAndResolveOhosDevice('ohaudio/type:2/default')).toBe('ohaudio/type:2/default');
        expect(ohosMpv.normalizeAndResolveOhosDevice('ohaudio/type:8/WH-1000XM5')).toBe('ohaudio/type:8/WH-1000XM5');
        expect(ohosMpv.normalizeAndResolveOhosDevice('ohaudio/type:31/FreeBuds-Pro-4')).toBe('ohaudio/type:31/FreeBuds-Pro-4');
        expect(ohosMpv.normalizeAndResolveOhosDevice('ohaudio/type:22/L&P-W2')).toBe('ohaudio/type:22/L&P-W2');
    });

    it('formats labels cleanly without bluetooth SCO text', () => {
        expect(ohosMpv.formatOhosDeviceLabel({
            type: 31, name: 'FreeBuds Pro 4', displayName: '耳机', maxSampleRate: 96000, preferred: true,
        })).toBe('星闪耳机 · FreeBuds Pro 4 (96kHz) [当前默认]');
        expect(ohosMpv.formatOhosDeviceLabel({
            type: 8, name: 'XM5', displayName: '蓝牙', maxSampleRate: 48000, preferred: false,
        })).toBe('蓝牙耳机 · XM5 (48kHz)');
        expect(ohosMpv.formatOhosDeviceLabel({
            type: 22, isUsb: true, name: 'L&P W2', maxSampleRate: 384000, preferred: false,
        })).toBe('USB 声卡 · L&P W2 (384kHz)');
        expect(ohosMpv.formatOhosDeviceLabel({
            type: 2, name: 'Speaker', displayName: '扬声器', maxSampleRate: 48000, preferred: false,
        })).toBe('本机扬声器 (48kHz)');
        expect(ohosMpv.formatOhosDeviceLabel({
            type: 4, typeName: '有线耳机', name: '', displayName: '', maxSampleRate: 48000, preferred: false,
        })).toBe('有线耳机 (48kHz)');
        expect(ohosMpv.formatOhosDeviceLabel({
            type: 7, typeName: '音频输出', name: 'BT', displayName: 'BT', maxSampleRate: 16000, preferred: false,
        })).not.toContain('蓝牙通话');
    });

    it('restricts USB direct hijack to auto or USB device selections', () => {
        expect(ohosMpv.wantsUsbDirect('auto')).toBe(true);
        expect(ohosMpv.wantsUsbDirect('usb-uac2/L&P-W2')).toBe(true);
        expect(ohosMpv.wantsUsbDirect('ohaudio/type:22/dac')).toBe(true);
        expect(ohosMpv.wantsUsbDirect('ohaudio/type:25/dac')).toBe(true);
        expect(ohosMpv.wantsUsbDirect('ohaudio/type:2/default')).toBe(false);
        expect(ohosMpv.wantsUsbDirect('ohaudio/type:8/xm5')).toBe(false);
        expect(ohosMpv.wantsUsbDirect('ohaudio/type:31/freebuds')).toBe(false);
    });
});
