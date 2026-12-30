import { useCallback, useEffect, useRef } from 'react';
import { isHarmonyMobile } from '../services/mobile/harmonyMobileHost';

// 通用鸿蒙滑动选择（Scrub-to-Select）与随动沉浸光感 Hook。
// 适用于一排（axis='x'）或一列（axis='y'）选项容器：
// 1) 指针/触点移动时更新容器或光感宿主 CSS 变量 --ohos-glow-x / --ohos-glow-y / --ohos-glow-opacity，驱动沉浸柔光；
// 2) 按下后沿主轴滑动超过阈值进入滑选态（横向容器自动设 touch-action: pan-y，不可滚纵向容器设 touch-action: none，
//    并配合原生 touchmove passive:false preventDefault() 与 setPointerCapture，防止被系统滚动/手势识别器抢占）；
// 3) 仅拦截松手后的原生冗余 click，绝不吞掉内部合成的 el.click()。

type UseOhosSwipeSelectOptions = {
    axis: 'x' | 'y';
    itemSelector: string;
    onSelectByEl: (el: HTMLElement) => void;
    disabled?: boolean;
    /** 进入滑选的位移阈值，默认 5px。 */
    thresholdPx?: number;
};

type SwipeState = {
    pointerId: number;
    startX: number;
    startY: number;
    active: boolean;
    lastEl: HTMLElement | null;
    startAt: number;
};

const triggerOhosHaptic = (ms = 6, style: 'tick' | 'light' | 'beat' | 'heavy' = 'tick') => {
    try {
        const fn = (window as unknown as { __ohosHaptic?: (durationMs?: number, style?: string) => void }).__ohosHaptic;
        if (typeof fn === 'function') fn(ms, style);
    } catch {
        // 忽略无马达或非鸿蒙环境
    }
};

const isCompactTouchDevice = (): boolean => (
    isHarmonyMobile() || (typeof window !== 'undefined' && window.innerWidth < 768)
);

