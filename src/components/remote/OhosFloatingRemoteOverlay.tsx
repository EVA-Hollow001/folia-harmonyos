import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Heart, Pause, Play, Settings, SkipBack, SkipForward, X, Volume2, ChevronLeft, ChevronRight } from 'lucide-react';
import type { RemoteControlSnapshot } from '../../types/remoteControl';
import { PlayerState } from '../../types';

// 鸿蒙（OpenHarmony）零死锁应用内悬浮妙控窗：
// 由于当前 CPF-Electron v40 预构建的 subWindow/floatWindow 在 show() 时会阻塞主进程，
// 改由主窗口内 z-[9500] 悬浮层提供完整妙控窗体验（可拖拽、贴边隐藏、滚轮调音量、实时歌词与播控）。

const POS_STORAGE_KEY = 'ohos_remote_overlay_pos_v1';
const CARD_WIDTH = 316;
const EDGE_SNAP_PX = 24;

type DockEdge = 'left' | 'right' | null;

type PosState = {
    x: number;
    y: number;
    dock: DockEdge;
};

const clampPos = (p: PosState): PosState => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    const maxX = Math.max(8, vw - CARD_WIDTH - 8);
    const maxY = Math.max(40, vh - 170);
    return {
        x: Math.max(8, Math.min(maxX, p.x)),
        y: Math.max(40, Math.min(maxY, p.y)),
        dock: p.dock,
    };
};

const readSavedPos = (): PosState => {
    try {
        const raw = localStorage.getItem(POS_STORAGE_KEY);
        if (raw) {
            const p = JSON.parse(raw);
            if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
                return clampPos({ x: p.x, y: p.y, dock: p.dock === 'left' || p.dock === 'right' ? p.dock : null });
            }
        }
    } catch {
        // 忽略损坏缓存
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    return clampPos({ x: Math.max(16, vw - CARD_WIDTH - 24), y: 76, dock: null });
};

const savePos = (pos: PosState) => {
    try {
        localStorage.setItem(POS_STORAGE_KEY, JSON.stringify(pos));
    } catch {
        // 忽略存储限制
    }
};

const sendCmd = (command: Record<string, unknown>) => {
    const fn = window.electron?.sendRemoteControlCommand;
    if (typeof fn === 'function') {
        void fn(command as never).catch(() => {});
    }
};

