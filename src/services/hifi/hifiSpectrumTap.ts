import type { HifiTrackSource } from './hifiTrackLoad';
import { resolveMobileLocalAudioUrl } from '../mobile/mobileLocalLibrary';
import { useHifiSettingsStore } from '../../stores/useHifiSettingsStore';

const resolveLocalTapUrl = (source: HifiTrackSource): string | null => (
    source.kind === 'local' && source.file.size <= 0
        ? resolveMobileLocalAudioUrl(source.localSong)
        : null
);

// src/services/hifi/hifiSpectrumTap.ts
// HiFi 路线下的真实频谱旁路（带手势自愈 + 未就绪/独占模式平滑律动兜底）。
// mpv 的声音直接从 ohaudio 出，Web 的 AnalyserNode 听不到它。
// 在共享输出模式下，Chromium 并行解码一条隐藏 <audio>，经 MediaElementSource -> AnalyserNode -> gain(0) -> destination
// 获取真实 FFT 频谱（fftSize 2048、smoothing 0.6）；不设 crossOrigin 以兼容无 CORS 头的 Navidrome。
// 若首次自动播放被拦截、暂时缓冲未完成、或处于独占输出模式，则自动冷却重试并暂以平滑多频段律动兜底，
// 一旦真实 FFT 出现非零值立即无感切回真实频谱。

const SYNC_TOLERANCE_SEC = 0.45;
const SYNC_INTERVAL_MS = 800;
const BLOCKED_COOLDOWN_MS = 3000;
const SPECTRUM_BIN_COUNT = 1024;
const HZ_PER_BIN = 21.5;

let audioEl: HTMLAudioElement | null = null;
let ctx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let gainNode: GainNode | null = null;
let currentIdentity: Blob | string | null = null;
let pendingMobileSource: HifiTrackSource | null = null;
let objectUrl: string | null = null;
let blockedUntil = 0;
let mobileTapErrorUntil = 0;
let lastSyncAt = 0;
let lastPaused = true;
let gestureHookInstalled = false;
let realSpectrumBuf: Uint8Array<ArrayBuffer> | null = null;
const fallbackSpectrumBuf = new Uint8Array(new ArrayBuffer(SPECTRUM_BIN_COUNT));

const isMobileHost = () => (
    typeof window !== 'undefined'
    && Boolean((window as unknown as { foliaMobile?: unknown }).foliaMobile)
);

const isExclusiveOutput = () => {
    try {
        return useHifiSettingsStore.getState().exclusive;
    } catch {
        return false;
    }
};

let clearingTap = false;
const installGestureUnlock = () => {
    if (gestureHookInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    gestureHookInstalled = true;
    const onGesture = () => {
        blockedUntil = 0;
        try {
            if (ctx && ctx.state === 'suspended') {
                void ctx.resume().catch(() => {});
            }
            if (!lastPaused && audioEl && audioEl.paused && audioEl.getAttribute('src')) {
                void audioEl.play().catch(() => {});
            }
        } catch { /* noop */ }
    };
    window.addEventListener('pointerdown', onGesture, { passive: true, capture: true });
    window.addEventListener('keydown', onGesture, { passive: true, capture: true });
};

const ensureGraph = (): boolean => {
    installGestureUnlock();
    if (ctx && analyser && audioEl) return true;
    if (isExclusiveOutput()) return false;
    try {
        const el = document.createElement('audio');
        el.dataset.ohosSpectrumTap = '1';
        el.preload = 'metadata';
        el.volume = 1;
        el.muted = false;
        el.style.display = 'none';
        el.addEventListener('error', () => {
            if (!isMobileHost() || clearingTap) return;
            mobileTapErrorUntil = performance.now() + 30000;
            try {
                el.pause();
                el.removeAttribute('src');
                el.load();
            } catch { /* noop */ }
            console.info('[HiFi][Spectrum] 手机端旁路音频加载失败，30 秒内使用平滑律动兜底');
        });
        document.body.appendChild(el);
        audioEl = el;
        const AudioContextClass = window.AudioContext
            || (window as Window & typeof globalThis & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioContextClass) return false;
        const audioContext = new AudioContextClass();
        ctx = audioContext;
        analyser = audioContext.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.6;
        const sourceNode = audioContext.createMediaElementSource(el);
        gainNode = audioContext.createGain();
        gainNode.gain.value = 0;
        sourceNode.connect(analyser);
        analyser.connect(gainNode);
        gainNode.connect(audioContext.destination);
        return true;
    } catch (error) {
        console.info('[HiFi][Spectrum] 旁路 AudioContext 创建失败，使用平滑律动兜底', error);
        return false;
    }
};

const applySpectrumSourceNow = (source: HifiTrackSource) => {
    const localTapUrl = resolveLocalTapUrl(source);
    const identity = localTapUrl ?? (source.kind === 'local' ? source.file : source.streamUrl);
    if (identity === currentIdentity && audioEl && audioEl.getAttribute('src')) return;
    if (!ensureGraph() || !audioEl) return;
    if (objectUrl) {
        try { URL.revokeObjectURL(objectUrl); } catch { /* noop */ }
        objectUrl = null;
    }
    currentIdentity = identity;
    blockedUntil = 0;
    lastSyncAt = 0;
    const targetEl = audioEl;
    const applyUrl = (url: string, withCors: boolean) => {
        if (currentIdentity !== identity || !targetEl) return;
        try {
            targetEl.volume = 1;
            targetEl.muted = false;
            if (withCors) targetEl.crossOrigin = 'anonymous';
            else targetEl.removeAttribute('crossorigin');
            targetEl.src = url;
            targetEl.load();
        } catch (error) {
            currentIdentity = null;
            console.info('[HiFi][Spectrum] 旁路源装载失败', error);
        }
    };
    if (source.kind === 'local') {
        if (localTapUrl) {
            applyUrl(localTapUrl, false);
            return;
        }
        objectUrl = URL.createObjectURL(source.file);
        applyUrl(objectUrl, false);
        return;
    }
    const mobileBridge = typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: { registerHifiProxy?: (url: string, headers?: Record<string, string>) => Promise<{ proxyUrl?: string }> } }).foliaMobile
        : undefined;
    if (mobileBridge?.registerHifiProxy && /^https?:\/\//i.test(source.streamUrl)) {
        const headers = (source as { headers?: Record<string, string> }).headers;
        void mobileBridge.registerHifiProxy(source.streamUrl, headers).then((res) => {
            if (currentIdentity !== identity) return;
            if (res?.proxyUrl) {
                applyUrl(res.proxyUrl, true);
            } else {
                currentIdentity = null;
            }
        }).catch(() => {
            if (currentIdentity === identity) currentIdentity = null;
        });
        return;
    }
    applyUrl(source.streamUrl, false);
};

