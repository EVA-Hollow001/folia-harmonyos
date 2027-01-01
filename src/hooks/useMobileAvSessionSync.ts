// src/hooks/useMobileAvSessionSync.ts
// 鸿蒙手机版实况窗（singleLyricText）与下拉媒体卡片（完整 LRC / 封面 / 收藏 / 循环 / 进度 / 快进快退 / 倍速）双向同步桥。

import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { PlayerState, type LyricData, type StageLoopMode } from '../types';
import { getSongAlbumLabel, getSongArtistLabel } from '../services/onlineMusic/songMetadata';
import {
    selectDisplayCoverUrl,
    selectDisplayDuration,
    selectDisplayLyrics,
    selectDisplayPlayerState,
    selectDisplaySong,
    usePlaybackStore,
} from '../stores/usePlaybackStore';
import { useAudioSettingsStore } from '../stores/useAudioSettingsStore';
import { useLyricSettingsStore } from '../stores/useLyricSettingsStore';
import { currentTime as motionCurrentTime } from '../stores/motionSignals';
import { getObservedMedia } from '../services/hifi/hifiMediaShim';
import { seekHifiRoute } from '../components/hifi/hifiRouteTransport';
import { seekExternalPlayback } from '../services/onlineMusic/externalPlayback';
import { isHarmonyMobile } from '../services/mobile/harmonyMobileHost';

interface MobileAvSessionBridge {
    syncAvSession?: (payload: {
        assetId?: string;
        title?: string;
        artist?: string;
        album?: string;
        coverUrl?: string;
        lyric?: string;
        singleLyricText?: string;
        durationMs?: number;
        positionMs?: number;
        playing?: boolean;
        favorite?: boolean;
        loopMode?: string;
        speed?: number;
        hasPrev?: boolean;
        hasNext?: boolean;
    }) => Promise<unknown>;
    on?: (name: string, fn: (data: unknown) => void) => () => void;
}

const getMobileBridge = (): MobileAvSessionBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileAvSessionBridge }).foliaMobile
        : undefined
);

