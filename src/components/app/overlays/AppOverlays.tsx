import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import FloatingPlayerControls from '../../FloatingPlayerControls';
import SearchWorkspace from '../search/SearchWorkspace';
import DevDebugOverlay from '../../DevDebugOverlay';
import MemoryMonitorWindow from '../../debug/MemoryMonitorWindow';
import NowPlayingToast from './NowPlayingToast';
import HifiSignalPathPanel from '../../hifi/HifiSignalPathPanel';
import type { AppOverlaysModel } from './buildAppOverlaysModel';
import { countRender } from '../../../dev/renderCount';
import { useLatticeControlsStore } from '../../../stores/useLatticeControlsStore';
import { useBottomDockStore } from '../../../stores/useBottomDockStore';
import { usePlayerChromeSettingsStore } from '../../../stores/usePlayerChromeSettingsStore';
import { useBottomLayoutTracking } from '../../../hooks/useBottomLayoutTracking';
import { useNowPlayingCardLayoutStore } from './now-playing-toast/nowPlayingCardLayoutStore';
import { useTrackEndCountdownStore, withTrackEndCountdown } from './now-playing-toast/trackEndCountdownStore';
import { useTransitionBorderCue } from './now-playing-toast/useTransitionBorderCue';

// Centralized app-level overlay renderer so App.tsx does not mount leaf overlays directly.
type AppOverlaysProps = {
    model: AppOverlaysModel;
};