export function useOhosSwipeSelect<T extends HTMLElement>({
    axis,
    itemSelector,
    onSelectByEl,
    disabled = false,
    thresholdPx = 5,
}: UseOhosSwipeSelectOptions) {
    const containerRef = useRef<T | null>(null);
    const glowHostRef = useRef<HTMLElement | null>(null);
    const swipeRef = useRef<SwipeState | null>(null);
    const touchActiveRef = useRef(false);
    const suppressClickRef = useRef(false);
    const isInternalClickRef = useRef(false);
    const clearSuppressTimerRef = useRef<number | null>(null);

    const resolveGlowEl = useCallback((): HTMLElement | null => {
        if (glowHostRef.current && glowHostRef.current.isConnected) return glowHostRef.current;
        const el = containerRef.current;
        if (!el) return null;
        if (el.classList.contains('ohos-immersive-strip')) return el;
        const parentStrip = el.closest<HTMLElement>('.ohos-immersive-strip');
        return parentStrip || el;
    }, []);

    const updateGlow = useCallback((clientX: number, clientY: number, visible: boolean) => {
        const el = resolveGlowEl();
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (visible && rect.width > 0 && rect.height > 0) {
            const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
            const y = Math.max(0, Math.min(rect.height, clientY - rect.top));
            el.style.setProperty('--ohos-glow-x', `${x.toFixed(1)}px`);
            el.style.setProperty('--ohos-glow-y', `${y.toFixed(1)}px`);
            el.style.setProperty('--ohos-glow-opacity', '1');
        } else {
            el.style.setProperty('--ohos-glow-opacity', '0');
        }
    }, [resolveGlowEl]);

    const setScrubbingAttr = useCallback((active: boolean) => {
        const host = resolveGlowEl();
        const el = containerRef.current;
        for (const node of [el, host]) {
            if (!node) continue;
            if (active) node.setAttribute('data-ohos-scrubbing', 'true');
            else node.removeAttribute('data-ohos-scrubbing');
        }
    }, [resolveGlowEl]);

    const isElDisabled = (item: HTMLElement) => (
        item.hasAttribute('disabled') || item.getAttribute('aria-disabled') === 'true'
    );

    const hitTestItem = useCallback((clientX: number, clientY: number, scrubbing: boolean): HTMLElement | null => {
        const container = containerRef.current;
        if (!container) return null;
        const items = Array.from(container.querySelectorAll<HTMLElement>(itemSelector)).filter(item => !isElDisabled(item));
        if (!items.length) return null;

        // 1) 精确命中（稍微放宽 4px 容差）
        const pad = scrubbing ? 4 : 3;
        for (const item of items) {
            const r = item.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (clientX >= r.left - pad && clientX <= r.right + pad && clientY >= r.top - pad && clientY <= r.bottom + pad) {
                return item;
            }
        }
        if (!scrubbing) return null;

        // 2) 滑选吸附容差：平板手指略微偏离主轴时，按主轴投影吸附到最近项；手机小屏收紧防误触
        const cRect = container.getBoundingClientRect();
        const compact = isCompactTouchDevice();
        if (axis === 'x') {
            const yTol = compact ? 42 : 84;
            if (clientY < cRect.top - yTol || clientY > cRect.bottom + yTol) return null;
            let best: HTMLElement | null = null;
            let bestScore = Infinity;
            for (const item of items) {
                const r = item.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) continue;
                const insideX = clientX >= r.left - 4 && clientX <= r.right + 4;
                const dx = insideX ? 0 : Math.abs(clientX - (r.left + r.width * 0.5));
                const dy = Math.abs(clientY - (r.top + r.height * 0.5));
                const score = insideX ? dy * 0.4 : dx + dy * 0.55;
                if (score < bestScore) {
                    bestScore = score;
                    best = item;
                }
            }
            return best;
        }

        if (clientX < cRect.left - 110 || clientX > cRect.right + 110) return null;
        let best: HTMLElement | null = null;
        let bestScore = Infinity;
        for (const item of items) {
            const r = item.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            const insideY = clientY >= r.top - 4 && clientY <= r.bottom + 4;
            const dy = insideY ? 0 : Math.abs(clientY - (r.top + r.height * 0.5));
            const dx = Math.abs(clientX - (r.left + r.width * 0.5));
            const score = insideY ? dx * 0.25 : dy + dx * 0.35;
            if (score < bestScore) {
                bestScore = score;
                best = item;
            }
        }
        return best;
    }, [axis, itemSelector]);

    const selectItemSafely = useCallback((hit: HTMLElement) => {
        isInternalClickRef.current = true;
        try {
            onSelectByEl(hit);
        } finally {
            isInternalClickRef.current = false;
        }
        triggerOhosHaptic(6, 'tick');
    }, [onSelectByEl]);

    const scheduleClearSuppress = useCallback(() => {
        if (clearSuppressTimerRef.current !== null) {
            window.clearTimeout(clearSuppressTimerRef.current);
        }
        clearSuppressTimerRef.current = window.setTimeout(() => {
            suppressClickRef.current = false;
            clearSuppressTimerRef.current = null;
        }, 160);
    }, []);

    const isSwipeDisabledNow = useCallback((): boolean => {
        if (disabled) return true;
        if (!isCompactTouchDevice()) return false;
        // 手机/小屏：纵向列表禁用滑选以免抢占滚动；横向可滚动条也把滑动让给原生横滚
        if (axis === 'y') return true;
        const container = containerRef.current;
        if (container && container.scrollWidth > container.clientWidth + 8) return true;
        return false;
    }, [axis, disabled]);

    const canEnterScrub = useCallback((dx: number, dy: number, elapsedMs: number) => {
        if (isSwipeDisabledNow()) return false;
        const compact = isCompactTouchDevice();
        const primary = axis === 'x' ? dx : dy;
        const secondary = axis === 'x' ? dy : dx;
        if (axis === 'x') {
            const minMove = compact ? Math.max(thresholdPx, 10) : thresholdPx;
            const ratio = compact ? 1.15 : 0.72;
            return primary >= minMove && primary >= secondary * ratio;
        }
        const container = containerRef.current;
        const isScrollableY = Boolean(container && container.scrollHeight > container.clientHeight + 8);
        if (!isScrollableY) {
            return primary >= thresholdPx && primary >= secondary * 0.72;
        }
        // 可纵向滚动列表：短停顿 110ms 后即可进入划选，或者明显横向微摆后顺滑切项
        return (primary >= thresholdPx && elapsedMs >= 110) || (primary >= thresholdPx + 10 && primary > secondary * 1.5);
    }, [axis, isSwipeDisabledNow, thresholdPx]);

    const onPointerDown = useCallback((e: React.PointerEvent<T>) => {
        if (disabled) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (clearSuppressTimerRef.current !== null) {
            window.clearTimeout(clearSuppressTimerRef.current);
            clearSuppressTimerRef.current = null;
        }
        suppressClickRef.current = false;
        updateGlow(e.clientX, e.clientY, true);
        swipeRef.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            active: false,
            lastEl: hitTestItem(e.clientX, e.clientY, false),
            startAt: performance.now(),
        };
    }, [disabled, hitTestItem, updateGlow]);

    const onPointerMove = useCallback((e: React.PointerEvent<T>) => {
        updateGlow(e.clientX, e.clientY, true);
        const st = swipeRef.current;
        if (!st || disabled || e.pointerId !== st.pointerId) return;

        const dx = Math.abs(e.clientX - st.startX);
        const dy = Math.abs(e.clientY - st.startY);
        if (!st.active) {
            if (!canEnterScrub(dx, dy, performance.now() - st.startAt)) return;
            st.active = true;
            suppressClickRef.current = true;
            setScrubbingAttr(true);
            try {
                if (typeof e.currentTarget.setPointerCapture === 'function') {
                    e.currentTarget.setPointerCapture(e.pointerId);
                }
            } catch {
                // 忽略不支持或合成事件没有有效 pointerId 的情况
            }
        }

        const hit = hitTestItem(e.clientX, e.clientY, true);
        if (hit && hit !== st.lastEl) {
            st.lastEl = hit;
            selectItemSafely(hit);
        }
    }, [canEnterScrub, disabled, hitTestItem, selectItemSafely, setScrubbingAttr, updateGlow]);

    const endSwipe = useCallback((e: React.PointerEvent<T>) => {
        const st = swipeRef.current;
        if (st && e.pointerId === st.pointerId) {
            try {
                if (typeof e.currentTarget.hasPointerCapture === 'function' && e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                }
            } catch {
                // 忽略
            }
            if (st.active) {
                suppressClickRef.current = true;
                scheduleClearSuppress();
            }
            setScrubbingAttr(false);
            swipeRef.current = null;
        }
        if (e.pointerType !== 'mouse') {
            updateGlow(e.clientX, e.clientY, false);
        }
    }, [scheduleClearSuppress, setScrubbingAttr, updateGlow]);

    const onPointerLeave = useCallback((e: React.PointerEvent<T>) => {
        if (!swipeRef.current?.active) {
            updateGlow(e.clientX, e.clientY, false);
        }
    }, [updateGlow]);

    const onClickCapture = useCallback((e: React.MouseEvent<T>) => {
        if (isInternalClickRef.current) return;
        const isSynthetic = e.nativeEvent && e.nativeEvent.isTrusted === false;
        if (isSynthetic) return;
        if (suppressClickRef.current) {
            suppressClickRef.current = false;
            if (clearSuppressTimerRef.current !== null) {
                window.clearTimeout(clearSuppressTimerRef.current);
                clearSuppressTimerRef.current = null;
            }
            e.preventDefault();
            e.stopPropagation();
        }
    }, []);

    // 原生 touch-action 与 passive:false 兜底：彻底防止平板触摸滑选被浏览器滚动或全局切歌抢占
    useEffect(() => {
        const el = containerRef.current;
        if (!el || disabled) return;

        const syncTouchAction = () => {
            if (isSwipeDisabledNow()) {
                el.style.touchAction = '';
                return;
            }
            if (axis === 'x') {
                el.style.touchAction = 'pan-y';
            } else {
                el.style.touchAction = el.scrollHeight > el.clientHeight + 8 ? 'pan-y' : 'none';
            }
        };
        syncTouchAction();

        let touchStart: { x: number; y: number; t: number; lastEl: HTMLElement | null } | null = null;

        const onTouchStart = (ev: TouchEvent) => {
            if (ev.touches.length !== 1) return;
            syncTouchAction();
            const t = ev.touches[0];
            touchActiveRef.current = false;
            touchStart = {
                x: t.clientX,
                y: t.clientY,
                t: performance.now(),
                lastEl: hitTestItem(t.clientX, t.clientY, false),
            };
            updateGlow(t.clientX, t.clientY, true);
        };

        const onTouchMove = (ev: TouchEvent) => {
            if (!touchStart || ev.touches.length !== 1) return;
            const t = ev.touches[0];
            updateGlow(t.clientX, t.clientY, true);
            const dx = Math.abs(t.clientX - touchStart.x);
            const dy = Math.abs(t.clientY - touchStart.y);
            if (!touchActiveRef.current) {
                if (!canEnterScrub(dx, dy, performance.now() - touchStart.t)) return;
                touchActiveRef.current = true;
                suppressClickRef.current = true;
                setScrubbingAttr(true);
            }
            if (ev.cancelable) ev.preventDefault();
            ev.stopPropagation();
            // 若 pointer 事件没有处于 active，则由 touchmove 兜底切换选中项
            if (!swipeRef.current?.active) {
                const hit = hitTestItem(t.clientX, t.clientY, true);
                if (hit && hit !== touchStart.lastEl) {
                    touchStart.lastEl = hit;
                    selectItemSafely(hit);
                }
            }
        };

        const onTouchEnd = () => {
            if (touchActiveRef.current) {
                suppressClickRef.current = true;
                scheduleClearSuppress();
            }
            touchActiveRef.current = false;
            touchStart = null;
            setScrubbingAttr(false);
            const host = resolveGlowEl();
            if (host) host.style.setProperty('--ohos-glow-opacity', '0');
        };

        el.addEventListener('touchstart', onTouchStart, { passive: true });
        el.addEventListener('touchmove', onTouchMove, { passive: false });
        el.addEventListener('touchend', onTouchEnd, { passive: true });
        el.addEventListener('touchcancel', onTouchEnd, { passive: true });

        return () => {
            el.removeEventListener('touchstart', onTouchStart);
            el.removeEventListener('touchmove', onTouchMove);
            el.removeEventListener('touchend', onTouchEnd);
            el.removeEventListener('touchcancel', onTouchEnd);
            if (clearSuppressTimerRef.current !== null) {
                window.clearTimeout(clearSuppressTimerRef.current);
                clearSuppressTimerRef.current = null;
            }
        };
    }, [axis, canEnterScrub, disabled, hitTestItem, isSwipeDisabledNow, resolveGlowEl, scheduleClearSuppress, selectItemSafely, setScrubbingAttr, updateGlow]);

    const bindRef = useCallback((node: T | null) => {
        containerRef.current = node;
    }, []);

    const bindGlowHost = useCallback((node: HTMLElement | null) => {
        glowHostRef.current = node;
    }, []);

    return {
        ref: containerRef,
        bindRef,
        bindGlowHost,
        handlers: {
            onPointerDown,
            onPointerMove,
            onPointerUp: endSwipe,
            onPointerCancel: endSwipe,
            onPointerLeave,
            onClickCapture,
        },
    };
}
