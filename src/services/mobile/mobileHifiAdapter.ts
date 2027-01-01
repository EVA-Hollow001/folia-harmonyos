// src/services/mobile/mobileHifiAdapter.ts
// 鸿蒙手机版原生 libmpv.so HiFi 引擎客户端适配器，严格对齐 Folia 桌面端 HifiApi 契约

import type { HifiApi } from '../hifi/hifiEngineRules';
import type {
    HifiClockUpdate,
    HifiDevice,
    HifiEngineConfig,
    HifiEngineState,
    HifiErrorEvent,
    HifiLoadRequest,
    HifiLoadResult,
    HifiRuntimeStatus,
} from '../../types/hifi';
import { isHarmonyMobile } from './harmonyMobileHost';

interface MobileHifiBridge {
    getNativeCapabilities?: () => Promise<{ mpvLoaded: boolean; mnnLoaded: boolean; mnnIsa: string; mpvError: string; mnnError: string }>;
    hifiConfigure?: (cfg: HifiEngineConfig) => Promise<void>;
    hifiLoad?: (req: {
        trackKey: string;
        songKey: string;
        sourceKind: 'local' | 'navidrome';
        localSourceKey?: string | null;
        localAudioId?: string;
        url: string;
        startSec: number;
        paused: boolean;
        loopFile: boolean;
    }) => Promise<HifiEngineState | null>;
    hifiPlay?: () => Promise<void>;
    hifiPause?: () => Promise<void>;
    hifiSeek?: (positionSec: number) => Promise<void>;
    hifiStop?: () => Promise<void>;
    hifiPreloadNext?: (req: {
        trackKey: string;
        songKey: string;
        sourceKind: 'local' | 'navidrome';
        localSourceKey?: string | null;
        localAudioId?: string;
        url: string;
        startSec: number;
        paused: boolean;
        loopFile: boolean;
    }) => Promise<boolean>;
    hifiClearNext?: () => Promise<void>;
    hifiSetLoopFile?: (loop: boolean) => Promise<void>;
    hifiSnapshot?: () => Promise<HifiEngineState | null>;
    hifiListDevices?: () => Promise<HifiDevice[]>;
    registerHifiProxy?: (url: string, headers?: Record<string, string>) => Promise<{ proxyUrl?: string }>;
    on?: (name: string, fn: (data: unknown) => void) => () => void;
}

export async function resolveMobileNavidromeStreamUrl(url: string): Promise<string> {
    if (!url || !/^https?:\/\//i.test(url) || !isHarmonyMobile()) return url;
    const bridge = getBridge();
    if (!bridge?.registerHifiProxy) return url;
    try {
        const res = await bridge.registerHifiProxy(url);
        if (res?.proxyUrl) return res.proxyUrl;
    } catch {
        // fall through to original url
    }
    return url;
}

const getBridge = (): MobileHifiBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileHifiBridge }).foliaMobile
        : undefined
);

const mobileRuntimeStatus = async (): Promise<HifiRuntimeStatus> => {
    const caps = await getBridge()?.getNativeCapabilities?.();
    const available = Boolean(caps?.mpvLoaded);
    return {
        available,
        path: available ? 'folia://mobile-embedded-mpv' : null,
        version: available ? '0.41.0' : null,
        source: available ? 'system' : null,
        errorCode: available ? null : 'MPV_NOT_FOUND',
        manualPathRejected: false,
        platform: 'openharmony',
        arch: 'arm64',
        download: { supported: false, version: null, installedVersion: null, updateAvailable: false, installing: false },
        dopCapable: false,
    };
};

let cachedApi: HifiApi | null = null;

function extractMobileLocalAudioId(req: HifiLoadRequest): string | null {
    if (req.source.kind !== 'local') return null;
    if (req.songKey.startsWith('local:mobile-local:')) {
        return req.songKey.slice('local:mobile-local:'.length);
    }
    if (req.songKey.startsWith('mobile-local:')) {
        return req.songKey.slice('mobile-local:'.length);
    }
    const sk = req.source.sourceKey || '';
    if (sk.startsWith('local:mobile-local:')) {
        return sk.slice('local:mobile-local:'.length);
    }
    if (sk.startsWith('mobile-local:')) {
        return sk.slice('mobile-local:'.length);
    }
    return null;
}