const AppOverlays: React.FC<AppOverlaysProps> = ({ model }) => {
    countRender('AppOverlays');
    const isCurrentSongPosterVisible = useLatticeControlsStore(state => state.isCurrentSongPosterVisible);
    // 主窗口按宽度在紧凑档和桌面档之间切换（progress-bar v3）。紧凑档里卡片收进胶囊左端，这里不再单独画它；
    // 拖卡片位置的时候例外（那是给宽屏用的位置，得让人看见卡片才能拖）。
    useBottomLayoutTracking();
    const isCompact = useBottomDockStore(state => state.layout === 'compact');
    const isPositioningCard = useNowPlayingCardLayoutStore(state => state.isPositioning);
    const autoHideHomeProgressBar = usePlayerChromeSettingsStore(state => state.autoHideHomeProgressBar);
    const setAutoHideHomeProgressBar = usePlayerChromeSettingsStore(state => state.handleToggleAutoHideHomeProgressBar);
    const playerBottomBarOffset = usePlayerChromeSettingsStore(state => state.playerBottomBarOffset);
    const { searchOverlay, debugOverlay, memoryMonitor } = model;
    // 模型里的 isNextUp 只算混音。普通曲末的倒计时每首歌翻两次，放在 App 里每翻一次整棵重渲染一遍，
    // 所以在这里读，合进卡片和胶囊拿到的 props；没在倒计时就原样传下去。
    const isTrackEndCountdownActive = useTrackEndCountdownStore(state => state.active);
    const nowPlayingToast = useMemo(
        () => withTrackEndCountdown(model.nowPlayingToast, isTrackEndCountdownActive),
        [model.nowPlayingToast, isTrackEndCountdownActive],
    );
    const baseFloatingControls = useMemo(() => {
        const controls = model.floatingControls;
        const card = withTrackEndCountdown(controls?.card, isTrackEndCountdownActive);
        return controls && card !== controls.card ? { ...controls, card } : controls;
    }, [model.floatingControls, isTrackEndCountdownActive]);

    const currentView = baseFloatingControls?.currentView;
    const hideControlBar = Boolean(baseFloatingControls?.hideControlBar);
    const songKey = baseFloatingControls?.currentSong ? String((baseFloatingControls.currentSong as { id?: unknown }).id ?? '') : '';
    const isCompanionOpen = useBottomDockStore(state => Object.keys(state.openCompanions).length > 0);
    const isSearchOverlayOpen = Boolean(searchOverlay);
    const [modFullscreen, setModFullscreen] = useState(() => (
        typeof document !== 'undefined' && document.documentElement.dataset.foliaModFullscreen === '1'
    ));
    useEffect(() => {
        const syncFs = () => {
            setModFullscreen(document.documentElement.dataset.foliaModFullscreen === '1');
        };
        syncFs();
        window.addEventListener('folia:home-bar-state', syncFs);
        return () => window.removeEventListener('folia:home-bar-state', syncFs);
    }, []);
    const isHomeAutoHideActive = currentView === 'home' && autoHideHomeProgressBar && !hideControlBar;
    const [homeBarHidden, setHomeBarHidden] = useState(false);
    const homeBarTimerRef = useRef<number | undefined>(undefined);
    const pointerInEdgeRef = useRef(false);
    const overlaysOpenRef = useRef(false);
    overlaysOpenRef.current = isCompanionOpen || isSearchOverlayOpen;

    const clearHomeBarTimer = useCallback(() => {
        if (homeBarTimerRef.current !== undefined) {
            window.clearTimeout(homeBarTimerRef.current);
            homeBarTimerRef.current = undefined;
        }
    }, []);

    const scheduleHomeBarHide = useCallback((delayMs: number) => {
        clearHomeBarTimer();
        if (pointerInEdgeRef.current) return;
        homeBarTimerRef.current = window.setTimeout(() => {
            homeBarTimerRef.current = undefined;
            const hasDialog = Boolean(document.querySelector('[role="dialog"], [data-folia-keyboard-window="true"]:not([data-folium-home-page])'));
            if (pointerInEdgeRef.current || overlaysOpenRef.current || hasDialog) {
                scheduleHomeBarHide(1200);
                return;
            }
            setHomeBarHidden(true);
        }, delayMs);
    }, [clearHomeBarTimer]);

    const revealHomeBar = useCallback((hideAfterMs = 2400) => {
        setHomeBarHidden(false);
        scheduleHomeBarHide(hideAfterMs);
    }, [scheduleHomeBarHide]);

    useEffect(() => {
        if (!isHomeAutoHideActive) {
            clearHomeBarTimer();
            pointerInEdgeRef.current = false;
            setHomeBarHidden(false);
            return;
        }
        // 进入首页或切歌时短暂停留 2.2s 后自动收起，避免持续遮挡专辑墙。
        setHomeBarHidden(false);
        scheduleHomeBarHide(2200);

        const extraOffset = Math.max(0, playerBottomBarOffset - 32);
        const edgeThreshold = 104 + extraOffset;
        const keepThreshold = edgeThreshold + 12;

        const handlePointerMove = (e: PointerEvent) => {
            if (e.pointerType !== 'mouse') return;
            const inEdge = e.clientY >= window.innerHeight - edgeThreshold;
            const inKeepZone = e.clientY >= window.innerHeight - keepThreshold;
            if (inEdge) {
                pointerInEdgeRef.current = true;
                clearHomeBarTimer();
                setHomeBarHidden(false);
            } else if (pointerInEdgeRef.current && !inKeepZone) {
                pointerInEdgeRef.current = false;
                scheduleHomeBarHide(900);
            }
        };
        const handlePointerDown = (e: PointerEvent) => {
            const inEdge = e.clientY >= window.innerHeight - edgeThreshold;
            if (e.pointerType === 'touch') {
                pointerInEdgeRef.current = false;
                if (inEdge) {
                    setHomeBarHidden(false);
                    scheduleHomeBarHide(3200);
                }
                return;
            }
            if (inEdge) {
                pointerInEdgeRef.current = true;
                clearHomeBarTimer();
                setHomeBarHidden(false);
            }
        };
        const handleLeaveWindow = (e: MouseEvent) => {
            if (e.relatedTarget !== null) return;
            pointerInEdgeRef.current = false;
            scheduleHomeBarHide(900);
        };
        window.addEventListener('pointermove', handlePointerMove, { passive: true });
        window.addEventListener('pointerdown', handlePointerDown, { passive: true });
        window.addEventListener('mouseout', handleLeaveWindow, { passive: true });
        return () => {
            clearHomeBarTimer();
            window.removeEventListener('pointermove', handlePointerMove);
            window.removeEventListener('pointerdown', handlePointerDown);
            window.removeEventListener('mouseout', handleLeaveWindow);
        };
    }, [clearHomeBarTimer, isHomeAutoHideActive, playerBottomBarOffset, scheduleHomeBarHide, songKey]);

    const isHomeBarHidden = isHomeAutoHideActive && homeBarHidden;
    const isCapsuleForcedHidden = modFullscreen || isHomeBarHidden;

    const floatingControls = useMemo(() => {
        if (!baseFloatingControls) return null;
        if (!isCapsuleForcedHidden) return baseFloatingControls;
        return { ...baseFloatingControls, isHidden: true };
    }, [baseFloatingControls, isCapsuleForcedHidden]);

    const showsCapsule = Boolean(floatingControls)
        && (floatingControls?.currentView !== 'lattice' || !isCurrentSongPosterVisible);
    const barActiveOnHome = Boolean(
        showsCapsule
        && currentView === 'home'
        && !hideControlBar
        && !isCapsuleForcedHidden,
    );

    useEffect(() => {
        const extraOffset = Math.max(0, playerBottomBarOffset - 32);
        const clearancePx = barActiveOnHome ? (isCompact ? 102 : 96) + extraOffset : 0;
        document.documentElement.dataset.homeBarHidden = barActiveOnHome ? '0' : '1';
        document.documentElement.style.setProperty('--folia-home-bar-clearance', `${clearancePx}px`);
        const win = window as unknown as {
            __foliaHomeBarAutoHide?: {
                get: () => boolean;
                set: (enable: boolean) => void;
                isHidden: () => boolean;
            };
        };
        win.__foliaHomeBarAutoHide = {
            get: () => usePlayerChromeSettingsStore.getState().autoHideHomeProgressBar,
            set: (enable: boolean) => setAutoHideHomeProgressBar(Boolean(enable)),
            isHidden: () => isHomeBarHidden,
        };
        const onToggleEvent = (ev: Event) => {
            const detail = (ev as CustomEvent<{ enable?: boolean }>).detail;
            const next = typeof detail?.enable === 'boolean'
                ? detail.enable
                : !usePlayerChromeSettingsStore.getState().autoHideHomeProgressBar;
            setAutoHideHomeProgressBar(next);
        };
        window.addEventListener('folia:toggle-home-bar-autohide', onToggleEvent);
        window.dispatchEvent(new CustomEvent('folia:home-bar-state'));
        return () => {
            window.removeEventListener('folia:toggle-home-bar-autohide', onToggleEvent);
        };
    }, [autoHideHomeProgressBar, barActiveOnHome, isCompact, isHomeBarHidden, playerBottomBarOffset, setAutoHideHomeProgressBar]);

    // 紧凑档里卡片在胶囊左端；胶囊不在（播放页关掉了进度条、Lattice 上当前歌海报盖着）时卡片退回宽屏的样子，
    // 不能两边都不画。胶囊在但隐身了（播放页控件自动隐藏、纯歌词页）时，卡片必须在场的几种情况（常驻、
    // 预告下一首、混音描边）也退回宽屏的样子；限时显示的那次报幕不退，否则每次控件一隐藏卡片就重新弹一次。
    const transitionCue = useTransitionBorderCue();
    const cardMustStay = nowPlayingToast !== null && nowPlayingToast !== undefined
        && (nowPlayingToast.mode === 'always' || nowPlayingToast.isNextUp === true || transitionCue !== null);
    const capsuleCarriesCard = isCompact && showsCapsule && !floatingControls?.hideControlBar
        && !(floatingControls?.isHidden && cardMustStay);
    const showToastOnHome = !modFullscreen && !(currentView === 'home' && isHomeBarHidden && !isPositioningCard);

    return (
        <>
            {searchOverlay && <SearchWorkspace {...searchOverlay} />}

            {debugOverlay && <DevDebugOverlay {...debugOverlay} />}

            {memoryMonitor && <MemoryMonitorWindow {...memoryMonitor} />}

            {floatingControls && showsCapsule && <FloatingPlayerControls {...floatingControls} />}

            {showsCapsule && isHomeBarHidden && !modFullscreen && (
                <button
                    type="button"
                    aria-label="显示底部播放条"
                    onClick={() => revealHomeBar(2600)}
                    className="fixed left-1/2 -translate-x-1/2 z-[61] flex h-[22px] w-12 items-center justify-center rounded-full bg-transparent opacity-55 transition-opacity hover:opacity-100 active:opacity-100"
                    style={{ bottom: 'calc(4px + var(--safe-area-bottom, 0px))' }}
                >
                    <span className="block h-1 w-[34px] rounded-full bg-[color:var(--text-primary)] shadow-[0_1px_6px_rgba(0,0,0,0.45)]" />
                </button>
            )}

            {nowPlayingToast && (!capsuleCarriesCard || isPositioningCard) && (
                <div
                    className={showToastOnHome
                        ? 'transition-opacity duration-200 opacity-100'
                        : 'transition-opacity duration-200 opacity-0 pointer-events-none [&_*]:!pointer-events-none'}
                    aria-hidden={!showToastOnHome}
                >
                    <NowPlayingToast {...nowPlayingToast} />
                </div>
            )}

            {/* The one HiFi signal-path sheet: the badge, the controls tab tile and the palette command open it through hifiPanelStore. */}
            <HifiSignalPathPanel />
        </>
    );
};

export default React.memo(AppOverlays);