/** 起播/无缝换曲/冷启动接管时换上当前 HiFi 音轨的旁路源；手机端暂停恢复时延迟到首次播放才注册代理并加载，消灭冷启动 -2 ERR_FAILED。 */
export const setHifiSpectrumSource = (source: HifiTrackSource) => {
    const identity = resolveLocalTapUrl(source) ?? (source.kind === 'local' ? source.file : source.streamUrl);
    if (isMobileHost() && identity !== currentIdentity) {
        mobileTapErrorUntil = 0;
    }
    if (isMobileHost() && performance.now() < mobileTapErrorUntil) return;
    if (isMobileHost() && lastPaused) {
        pendingMobileSource = source;
        currentIdentity = null;
        if (objectUrl) {
            try { URL.revokeObjectURL(objectUrl); } catch { /* noop */ }
            objectUrl = null;
        }
        if (audioEl && audioEl.getAttribute('src')) {
            clearingTap = true;
            try {
                audioEl.pause();
                audioEl.removeAttribute('src');
                audioEl.load();
            } catch { /* noop */ } finally {
                clearingTap = false;
            }
        }
        return;
    }
    pendingMobileSource = null;
    applySpectrumSourceNow(source);
};

/** 离开 HiFi 路线/清空当前曲目时停掉旁路播放（AudioContext 保留复用）。 */
export const clearHifiSpectrumSource = () => {
    currentIdentity = null;
    pendingMobileSource = null;
    blockedUntil = 0;
    lastPaused = true;
    if (objectUrl) {
        try { URL.revokeObjectURL(objectUrl); } catch { /* noop */ }
        objectUrl = null;
    }
    if (!audioEl) return;
    clearingTap = true;
    try {
        audioEl.pause();
        audioEl.removeAttribute('src');
        audioEl.load();
    } catch { /* noop */ } finally {
        clearingTap = false;
    }
};

export const hasHifiSpectrumPcm = () => !isExclusiveOutput() && Boolean(analyser && audioEl);

export type HifiSpectrumFrame = {
    spectrum: Uint8Array<ArrayBuffer>;
    bass: number;
    lowMid: number;
    mid: number;
    vocal: number;
    treble: number;
};

const bandEnergy = (spectrum: Uint8Array, minHz: number, maxHz: number): number => {
    const start = Math.floor(minHz / HZ_PER_BIN);
    const end = Math.min(spectrum.length - 1, Math.floor(maxHz / HZ_PER_BIN));
    let sum = 0;
    let count = 0;
    for (let index = start; index <= end; index += 1) {
        sum += spectrum[index];
        count += 1;
    }
    return count > 0 ? sum / count : 0;
};

