import React, { useEffect, useRef, useState } from 'react';
import { Cast } from 'lucide-react';

type FoliaMobileApi = {
    platform?: string;
    setCastAnchor?: (rect: { visible: boolean; x: number; y: number; width: number; height: number }) => Promise<unknown>;
    openCastPicker?: () => Promise<unknown>;
};

const getFoliaMobile = (): FoliaMobileApi | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: FoliaMobileApi }).foliaMobile
        : undefined
);

const isHarmonyMobileRuntime = (): boolean => {
    const mobile = getFoliaMobile();
    return Boolean(mobile && mobile.platform === 'openharmony-mobile' && typeof mobile.setCastAnchor === 'function');
};

export const isOpenHarmonyRuntime = (): boolean => (
    typeof window !== 'undefined' && (
        (window as unknown as { electron?: { platform?: string } }).electron?.platform === 'openharmony'
        || getFoliaMobile()?.platform === 'openharmony-mobile'
    )
);

export async function invokeOhosHarmony<T = Record<string, unknown>>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
    const win = window as unknown as {
        electron?: { ohosHarmony?: { invoke?: (a: string, p?: Record<string, unknown>) => Promise<T> } };
    };
    if (win.electron?.ohosHarmony?.invoke) {
        return await win.electron.ohosHarmony.invoke(action, payload);
    }
    const mobile = getFoliaMobile();
    if (mobile) {
        if (action === 'openCastPicker' && typeof mobile.openCastPicker === 'function') {
            await mobile.openCastPicker();
            return { ok: true, message: '已拉起系统投播' } as T;
        }
        return { ok: false, error: 'desktop-only harmony action' } as T;
    }
    const srPort = typeof window !== 'undefined'
        ? ((window as unknown as { __ohosSrPort?: number }).__ohosSrPort || 19761)
        : 19761;
    const resp = await fetch(`http://127.0.0.1:${srPort}/harmony-action?action=${encodeURIComponent(action)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    return await resp.json() as T;
}

type OhosHarmonyCastButtonProps = {
    isDaylight?: boolean;
    compact?: boolean;
};

/**
 * 鸿蒙官方音频投播入口：
 * - 平板（CPF-Electron）：单击直接调用 openCastPicker 拉起系统原生 AVCastPicker，右键打开硬件中心。
 * - 手机（ArkUI Web）：通过 getBoundingClientRect + elementFromPoint 遮挡检测把原生 AVCastPicker
 *   精准动态锚定在该按钮上；被弹窗遮挡或页面切后台时立即上报 visible=false 隐藏原生层，杜绝误触。
 */
export const OhosHarmonyCastButton: React.FC<OhosHarmonyCastButtonProps> = ({ isDaylight = false, compact = false }) => {
    const [busy, setBusy] = useState(false);
    const btnRef = useRef<HTMLButtonElement | null>(null);
    const isMobile = isHarmonyMobileRuntime();

    useEffect(() => {
        if (!isMobile) return undefined;
        const mobile = getFoliaMobile();
        if (!mobile?.setCastAnchor) return undefined;

        let lastSig = '';
        const pushAnchor = (rect: { visible: boolean; x: number; y: number; width: number; height: number }) => {
            const sig = `${rect.visible ? 1 : 0}:${rect.x}:${rect.y}:${rect.width}:${rect.height}`;
            if (sig === lastSig) return;
            lastSig = sig;
            void mobile.setCastAnchor?.(rect);
        };

        const isOverlayBlocking = (btn: HTMLButtonElement): boolean => {
            const overlays = document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-folia-keyboard-window="true"]:not([data-folium-home-page])');
            for (let i = 0; i < overlays.length; i += 1) {
                const el = overlays[i] as HTMLElement;
                if (el.contains(btn)) continue;
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const cs = window.getComputedStyle(el);
                if (cs.display !== 'none' && cs.visibility === 'visible' && cs.pointerEvents !== 'none' && parseFloat(cs.opacity || '1') > 0.05) {
                    return true;
                }
            }
            return false;
        };

        const isEffectivelyVisible = (btn: HTMLButtonElement): boolean => {
            if (document.hidden || isOverlayBlocking(btn)) return false;
            let cur: HTMLElement | null = btn;
            let depth = 0;
            while (cur && depth < 16) {
                const cs = window.getComputedStyle(cur);
                if (cs.display === 'none' || cs.visibility !== 'visible' || cs.pointerEvents === 'none') {
                    return false;
                }
                const opacity = parseFloat(cs.opacity || '1');
                if (Number.isFinite(opacity) && opacity < 0.5) {
                    return false;
                }
                cur = cur.parentElement;
                depth += 1;
            }
            const rect = btn.getBoundingClientRect();
            const vw = window.innerWidth || 0;
            const vh = window.innerHeight || 0;
            if (rect.width < 16 || rect.height < 16 || rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh) {
                return false;
            }
            const inset = Math.min(4, Math.floor(Math.min(rect.width, rect.height) / 4));
            const points: Array<[number, number]> = [
                [rect.left + rect.width / 2, rect.top + rect.height / 2],
                [rect.left + inset, rect.top + inset],
                [rect.right - inset, rect.top + inset],
                [rect.left + inset, rect.bottom - inset],
                [rect.right - inset, rect.bottom - inset],
            ];
            for (const [px, py] of points) {
                const topEl = document.elementFromPoint(px, py);
                if (!topEl || !(btn === topEl || btn.contains(topEl))) {
                    return false;
                }
            }
            return true;
        };

        const measure = () => {
            if (document.hidden) {
                pushAnchor({ visible: false, x: 0, y: 0, width: 0, height: 0 });
                return;
            }
            const btn = btnRef.current;
            if (!btn || !isEffectivelyVisible(btn)) {
                pushAnchor({ visible: false, x: 0, y: 0, width: 0, height: 0 });
                return;
            }
            const rect = btn.getBoundingClientRect();
            pushAnchor({
                visible: true,
                x: Math.round(rect.left),
                y: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
            });
        };

        let rafId = 0;
        let throttleTimer = 0;
        let lastMeasureAt = 0;
        const runMeasure = () => {
            lastMeasureAt = performance.now();
            measure();
        };
        const scheduleMeasure = () => {
            const elapsed = performance.now() - lastMeasureAt;
            if (elapsed >= 200) {
                if (rafId) return;
                rafId = window.requestAnimationFrame(() => {
                    rafId = 0;
                    runMeasure();
                });
                return;
            }
            if (throttleTimer) return;
            throttleTimer = window.setTimeout(() => {
                throttleTimer = 0;
                if (rafId) return;
                rafId = window.requestAnimationFrame(() => {
                    rafId = 0;
                    runMeasure();
                });
            }, 200 - elapsed);
        };

        const onPointerDown = (e: PointerEvent) => {
            const btn = btnRef.current;
            if (!btn || !btn.contains(e.target as Node | null)) {
                scheduleMeasure();
            } else {
                runMeasure();
            }
        };

        runMeasure();
        const mo = new MutationObserver(scheduleMeasure);
        if (document.body) {
            mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-hidden', 'aria-modal', 'role', 'data-folia-keyboard-window', 'data-compact-phase'] });
        }
        const timer = window.setInterval(runMeasure, 800);
        window.addEventListener('resize', runMeasure);
        window.addEventListener('scroll', scheduleMeasure, true);
        window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
        document.addEventListener('transitionstart', scheduleMeasure, true);
        document.addEventListener('transitionend', scheduleMeasure, true);
        document.addEventListener('animationstart', scheduleMeasure, true);
        document.addEventListener('animationend', scheduleMeasure, true);
        document.addEventListener('visibilitychange', runMeasure);
        return () => {
            if (rafId) window.cancelAnimationFrame(rafId);
            if (throttleTimer) window.clearTimeout(throttleTimer);
            mo.disconnect();
            window.clearInterval(timer);
            window.removeEventListener('resize', runMeasure);
            window.removeEventListener('scroll', scheduleMeasure, true);
            window.removeEventListener('pointerdown', onPointerDown, { capture: true });
            document.removeEventListener('transitionstart', scheduleMeasure, true);
            document.removeEventListener('transitionend', scheduleMeasure, true);
            document.removeEventListener('animationstart', scheduleMeasure, true);
            document.removeEventListener('animationend', scheduleMeasure, true);
            document.removeEventListener('visibilitychange', runMeasure);
            void mobile.setCastAnchor?.({ visible: false, x: 0, y: 0, width: 0, height: 0 });
        };
    }, [isMobile]);

    if (!isOpenHarmonyRuntime()) return null;

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        if (isMobile) {
            void getFoliaMobile()?.openCastPicker?.();
            return;
        }
        if (busy) return;
        setBusy(true);
        void invokeOhosHarmony('openCastPicker').finally(() => {
            window.setTimeout(() => setBusy(false), 320);
        });
    };

    const handleContextMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
        if (isMobile) return;
        e.preventDefault();
        e.stopPropagation();
        void invokeOhosHarmony('openHwCenter');
    };

    return (
        <button
            ref={btnRef}
            type="button"
            data-ohos-cast-trigger="true"
            title="投播至（系统官方 AVCastPicker）"
            aria-label="投播至"
            onClick={handleClick}
            onContextMenu={handleContextMenu}
            className={`relative inline-flex shrink-0 items-center justify-center rounded-full transition-colors active:scale-95 ${compact ? 'h-8 w-8' : 'h-8 w-8'} ${isDaylight ? 'text-black/70 hover:bg-black/8' : 'text-white/75 hover:bg-white/12'} ${busy ? 'opacity-65' : ''}`}
        >
            <Cast size={16} />
        </button>
    );
};

export default OhosHarmonyCastButton;
