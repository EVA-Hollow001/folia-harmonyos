import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { MotionValue, useMotionValueEvent } from 'framer-motion';
import { FoliumProgressButtons, FoliumProgressLayers, useFoliumProgressContext, useHasFoliumProgressButtons } from '../mods/folium/registries/progress';
import { getProgressFillStep, getProgressFillStepFraction } from './progressFillStep';
import { SongNoteMarks } from './song-notes/SongNoteProgress';
import { useChorusMarkerFraction } from './progressChorusMarker';

// Folium public parts (mods/README.md): `data-folium-part` marks what mod CSS may
// restyle — progress.root / track / fill / thumb / time / duration. Colors come
// in as CSS custom properties rather than inline colors, so a mod stylesheet in
// `@layer folium-mods` can override them without !important. Everything else
// about this markup is not API.
// Song notes (src/components/song-notes/) draw here too: a row of dots under the track for the playing song's timed comments
// (tips go to document.body, the capsule clips). Jotting one down is a capsule slot action (mark-moment), not a button on this bar.

interface ProgressBarProps {
    currentTime: MotionValue<number>;
    duration: number;
    onSeek: (time: number) => void;
    onSeekStart?: () => void;
    onSeekEnd?: () => void;
    primaryColor?: string;
    secondaryColor?: string;
    trackColor?: string;
    disabled?: boolean;
    edgeStyle?: 'rounded' | 'square';
    /** The collapsed floating capsule: mod buttons with hideWhenCollapsed stay out. */
    collapsed?: boolean;
    /** Hide all mod buttons (e.g. compact collapsed capsule) to prevent narrow-screen clipping. */
    hideModButtons?: boolean;
    /** Stack mod buttons onto a dedicated scrollable row below the seek bar (compact expanded capsule). */
    stackModButtons?: boolean;
    /**
     * 'line': the thin bar under the song in the compact capsule (progress-bar v3): no time labels,
     * a 3px track, and a taller invisible hit area so it can still be dragged.
     */
    variant?: 'default' | 'line';
    /** False for a bar that is not the song on screen: the chorus tick belongs to the lyrics shown. */
    chorusMarker?: boolean;
}


const formatTime = (time: number) => {
    if (isNaN(time)) return "00:00";
    const minutes = Math.floor(time / 60);
    const seconds = Math.floor(time % 60);
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
};