const fmtTime = (sec: number) => {
    if (!Number.isFinite(sec) || sec <= 0) return '0:00';
    const s = Math.floor(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export const OhosFloatingRemoteOverlay: React.FC = () => {
    const isOhos = typeof window !== 'undefined' && window.electron?.platform === 'openharmony';
    const [open, setOpen] = useState(false);
    const [snapshot, setSnapshot] = useState<RemoteControlSnapshot | null>(null);
    const [pos, setPos] = useState<PosState>(readSavedPos);
    const [collapsed, setCollapsed] = useState(false);
    const [dragging, setDragging] = useState(false);
    const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(null);

    useEffect(() => {
        if (!isOhos) return undefined;
        const electron = window.electron as typeof window.electron & {
            onOhosRemoteOverlayChanged?: (cb: (payload: { open?: boolean }) => void) => () => void;
        };
        const unsubOverlay = electron?.onOhosRemoteOverlayChanged?.((payload) => {
            const nextOpen = Boolean(payload?.open);
            setOpen(nextOpen);
            if (nextOpen) {
                setCollapsed(false);
                void electron.getRemoteControlSnapshot?.().then((snap) => {
                    if (snap) setSnapshot(snap as unknown as RemoteControlSnapshot);
                }).catch(() => {});
            }
        });
        const unsubSnap = electron?.onRemoteControlSnapshot?.((snap) => {
            if (snap) setSnapshot(snap as unknown as RemoteControlSnapshot);
        });
        const onResize = () => {
            setPos((prev) => clampPos(prev));
        };
        window.addEventListener('resize', onResize);
        return () => {
            unsubOverlay?.();
            unsubSnap?.();
            window.removeEventListener('resize', onResize);
        };
    }, [isOhos]);

    if (!isOhos) return null;

    const isPlaying = snapshot?.playerState === PlayerState.PLAYING;
    const duration = snapshot && Number.isFinite(snapshot.duration) && snapshot.duration > 0 ? snapshot.duration : 0;
    const curTime = snapshot && Number.isFinite(snapshot.currentTime) ? Math.max(0, snapshot.currentTime) : 0;
    const progressPct = duration > 0 ? Math.min(100, (curTime / duration) * 100) : 0;
    const title = snapshot?.title || (snapshot?.hasTrack ? 'Folia' : '未播放歌曲');
    const artist = snapshot?.artist || '';
    const coverUrl = snapshot?.coverUrl || '';
    const isLiked = Boolean(snapshot?.isLiked);

    let activeLyric = '';
    if (snapshot?.lyrics?.lines?.length) {
        const offset = (snapshot.lyricOffsetMs || 0) / 1000;
        const t = curTime + offset;
        for (const ln of snapshot.lyrics.lines) {
            if (ln.startTime <= t + 0.08) {
                if (ln.fullText?.trim()) activeLyric = ln.fullText.trim();
            } else {
                break;
            }
        }
    }

    const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if ((e.target as HTMLElement).closest('button, input, [data-ohos-rc-seek]')) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pos.x, origY: pos.y, moved: false };
        setDragging(true);
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        const d = dragRef.current;
        if (!d) return;
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) d.moved = true;
        const maxX = Math.max(16, window.innerWidth - CARD_WIDTH - 8);
        const maxY = Math.max(48, window.innerHeight - 170);
        setPos({
            x: Math.max(8, Math.min(maxX, d.origX + dx)),
            y: Math.max(40, Math.min(maxY, d.origY + dy)),
            dock: null,
        });
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
        const d = dragRef.current;
        dragRef.current = null;
        setDragging(false);
        try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
        if (!d) return;
        const maxX = Math.max(16, window.innerWidth - CARD_WIDTH - 8);
        let nextDock: DockEdge = null;
        let nextX = pos.x;
        if (pos.x <= EDGE_SNAP_PX) {
            nextDock = 'left';
            nextX = 8;
        } else if (pos.x >= maxX - EDGE_SNAP_PX) {
            nextDock = 'right';
            nextX = maxX;
        }
        const nextPos = { x: nextX, y: pos.y, dock: nextDock };
        setPos(nextPos);
        savePos(nextPos);
    };

    const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
        e.stopPropagation();
        const delta = e.deltaY < 0 ? 0.05 : -0.05;
        sendCmd({ type: 'adjust-volume', delta });
    };

    const closeOverlay = () => {
        void window.electron?.closeRemoteControl?.().catch(() => {});
        setOpen(false);
    };

    const dockStyle: React.CSSProperties = collapsed && pos.dock
        ? {
            top: pos.y,
            ...(pos.dock === 'left' ? { left: 0 } : { right: 0 }),
        }
        : { left: pos.x, top: pos.y, width: CARD_WIDTH };

    return (
        <AnimatePresence>
            {open && (
                collapsed && pos.dock ? (
                    <motion.button
                        key="ohos-rc-peek"
                        type="button"
                        initial={{ opacity: 0, x: pos.dock === 'left' ? -12 : 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: pos.dock === 'left' ? -12 : 12 }}
                        transition={{ duration: 0.2 }}
                        onClick={() => setCollapsed(false)}
                        title="展开妙控窗"
                        style={dockStyle}
                        className={`ohos-immersive-strip fixed z-[9500] flex h-24 w-7 items-center justify-center border border-white/20 bg-zinc-950/75 text-white/85 shadow-2xl backdrop-blur-2xl ${pos.dock === 'left' ? 'rounded-r-2xl border-l-0' : 'rounded-l-2xl border-r-0'}`}
                    >
                        {pos.dock === 'left' ? <ChevronRight size={15} /> : <ChevronLeft size={15} />}
                    </motion.button>
                ) : (
                    <motion.div
                        key="ohos-rc-card"
                        data-ohos-remote-overlay="1"
                        initial={{ opacity: 0, scale: 0.94, y: 8 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.94, y: 8 }}
                        transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                        onPointerDown={handlePointerDown}
                        onPointerMove={handlePointerMove}
                        onPointerUp={handlePointerUp}
                        onPointerCancel={handlePointerUp}
                        onWheel={handleWheel}
                        style={dockStyle}
                        className={`ohos-immersive-strip fixed z-[9500] touch-none select-none rounded-2xl border border-white/15 bg-zinc-950/82 p-3 text-white shadow-[0_18px_48px_rgba(0,0,0,0.48)] backdrop-blur-2xl [&_button]:touch-manipulation ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
                    >
                        <div className="relative z-10 flex items-center gap-3">
                            <div className="h-12 w-12 shrink-0 overflow-hidden rounded-xl bg-white/10 shadow-inner">
                                {coverUrl ? (
                                    <img src={coverUrl} alt="" className="h-full w-full object-cover" draggable={false} />
                                ) : (
                                    <div className="flex h-full w-full items-center justify-center text-white/40">
                                        <Volume2 size={18} />
                                    </div>
                                )}
                            </div>
                            <div className="min-w-0 flex-1">
                                <div className="truncate text-[13px] font-semibold leading-tight text-white">{title}</div>
                                <div className="mt-0.5 truncate text-[11px] text-white/60">{artist || 'Folia 妙控窗'}</div>
                                {activeLyric && (
                                    <div className="mt-0.5 truncate text-[11px] text-sky-300/90">{activeLyric}</div>
                                )}
                            </div>
                            <div className="flex shrink-0 items-center gap-0.5">
                                {pos.dock && (
                                    <button
                                        type="button"
                                        title="贴边收起"
                                        onClick={() => setCollapsed(true)}
                                        className="rounded-full p-1.5 text-white/55 transition-colors hover:bg-white/10 hover:text-white"
                                    >
                                        {pos.dock === 'left' ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
                                    </button>
                                )}
                                <button
                                    type="button"
                                    title="妙控窗设置"
                                    onClick={() => sendCmd({ type: 'open-remote-settings' })}
                                    className="rounded-full p-1.5 text-white/55 transition-colors hover:bg-white/10 hover:text-white"
                                >
                                    <Settings size={14} />
                                </button>
                                <button
                                    type="button"
                                    title="关闭妙控窗"
                                    onClick={closeOverlay}
                                    className="rounded-full p-1.5 text-white/55 transition-colors hover:bg-red-500/80 hover:text-white"
                                >
                                    <X size={14} />
                                </button>
                            </div>
                        </div>

                        <div className="relative z-10 mt-2.5 flex items-center gap-2 text-[10px] tabular-nums text-white/55">
                            <span>{fmtTime(curTime)}</span>
                            <div
                                data-ohos-rc-seek="1"
                                className="relative h-1.5 flex-1 cursor-pointer overflow-hidden rounded-full bg-white/15"
                                onClick={(e) => {
                                    if (duration <= 0) return;
                                    const rect = e.currentTarget.getBoundingClientRect();
                                    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
                                    sendCmd({ type: 'seek', time: ratio * duration });
                                }}
                            >
                                <div className="h-full rounded-full bg-white/85 transition-[width] duration-150" style={{ width: `${progressPct}%` }} />
                            </div>
                            <span>{fmtTime(duration)}</span>
                        </div>

                        <div className="relative z-10 mt-2 flex items-center justify-between px-1">
                            <button
                                type="button"
                                title={isLiked ? '取消喜欢' : '喜欢'}
                                onClick={() => sendCmd({ type: 'toggle-like' })}
                                className={`rounded-full p-1.5 transition-colors hover:bg-white/10 ${isLiked ? 'text-rose-400' : 'text-white/65 hover:text-white'}`}
                            >
                                <Heart size={15} fill={isLiked ? 'currentColor' : 'none'} />
                            </button>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    title="上一首"
                                    onClick={() => sendCmd({ type: 'previous' })}
                                    className="rounded-full p-1.5 text-white/80 transition-colors hover:bg-white/10 hover:text-white"
                                >
                                    <SkipBack size={16} />
                                </button>
                                <button
                                    type="button"
                                    title={isPlaying ? '暂停' : '播放'}
                                    onClick={() => sendCmd({ type: isPlaying ? 'pause' : 'play' })}
                                    className="flex h-8 w-8 items-center justify-center rounded-full bg-white text-zinc-950 shadow transition-transform active:scale-95"
                                >
                                    {isPlaying ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" className="translate-x-px" />}
                                </button>
                                <button
                                    type="button"
                                    title="下一首"
                                    onClick={() => sendCmd({ type: 'next' })}
                                    className="rounded-full p-1.5 text-white/80 transition-colors hover:bg-white/10 hover:text-white"
                                >
                                    <SkipForward size={16} />
                                </button>
                            </div>
                            <span className="text-[10px] text-white/40">滚轮调音</span>
                        </div>
                    </motion.div>
                )
            )}
        </AnimatePresence>
    );
};

export default OhosFloatingRemoteOverlay;