const formatLrcTimestamp = (sec: number): string => {
    const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const totalCs = Math.round(safe * 100);
    const cs = totalCs % 100;
    const totalSec = Math.floor(totalCs / 100);
    const s = totalSec % 60;
    const m = Math.floor(totalSec / 60);
    return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}]`;
};

const serializeLyricDataToLrc = (lyrics: LyricData | null, offsetMs: number): string => {
    if (!lyrics || !Array.isArray(lyrics.lines) || lyrics.lines.length === 0) return '';
    const offsetSec = Number.isFinite(offsetMs) ? offsetMs / 1000 : 0;
    const rows: string[] = [];
    let totalLen = 0;
    for (let i = 0; i < lyrics.lines.length; i += 1) {
        const line = lyrics.lines[i];
        const text = typeof line?.fullText === 'string' ? line.fullText.replace(/[\r\n]+/g, ' ').trim() : '';
        if (!text) continue;
        const start = typeof line.startTime === 'number' && Number.isFinite(line.startTime) ? line.startTime : 0;
        const ts = formatLrcTimestamp(start + offsetSec);
        const row = `${ts}${text}`;
        totalLen += row.length + 1;
        if (totalLen > 60000) break;
        rows.push(row);
    }
    return rows.join('\n');
};

const findActiveLineText = (lyrics: LyricData | null, lineIndex: number, positionSec: number, offsetMs: number): string => {
    if (!lyrics || !Array.isArray(lyrics.lines) || lyrics.lines.length === 0) return '';
    if (lineIndex >= 0 && lineIndex < lyrics.lines.length) {
        const direct = lyrics.lines[lineIndex];
        const text = typeof direct?.fullText === 'string' ? direct.fullText.replace(/[\r\n]+/g, ' ').trim() : '';
        if (text) return text.length > 80 ? text.slice(0, 80) : text;
    }
    const targetSec = Math.max(0, positionSec) - (Number.isFinite(offsetMs) ? offsetMs / 1000 : 0);
    let lo = 0;
    let hi = lyrics.lines.length - 1;
    let best = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const st = Number(lyrics.lines[mid]?.startTime ?? 0);
        if (st <= targetSec + 0.08) {
            best = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (best < 0) return '';
    const line = lyrics.lines[best];
    if (best === 0 && Number(line?.startTime ?? 0) === 0 && Number(line?.endTime ?? 0) < 0.5) return '';
    const text = typeof line?.fullText === 'string' ? line.fullText.replace(/[\r\n]+/g, ' ').trim() : '';
    return text.length > 80 ? text.slice(0, 80) : text;
};

const isWebViewLocalCoverUrl = (url: string): boolean => {
    const trimmed = url.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (lower.startsWith('data:image/')) return false;
    if (lower.startsWith('blob:')) return true;
    if (lower.startsWith('https://folia.local/') || lower.startsWith('http://folia.local/')) return true;
    if (lower.startsWith('/__folia_cover/')) return true;
    return lower.startsWith('/') && !lower.startsWith('//');
};

export const shouldConvertCoverToDataUrl = isWebViewLocalCoverUrl;

const convertLocalCoverToDataUrl = (url: string, maxSide = 384, quality = 0.85): Promise<string | null> => (
    new Promise((resolve) => {
        if (typeof Image === 'undefined' || typeof document === 'undefined') {
            resolve(null);
            return;
        }
        let settled = false;
        const img = new Image();
        const finish = (value: string | null) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            img.onload = null;
            img.onerror = null;
            resolve(value);
        };
        const timer = window.setTimeout(() => finish(null), 5000);
        img.crossOrigin = 'anonymous';
        img.onload = () => {
            try {
                const nw = img.naturalWidth || img.width || 0;
                const nh = img.naturalHeight || img.height || 0;
                if (nw <= 0 || nh <= 0) {
                    finish(null);
                    return;
                }
                const scale = Math.min(1, maxSide / Math.max(nw, nh));
                const w = Math.max(1, Math.round(nw * scale));
                const h = Math.max(1, Math.round(nh * scale));
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                if (!ctx) {
                    finish(null);
                    return;
                }
                ctx.drawImage(img, 0, 0, w, h);
                finish(canvas.toDataURL('image/jpeg', quality));
            } catch {
                finish(null);
            }
        };
        img.onerror = () => finish(null);
        img.src = url;
    })
);

export type UseMobileAvSessionSyncOptions = {
    audioRef: RefObject<HTMLAudioElement | null>;
    getDisplayAudioElement?: () => HTMLAudioElement | null;
    effectiveLoopMode: StageLoopMode;
    isLiked: boolean;
    onLike?: () => void;
    onRemoteTransitionSeek?: (time: number) => boolean;
    unknownArtistLabel: string;
    isNowPlayingStageActive: boolean;
};

export const useMobileAvSessionSync = ({
    audioRef,
    getDisplayAudioElement,
    effectiveLoopMode,
    isLiked,
    onLike,
    onRemoteTransitionSeek,
    unknownArtistLabel,
    isNowPlayingStageActive,
}: UseMobileAvSessionSyncOptions): void => {
    const mobileEnabled = isHarmonyMobile();
    const displaySong = usePlaybackStore(selectDisplaySong);
    const displayLyrics = usePlaybackStore(selectDisplayLyrics);
    const displayCoverUrl = usePlaybackStore(selectDisplayCoverUrl);
    const displayDuration = usePlaybackStore(selectDisplayDuration);
    const displayPlayerState = usePlaybackStore(selectDisplayPlayerState);
    const playbackRoute = usePlaybackStore(state => state.playbackRoute);
    const currentLineIndex = usePlaybackStore(state => state.currentLineIndex);
    const playQueueLength = usePlaybackStore(state => state.playQueue.length);
    const lyricTimelineOffsetMs = usePlaybackStore(state => state.lyricTimelineOffsetMs);
    const globalLyricTimelineOffsetMs = useLyricSettingsStore(state => state.globalLyricTimelineOffsetMs);
    const effectiveLyricOffsetMs = lyricTimelineOffsetMs + globalLyricTimelineOffsetMs;
    const clearedEmptySessionRef = useRef(false);
    const activeDeck = getDisplayAudioElement?.() ?? audioRef.current;

    const lrcCacheRef = useRef<{ ref: LyricData | null; offsetMs: number; lrc: string }>({
        ref: null,
        offsetMs: 0,
        lrc: '',
    });
    const localCoverCacheRef = useRef<{ rawUrl: string; dataUrl: string }>({ rawUrl: '', dataUrl: '' });
    const localCoverInFlightRef = useRef<string>('');
    const mountedRef = useRef<boolean>(true);
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const latestRef = useRef({
        audioRef,
        getDisplayAudioElement,
        displaySong,
        displayLyrics,
        displayCoverUrl,
        displayDuration,
        displayPlayerState,
        currentLineIndex,
        playQueueLength,
        lyricTimelineOffsetMs: effectiveLyricOffsetMs,
        effectiveLoopMode,
        playbackRoute,
        isLiked,
        onLike,
        onRemoteTransitionSeek,
        unknownArtistLabel,
        isNowPlayingStageActive,
    });
    useEffect(() => {
        latestRef.current = {
            audioRef,
            getDisplayAudioElement,
            displaySong,
            displayLyrics,
            displayCoverUrl,
            displayDuration,
            displayPlayerState,
            currentLineIndex,
            playQueueLength,
            lyricTimelineOffsetMs: effectiveLyricOffsetMs,
            effectiveLoopMode,
            playbackRoute,
            isLiked,
            onLike,
            onRemoteTransitionSeek,
            unknownArtistLabel,
            isNowPlayingStageActive,
        };
    });

    const pushNowRef = useRef<() => void>(() => {});
    pushNowRef.current = () => {
        const bridge = getMobileBridge();
        if (!bridge?.syncAvSession) return;
        const cur = latestRef.current;
        if (cur.isNowPlayingStageActive) return;
        if (!cur.displaySong) {
            if (!clearedEmptySessionRef.current) {
                clearedEmptySessionRef.current = true;
                void bridge.syncAvSession({
                    assetId: 'empty',
                    title: '',
                    artist: '',
                    album: '',
                    coverUrl: '',
                    lyric: '',
                    singleLyricText: '',
                    durationMs: 0,
                    positionMs: 0,
                    playing: false,
                    favorite: false,
                    loopMode: cur.effectiveLoopMode,
                    speed: 1,
                    hasPrev: false,
                    hasNext: false,
                }).catch(() => {});
            }
            return;
        }
        clearedEmptySessionRef.current = false;

        const media = getObservedMedia(cur.getDisplayAudioElement?.() ?? cur.audioRef.current);
        const rawPosSec = Number.isFinite(media?.currentTime) ? Number(media?.currentTime) : motionCurrentTime.get();
        const positionSec = Number.isFinite(rawPosSec) && rawPosSec > 0 ? rawPosSec : 0;
        const mediaDur = Number.isFinite(media?.duration) && Number(media?.duration) > 0 ? Number(media?.duration) : 0;
        const durationSec = mediaDur > 0 ? mediaDur : (Number.isFinite(cur.displayDuration) && cur.displayDuration > 0 ? cur.displayDuration : 0);

        if (lrcCacheRef.current.ref !== cur.displayLyrics || lrcCacheRef.current.offsetMs !== cur.lyricTimelineOffsetMs) {
            lrcCacheRef.current = {
                ref: cur.displayLyrics,
                offsetMs: cur.lyricTimelineOffsetMs,
                lrc: serializeLyricDataToLrc(cur.displayLyrics, cur.lyricTimelineOffsetMs),
            };
        }

        const lrc = lrcCacheRef.current.lrc;
        const singleLyricText = findActiveLineText(cur.displayLyrics, cur.currentLineIndex, positionSec, cur.lyricTimelineOffsetMs);
        const isPlaying = cur.displayPlayerState === PlayerState.PLAYING;
        const playbackSpeed = (media && Number.isFinite(media.playbackRate) && media.playbackRate > 0)
            ? media.playbackRate
            : 1.0;
        const artist = getSongArtistLabel(cur.displaySong) || cur.unknownArtistLabel;
        const album = getSongAlbumLabel(cur.displaySong) || '';
        const assetId = String(cur.displaySong.id ?? cur.displaySong.name);

        const rawCoverUrl = cur.displayCoverUrl || '';
        let resolvedCoverUrl = rawCoverUrl;
        if (isWebViewLocalCoverUrl(rawCoverUrl)) {
            if (localCoverCacheRef.current.rawUrl === rawCoverUrl) {
                resolvedCoverUrl = localCoverCacheRef.current.dataUrl;
            } else {
                resolvedCoverUrl = '';
                if (localCoverInFlightRef.current !== rawCoverUrl) {
                    localCoverInFlightRef.current = rawCoverUrl;
                    void convertLocalCoverToDataUrl(rawCoverUrl).then((dataUrl) => {
                        if (localCoverInFlightRef.current === rawCoverUrl) {
                            localCoverInFlightRef.current = '';
                        }
                        if (!mountedRef.current || !dataUrl) return;
                        localCoverCacheRef.current = { rawUrl: rawCoverUrl, dataUrl };
                        if ((latestRef.current.displayCoverUrl || '') === rawCoverUrl) {
                            pushNowRef.current();
                        }
                    });
                }
            }
        }

        void bridge.syncAvSession({
            assetId,
            title: cur.displaySong.name || 'Folia',
            artist,
            album,
            coverUrl: resolvedCoverUrl,
            lyric: lrc,
            singleLyricText,
            durationMs: Math.round(durationSec * 1000),
            positionMs: Math.round(positionSec * 1000),
            playing: isPlaying,
            favorite: cur.isLiked,
            loopMode: cur.effectiveLoopMode,
            speed: playbackSpeed,
            hasPrev: cur.playQueueLength > 1,
            hasNext: cur.playQueueLength > 1,
        }).catch(() => {});
    };

    // 标记 rich AVSession 已激活，让 Index.ets 内置的简易 mediaSession 拦截器避让
    useEffect(() => {
        if (!mobileEnabled) return undefined;
        const win = window as unknown as { __foliaRichAvSessionActive?: boolean };
        win.__foliaRichAvSessionActive = true;
        return () => {
            win.__foliaRichAvSessionActive = false;
        };
    }, [mobileEnabled]);

    // 关键状态（歌名、封面、歌词、行号、播放态、收藏、循环）变化立即推送
    useEffect(() => {
        if (!mobileEnabled || isNowPlayingStageActive) return;
        pushNowRef.current();
    }, [
        mobileEnabled,
        displaySong,
        displayLyrics,
        displayCoverUrl,
        displayDuration,
        displayPlayerState,
        currentLineIndex,
        playQueueLength,
        effectiveLyricOffsetMs,
        effectiveLoopMode,
        isLiked,
        isNowPlayingStageActive,
    ]);

    // 播放中每 4 秒心跳同步一次位置，并监听原生 seeked/playing/pause 事件
    useEffect(() => {
        if (!mobileEnabled || !displaySong || isNowPlayingStageActive) return undefined;
        const media = getObservedMedia(activeDeck);
        const onEvent = () => pushNowRef.current();
        if (media) {
            media.addEventListener('seeked', onEvent);
            media.addEventListener('playing', onEvent);
            media.addEventListener('pause', onEvent);
            media.addEventListener('ratechange', onEvent);
        }
        const timerId = displayPlayerState === PlayerState.PLAYING
            ? window.setInterval(() => pushNowRef.current(), 4000)
            : 0;
        return () => {
            if (media) {
                media.removeEventListener('seeked', onEvent);
                media.removeEventListener('playing', onEvent);
                media.removeEventListener('pause', onEvent);
                media.removeEventListener('ratechange', onEvent);
            }
            if (timerId) window.clearInterval(timerId);
        };
    }, [mobileEnabled, displaySong, displayPlayerState, playbackRoute, isNowPlayingStageActive, activeDeck]);

    // 双向接收鸿蒙下拉媒体卡片 / 实况窗控制指令
    useEffect(() => {
        if (!mobileEnabled) return undefined;
        const bridge = getMobileBridge();
        if (!bridge?.on) return undefined;
        const pendingTimers = new Set<number>();
        const schedulePush = (delayMs: number) => {
            const id = window.setTimeout(() => {
                pendingTimers.delete(id);
                pushNowRef.current();
            }, delayMs);
            pendingTimers.add(id);
        };

        const performSeek = (targetSec: number) => {
            const clamped = Math.max(0, Number.isFinite(targetSec) ? targetSec : 0);
            if (seekExternalPlayback(clamped)) {
                // handled externally
            } else if (seekHifiRoute(clamped)) {
                // handled by HiFi mpv
            } else if (latestRef.current.onRemoteTransitionSeek?.(clamped)) {
                // handled by transition seek
            } else {
                const el = latestRef.current.getDisplayAudioElement?.() ?? latestRef.current.audioRef.current;
                if (el) el.currentTime = clamped;
            }
            motionCurrentTime.set(clamped);
            schedulePush(80);
        };

        const readCurrentSec = (): number => {
            const media = getObservedMedia(latestRef.current.getDisplayAudioElement?.() ?? latestRef.current.audioRef.current);
            if (media && Number.isFinite(media.currentTime)) return Math.max(0, media.currentTime);
            const fallback = motionCurrentTime.get();
            return Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
        };

        const offFav = bridge.on('avsession:toggleFavorite', () => {
            latestRef.current.onLike?.();
            schedulePush(120);
        });
        const offLoop = bridge.on('avsession:setLoopMode', (data: unknown) => {
            const modeNum = Number((data as { loopMode?: number } | null)?.loopMode ?? 0);
            const nextMode: StageLoopMode = modeNum === 1 ? 'one' : (modeNum === 2 ? 'all' : 'off');
            useAudioSettingsStore.getState().handleSetLoopMode(nextMode);
            schedulePush(80);
        });
        const offFf = bridge.on('avsession:fastForward', (data: unknown) => {
            const step = Number((data as { time?: number } | null)?.time ?? 15);
            const safeStep = Number.isFinite(step) && step > 0 ? step : 15;
            performSeek(readCurrentSec() + safeStep);
        });
        const offRw = bridge.on('avsession:rewind', (data: unknown) => {
            const step = Number((data as { time?: number } | null)?.time ?? 15);
            const safeStep = Number.isFinite(step) && step > 0 ? step : 15;
            performSeek(readCurrentSec() - safeStep);
        });
        const offSpeed = bridge.on('avsession:setSpeed', (data: unknown) => {
            if (latestRef.current.playbackRoute !== 'web') return;
            const raw = Number((data as { speed?: number } | null)?.speed ?? 1);
            if (!Number.isFinite(raw) || raw <= 0) return;
            const speed = Math.min(2, Math.max(0.5, raw));
            const seen = new Set<HTMLAudioElement>();
            const el1 = latestRef.current.getDisplayAudioElement?.();
            const el2 = latestRef.current.audioRef.current;
            if (el1) seen.add(el1);
            if (el2) seen.add(el2);
            seen.forEach((el) => {
                try { el.playbackRate = speed; } catch { /* noop */ }
            });
            schedulePush(80);
        });

        return () => {
            pendingTimers.forEach((id) => window.clearTimeout(id));
            pendingTimers.clear();
            offFav();
            offLoop();
            offFf();
            offRw();
            offSpeed();
        };
    }, [mobileEnabled]);
};