export function getMobileHifiApi(): HifiApi | undefined {
    if (!isHarmonyMobile()) return undefined;
    const bridge = getBridge();
    if (!bridge?.hifiLoad) return undefined;
    if (cachedApi) return cachedApi;

    const api: HifiApi = {
        getRuntimeStatus: mobileRuntimeStatus,
        detectRuntime: mobileRuntimeStatus,
        installRuntime: async () => ({
            ok: false,
            errorCode: 'UNSUPPORTED_PLATFORM',
            status: await mobileRuntimeStatus(),
        }),
        cancelInstall: async () => undefined,
        pickRuntimePath: async () => null,
        configure: async (cfg: HifiEngineConfig) => {
            await bridge.hifiConfigure?.({
                mpvPath: null,
                audioDevice: cfg.audioDevice || 'auto',
                exclusive: cfg.exclusive,
                dsdMode: cfg.dsdMode,
                softwareVolume: cfg.softwareVolume,
                // cfg.volume 已经是 0–100，严禁再乘 100
                volume: Number.isFinite(cfg.volume) ? Math.max(0, Math.min(100, cfg.volume)) : 100,
                muted: cfg.muted,
                replayGainMode: cfg.replayGainMode ?? 'off',
                replayGainDb: cfg.replayGainDb ?? 0,
            });
        },
        listDevices: async () => {
            if (typeof bridge.hifiListDevices === 'function') {
                try {
                    const list = await bridge.hifiListDevices();
                    if (Array.isArray(list) && list.length > 0) return list;
                } catch {
                    // fallback below
                }
            }
            return [
                { name: 'auto', description: '跟随系统默认输出', driver: 'auto', direct: false },
                { name: 'ohaudio', description: 'HarmonyOS 原生音频输出 (OH_Audio)', driver: 'ohaudio', direct: false },
            ];
        },
        load: async (req: HifiLoadRequest): Promise<HifiLoadResult> => {
            if (req.source.kind === 'navidrome') {
                const st = await bridge.hifiLoad?.({
                    trackKey: req.trackKey,
                    songKey: req.songKey,
                    sourceKind: 'navidrome',
                    url: req.source.url,
                    startSec: req.startSec ?? 0,
                    paused: req.paused === true,
                    loopFile: req.loopFile === true,
                });
                return st ? { ok: true, state: st } : { ok: false, errorCode: 'LOAD_FAILED' };
            }
            const localAudioId = extractMobileLocalAudioId(req);
            if (!localAudioId) {
                return { ok: false, errorCode: 'SOURCE_UNREACHABLE', detail: 'non-mobile local source' };
            }
            const st = await bridge.hifiLoad?.({
                trackKey: req.trackKey,
                songKey: req.songKey,
                sourceKind: 'local',
                localSourceKey: req.source.sourceKey,
                localAudioId,
                url: '',
                startSec: req.startSec ?? 0,
                paused: req.paused === true,
                loopFile: req.loopFile === true,
            });
            return st ? { ok: true, state: st } : { ok: false, errorCode: 'LOAD_FAILED' };
        },
        play: async () => { await bridge.hifiPlay?.(); },
        pause: async () => { await bridge.hifiPause?.(); },
        seek: async (posSec: number) => { await bridge.hifiSeek?.(posSec); },
        stop: async () => { await bridge.hifiStop?.(); },
        setLoopFile: async (loop: boolean) => { await bridge.hifiSetLoopFile?.(loop); },
        preloadNext: async (req: HifiLoadRequest): Promise<boolean> => {
            if (typeof bridge.hifiPreloadNext !== 'function') return false;
            try {
                if (req.source.kind === 'navidrome') {
                    return Boolean(await bridge.hifiPreloadNext({
                        trackKey: req.trackKey,
                        songKey: req.songKey,
                        sourceKind: 'navidrome',
                        url: req.source.url,
                        startSec: 0,
                        paused: false,
                        loopFile: false,
                    }));
                }
                const localAudioId = extractMobileLocalAudioId(req);
                if (!localAudioId) return false;
                return Boolean(await bridge.hifiPreloadNext({
                    trackKey: req.trackKey,
                    songKey: req.songKey,
                    sourceKind: 'local',
                    localSourceKey: req.source.sourceKey,
                    localAudioId,
                    url: '',
                    startSec: 0,
                    paused: false,
                    loopFile: false,
                }));
            } catch {
                return false;
            }
        },
        clearNext: async () => {
            if (typeof bridge.hifiClearNext === 'function') {
                await bridge.hifiClearNext();
            }
        },
        getSnapshot: async () => (await bridge.hifiSnapshot?.()) ?? ({
            status: 'idle',
            processRunning: false,
            trackKey: null,
            songKey: null,
            sourceKind: null,
            localSourceKey: null,
            durationSec: null,
            positionSec: 0,
            paused: true,
            loopFile: false,
            audioParams: null,
            audioOutParams: null,
            currentAo: 'ohaudio',
            audioDevice: 'auto',
            exclusive: false,
            spdif: null,
            volume: 100,
            replayGainMode: 'off',
            replayGainDb: 0,
            replayGainBackend: 'off',
            track: null,
            next: null,
            errorCode: null,
            circuitOpen: false,
            seq: 0,
        }),
        respondRead: async () => undefined,
        probeOutput: async () => null,
        onState: (cb: (state: HifiEngineState) => void) => bridge.on?.('hifi:state', d => cb(d as HifiEngineState)) ?? (() => undefined),
        onClock: (cb: (update: HifiClockUpdate) => void) => bridge.on?.('hifi:clock', d => cb(d as HifiClockUpdate)) ?? (() => undefined),
        onError: (cb: (event: HifiErrorEvent) => void) => bridge.on?.('hifi:error', d => cb(d as HifiErrorEvent)) ?? (() => undefined),
        onInstallProgress: () => () => undefined,
        onReadRequest: () => () => undefined,
    };

    cachedApi = api;
    return api;
}