const buildSmoothFallbackSpectrum = (positionSec: number): Uint8Array<ArrayBuffer> => {
    const t = Number.isFinite(positionSec) && positionSec >= 0 ? positionSec : performance.now() / 1000;
    const spectrum = fallbackSpectrumBuf;
    // 自然音乐感频谱包络：低频主鼓点 + 中频人声峰 + 高频空气感闪烁
    const beat = 0.55 + 0.45 * Math.pow(Math.max(0, Math.sin(t * Math.PI * 1.9)), 2);
    const pulse2 = 0.65 + 0.35 * Math.sin(t * 2.7 + 0.8);
    const shimmer = 0.6 + 0.4 * Math.sin(t * 5.3 + 1.4);
    for (let i = 0; i < SPECTRUM_BIN_COUNT; i += 1) {
        const hz = i * HZ_PER_BIN;
        if (hz > 14000) {
            spectrum[i] = 0;
            continue;
        }
        const bassEnv = Math.exp(-Math.pow((hz - 90) / 140, 2)) * 185 * beat;
        const lowMidEnv = Math.exp(-Math.pow((hz - 320) / 280, 2)) * 145 * pulse2;
        const vocalEnv = Math.exp(-Math.pow((hz - 1400) / 1100, 2)) * 110 * (0.6 + 0.4 * Math.sin(t * 3.4 + i * 0.04));
        const highEnv = Math.exp(-Math.pow((hz - 5200) / 3000, 2)) * 68 * shimmer;
        const ripple = 0.82 + 0.18 * Math.sin(t * 4.2 + i * 0.37) * Math.cos(t * 1.9 - i * 0.13);
        const val = (bassEnv + lowMidEnv + vocalEnv + highEnv) * ripple;
        spectrum[i] = val > 255 ? 255 : (val < 0 ? 0 : val | 0);
    }
    return spectrum;
};

/**
 * 取一帧频谱（与 AnalyserNode.getByteFrequencyData 同尺度），并把旁路 <audio> 的播放/暂停/位置对齐到 mpv 时钟。
 * 真实 FFT 有非零采样时立即使用真实频谱；在缓冲/独占/临时未就绪且正在播放时平滑兜底，避免频谱死直线。
 */
export const frameHifiSpectrum = (positionSec: number, paused: boolean): HifiSpectrumFrame | null => {
    lastPaused = paused;
    if (paused) {
        if (audioEl && !audioEl.paused) {
            try { audioEl.pause(); } catch { /* noop */ }
        }
        return null;
    }

    if (isMobileHost() && pendingMobileSource && performance.now() >= mobileTapErrorUntil) {
        const src = pendingMobileSource;
        pendingMobileSource = null;
        applySpectrumSourceNow(src);
    }

    const el = audioEl;
    const an = analyser;
    const now = performance.now();

    if (isExclusiveOutput() && el && !el.paused) {
        try { el.pause(); } catch { /* noop */ }
    }

    if (el && an && !isExclusiveOutput()) {
        try {
            el.volume = 1;
            el.muted = false;
            if (now - lastSyncAt > SYNC_INTERVAL_MS) {
                lastSyncAt = now;
                if (now >= blockedUntil) {
                    if (ctx && ctx.state === 'suspended') {
                        void ctx.resume().catch(() => {});
                    }
                    if (el.paused && el.getAttribute('src') && el.readyState >= 1) {
                        el.play().catch((error: unknown) => {
                            if (String(error).includes('NotAllowed')) {
                                blockedUntil = performance.now() + BLOCKED_COOLDOWN_MS;
                            }
                        });
                    }
                }
                if (el.readyState >= 1) {
                    const drift = positionSec - el.currentTime;
                    if (Math.abs(drift) > SYNC_TOLERANCE_SEC) {
                        try { el.currentTime = Math.max(0, positionSec); } catch { /* noop */ }
                    }
                }
            }
        } catch { /* noop */ }

        if (!realSpectrumBuf || realSpectrumBuf.length !== an.frequencyBinCount) {
            realSpectrumBuf = new Uint8Array(new ArrayBuffer(an.frequencyBinCount));
        }
        const real = realSpectrumBuf;
        an.getByteFrequencyData(real);
        let maxBin = 0;
        for (let i = 0; i < real.length; i += 1) {
            if (real[i] > maxBin) maxBin = real[i];
        }
        if (maxBin > 0) {
            return {
                spectrum: real,
                bass: bandEnergy(real, 20, 150),
                lowMid: bandEnergy(real, 150, 400),
                mid: bandEnergy(real, 400, 1200),
                vocal: bandEnergy(real, 1000, 3500),
                treble: bandEnergy(real, 3500, 12000),
            };
        }
    }

    const fallback = buildSmoothFallbackSpectrum(positionSec);
    return {
        spectrum: fallback,
        bass: bandEnergy(fallback, 20, 150),
        lowMid: bandEnergy(fallback, 150, 400),
        mid: bandEnergy(fallback, 400, 1200),
        vocal: bandEnergy(fallback, 1000, 3500),
        treble: bandEnergy(fallback, 3500, 12000),
    };
};