const ProgressBar: React.FC<ProgressBarProps> = ({
    currentTime,
    duration,
    onSeek,
    onSeekStart,
    onSeekEnd,
    primaryColor = 'white',
    secondaryColor = 'rgba(255,255,255,0.5)',
    trackColor = 'rgba(255,255,255,0.1)',
    disabled = false,
    edgeStyle = 'rounded',
    collapsed = false,
    hideModButtons = false,
    stackModButtons = false,
    variant = 'default',
    chorusMarker = true,
}) => {
    const isLine = variant === 'line';
    const thumbSize = isLine ? 10 : 12;
    const showModButtons = !isLine && !hideModButtons;
    const hasVisibleModButtons = useHasFoliumProgressButtons(collapsed);
    const shouldStackModButtons = showModButtons && stackModButtons && hasVisibleModButtons;
    const progressRef = useRef<HTMLDivElement>(null);
    const thumbRef = useRef<HTMLDivElement>(null);
    const timeRef = useRef<HTMLSpanElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const isDraggingRef = useRef(false);
    // 拖动/滑动的视觉反馈（轨道放大、光晕、拖动圆点）用一次性的状态切换，不随每帧移动写 React 状态。
    const [isDragging, setIsDragging] = useState(false);
    const lastDisplayedSecondRef = useRef<number | null>(null);
    const lastInputSecondRef = useRef<number | null>(null);
    const trackDeviceWidthRef = useRef(0);
    const lastFillStepRef = useRef<number | null>(null);
    const chorusFraction = useChorusMarkerFraction(duration, chorusMarker);

    // Keeps continuous progress on the compositor while coarse values update only when needed.
    const updateUI = useCallback((value: number, force = false, syncInput = true, bypassDrag = false) => {
        if (!bypassDrag && isDraggingRef.current) return;

        const safeValue = Number.isFinite(value) ? Math.max(0, value) : 0;
        const clampedValue = duration > 0 ? Math.min(safeValue, duration) : safeValue;
        const displayedSecond = Math.floor(clampedValue);

        // Nothing is painted without a duration, and that is the fix for the flash at the start of
        // a blend: the app switches to the incoming track the moment the overlap begins, but its
        // duration arrives a beat later - automix logs the same gap as `no duration for this track
        // yet`. Treating unknown as zero drew one frame of empty bar and then snapped back, which
        // reads as the bar being re-created. Holding the last fill for those few frames is the only
        // honest option: the fraction is genuinely unknown until the denominator exists.
        // The capsule sits on a backdrop blur, so every clip-path write repaints it. A 4-minute song
        // moves the edge about two device pixels a second, so the fill is written only when its edge
        // reaches the next quarter device pixel instead of on every frame.
        const deviceWidth = trackDeviceWidthRef.current;
        const step = duration > 0 ? getProgressFillStep(clampedValue / duration, deviceWidth) : null;
        const fillMoved = force || step === null || step !== lastFillStepRef.current;
        if (progressRef.current && duration > 0 && fillMoved) {
            lastFillStepRef.current = step;
            const progress = step === null
                ? Math.min(1, clampedValue / duration)
                : getProgressFillStepFraction(step, deviceWidth);
            const hiddenPercent = ((1 - progress) * 100).toFixed(4);
            progressRef.current.style.clipPath = edgeStyle === 'square'
                ? `inset(0 ${hiddenPercent}% 0 0)`
                : `inset(0 ${hiddenPercent}% 0 0 round 999px)`;
            // The thumb is invisible unless a mod styles it. Its full-width carrier moves by
            // translateX (percent of its own width = the track), so this stays compositor-only.
            if (thumbRef.current) {
                thumbRef.current.style.transform = `translateX(${(progress * 100).toFixed(4)}%)`;
            }
        }

        if (timeRef.current && (force || lastDisplayedSecondRef.current !== displayedSecond)) {
            timeRef.current.textContent = formatTime(clampedValue);
            lastDisplayedSecondRef.current = displayedSecond;
        }

        if (syncInput && inputRef.current && (force || lastInputSecondRef.current !== displayedSecond)) {
            inputRef.current.value = clampedValue.toString();
            lastInputSecondRef.current = displayedSecond;
        }
    }, [duration, edgeStyle]);

    useLayoutEffect(() => {
        updateUI(currentTime.get(), true);
    }, [currentTime, updateUI]);

    useMotionValueEvent(currentTime, "change", (latest: number) => {
        updateUI(latest);
    });

    // Tracks the fill's width in device pixels for the quarter-pixel steps; a resize repaints once.
    useLayoutEffect(() => {
        const fill = progressRef.current;
        if (!fill || typeof ResizeObserver === 'undefined') return;
        // device-pixel-content-box also fires when the window moves to a screen with another scale.
        const observer = new ResizeObserver(([entry]) => {
            const deviceWidth = entry?.devicePixelContentBoxSize?.[0]?.inlineSize
                ?? fill.getBoundingClientRect().width * (window.devicePixelRatio || 1);
            if (deviceWidth === trackDeviceWidthRef.current) return;
            trackDeviceWidthRef.current = deviceWidth;
            updateUI(currentTime.get(), true);
        });
        try {
            observer.observe(fill, { box: 'device-pixel-content-box' });
        } catch {
            observer.observe(fill);
        }
        return () => observer.disconnect();
    }, [currentTime, updateUI]);

    const handleInput = (e: React.FormEvent<HTMLInputElement>) => {
        if (disabled) {
            return;
        }
        const val = Number(e.currentTarget.value);
        updateUI(val, false, false, true);
        // iOS Safari bug: 点击的时候触发 pointerup 事件会早于 input 事件，导致点击失效
        // chromium：pointerdown → input → pointerup
        // iOS Safari：pointerdown → pointerup → input （why?）
        // 这里补偿一次 onSeek 进行适配
        if (!isDraggingRef.current) {
            onSeek(val);
        }
    };

    const handleSeekStart = (e: React.PointerEvent<HTMLInputElement>) => {
        e.stopPropagation();
        if (disabled) return;
        isDraggingRef.current = true;
        setIsDragging(true);
        e.currentTarget.setPointerCapture(e.pointerId);
        onSeekStart?.();
    };

    const handleSeekEnd = (e: React.PointerEvent<HTMLInputElement>) => {
        isDraggingRef.current = false;
        setIsDragging(false);
        if (disabled) return;
        const value = Number(e.currentTarget.value);
        updateUI(value, true);
        onSeek(value);
        onSeekEnd?.();
    };

    const handleSeekCancel = () => {
        isDraggingRef.current = false;
        setIsDragging(false);
        updateUI(currentTime.get(), true);
        onSeekEnd?.();
    };

    const foliumCtx = useFoliumProgressContext({
        currentTime,
        duration,
        onSeek,
        disabled,
        colors: { fill: primaryColor, track: trackColor, text: secondaryColor },
    });

    const timeEl = (
        <span
            ref={timeRef}
            className={`text-[10px] font-mono font-medium opacity-60 w-8 shrink-0 text-right text-[var(--folium-progress-text)] ${isLine ? 'hidden' : ''}`}
            data-folium-part="progress.time"
        >
            00:00
        </span>
    );

    const trackEl = (
        <div
            className={`relative flex-1 ${shouldStackModButtons ? 'min-w-[48px]' : 'min-w-[32px]'} flex items-center ${isLine ? 'h-3 -my-[4.5px]' : 'h-4 -my-1'}`}
        >
            <div
                className={`relative w-full flex items-center group bg-[var(--folium-progress-track)] transition-[height,box-shadow] duration-150 ease-out ${isLine ? (isDragging ? 'h-[5px]' : 'h-[3px]') : (isDragging ? 'h-2' : 'h-1.5')} ${edgeStyle === 'rounded' ? 'rounded-full' : ''} ${disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
                data-folium-part="progress.track"
                style={isDragging ? { boxShadow: '0 0 8px color-mix(in srgb, var(--folium-progress-fill) 22%, transparent)' } : undefined}
            >
                <div
                    ref={progressRef}
                    className={`absolute top-0 left-0 h-full pointer-events-none bg-[var(--folium-progress-fill)] ${edgeStyle === 'rounded' ? 'rounded-full' : ''}`}
                    data-folium-part="progress.fill"
                    style={{
                        width: '100%',
                        clipPath: edgeStyle === 'square'
                            ? 'inset(0 100% 0 0)'
                            : 'inset(0 100% 0 0 round 999px)',
                        willChange: 'clip-path',
                    }}
                />
                {chorusFraction !== null && (
                    <div
                        className={`absolute top-1/2 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full pointer-events-none bg-[var(--folium-progress-fill)] opacity-50 ${isLine ? 'h-[7px]' : 'h-2.5'}`}
                        style={{ left: `${(chorusFraction * 100).toFixed(3)}%` }}
                        data-chorus-marker=""
                    />
                )}
                <div
                    ref={thumbRef}
                    className="absolute inset-0 pointer-events-none"
                    style={{ transform: 'translateX(0%)', willChange: 'transform' }}
                >
                    <div
                        className="absolute top-1/2 left-0 w-3 h-3 -translate-x-1/2 -translate-y-1/2 rounded-full opacity-0 bg-[var(--folium-progress-fill)]"
                        data-folium-part="progress.thumb"
                    />
                    {/* 拖动/滑动时跟随当前位置的圆形指示点：不被轨道缩放拉伸，边缘利落无裁切。 */}
                    <div
                        aria-hidden="true"
                        className="absolute top-1/2 left-0 pointer-events-none rounded-full bg-[var(--folium-progress-fill)]"
                        style={{
                            width: thumbSize,
                            height: thumbSize,
                            transform: `translate(-50%, -50%) scale(${isDragging ? 1 : 0.45})`,
                            opacity: isDragging ? 1 : 0,
                            transition: 'transform 160ms cubic-bezier(0.22, 1, 0.36, 1), opacity 140ms ease',
                            boxShadow: '0 1px 4px rgba(0, 0, 0, 0.32), 0 0 0 2px color-mix(in srgb, var(--folium-progress-fill) 24%, transparent)',
                        }}
                    />
                </div>
                <input
                    ref={inputRef}
                    type="range"
                    min={0} max={duration || 100}
                    step={0.1}
                    disabled={disabled}
                    defaultValue={0}
                    onPointerDown={handleSeekStart}
                    onPointerUp={handleSeekEnd}
                    onPointerCancel={handleSeekCancel}
                    onInput={handleInput}
                    onChange={() => { }} // React requires this
                    onClick={(e) => e.stopPropagation()}
                    // 触屏横向滑 seek：禁止浏览器把手势当滚动/缩放而触发 pointercancel；长按也不弹菜单打断拖动。
                    onContextMenu={(e) => e.preventDefault()}
                    className={`absolute w-full opacity-0 touch-none select-none ${isLine ? 'inset-x-0 -top-2 h-[calc(100%+16px)]' : 'inset-x-0 -top-3 h-[calc(100%+24px)]'} ${disabled ? 'cursor-not-allowed' : 'cursor-pointer'}`}
                />
                <SongNoteMarks duration={duration} onSeek={onSeek} disabled={disabled} />
                <FoliumProgressLayers ctx={foliumCtx} />
            </div>
        </div>
    );

    const durationEl = (
        <span
            className={`text-[10px] font-mono font-medium opacity-60 w-8 shrink-0 text-[var(--folium-progress-text)] ${isLine ? 'hidden' : ''}`}
            data-folium-part="progress.duration"
        >
            {formatTime(duration)}
        </span>
    );

    const rootStyle = {
        '--folium-progress-fill': primaryColor,
        '--folium-progress-track': trackColor,
        '--folium-progress-text': secondaryColor,
    } as React.CSSProperties;

    if (shouldStackModButtons) {
        return (
            <div
                className="flex flex-col gap-2 w-full min-w-0 select-none"
                data-folium-part="progress.root"
                style={rootStyle}
            >
                <div className="flex items-center gap-2.5 w-full min-w-0 py-0.5">
                    {timeEl}
                    {trackEl}
                    {durationEl}
                </div>
                <div className="w-full min-w-0 overflow-x-auto hide-scrollbar" onClick={(e) => e.stopPropagation()}>
                    <div className="mx-auto flex w-max items-center gap-1.5 px-1 py-0.5">
                        <FoliumProgressButtons slot="progress.leading" ctx={foliumCtx} collapsed={collapsed} />
                        <FoliumProgressButtons slot="progress.trailing" ctx={foliumCtx} collapsed={collapsed} />
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div
            className={`flex items-center w-full min-w-0 select-none ${isLine ? 'gap-2 overflow-visible' : (hideModButtons ? 'gap-2 overflow-visible' : 'gap-1.5 sm:gap-3 overflow-x-auto sm:overflow-visible py-1 -my-1 hide-scrollbar')}`}
            data-folium-part="progress.root"
            style={rootStyle}
        >
            {showModButtons && <FoliumProgressButtons slot="progress.leading" ctx={foliumCtx} collapsed={collapsed} />}

            {timeEl}

            {trackEl}

            {durationEl}

            {showModButtons && <FoliumProgressButtons slot="progress.trailing" ctx={foliumCtx} collapsed={collapsed} />}
        </div>
    );
};

export default ProgressBar;
