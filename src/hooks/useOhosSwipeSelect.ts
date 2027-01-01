import { useCallback, useEffect, useRef, useState } from 'react';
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
    /** 仅保留随动沉浸光感，禁用滑动选择（不拦截点击、不改 touch-action、全 passive 监听）。 */
    glowOnly?: boolean;
    /** 进入滑选的位移阈值，默认 5px。 */
    thresholdPx?: number;
};

type SwipeState = {
    pointerId: number;
    pointerType: string;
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
    glowOnly = false,
    thresholdPx = 5,
}: UseOhosSwipeSelectOptions) {
    const containerRef = useRef<T | null>(null);
    const [boundNode, setBoundNode] = useState<T | null>(null);
    const glowHostRef = useRef<HTMLElement | null>(null);
    const swipeRef = useRef<SwipeState | null>(null);
    const touchActiveRef = useRef(false);
    const suppressClickRef = useRef(false);
    const isInternalClickRef = useRef(false);
    const clearSuppressTimerRef = useRef<number | null>(null);
    const lastTouchAtRef = useRef(0);

    const resolveGlowEl = useCallback((): HTMLElement | null => {
        if (glowHostRef.current && glowHostRef.current.isConnected) return glowHostRef.current;
        const el = containerRef.current;
        if (!el) return null;
        if (el.classList.contains('ohos-immersive-strip')) return el;
        const parentStrip = el.closest<HTMLElement>('.ohos-immersive-strip');
        return parentStrip || el;
    }, []);

    const hideGlow = useCallback(() => {
        const el = resolveGlowEl();
        if (el) el.style.setProperty('--ohos-glow-opacity', '0');
    }, [resolveGlowEl]);

    const updateGlow = useCallback((clientX: number, clientY: number, opacity: number) => {
        const el = resolveGlowEl();
        if (!el) return;
        if (opacity <= 0) {
            el.style.setProperty('--ohos-glow-opacity', '0');
            return;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            // 按 offsetWidth / rect.width 还原 transform: scale(...) 后的局部坐标
            const localW = el.offsetWidth || rect.width;
            const localH = el.offsetHeight || rect.height;
            const scaleX = localW / rect.width;
            const scaleY = localH / rect.height;
            const x = Math.max(0, Math.min(localW, (clientX - rect.left) * scaleX));
            const y = Math.max(0, Math.min(localH, (clientY - rect.top) * scaleY));
            el.style.setProperty('--ohos-glow-x', `${x.toFixed(1)}px`);
            el.style.setProperty('--ohos-glow-y', `${y.toFixed(1)}px`);
            el.style.setProperty('--ohos-glow-opacity', String(opacity));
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
        if (disabled || glowOnly) return true;
        const container = containerRef.current;
        // 双端统一：沿主轴本身可滚动的容器一律让位给原生顺滑滚动（仅保留随动沉浸光感），防止滑选误切或锁死滚动
        if (container) {
            if (axis === 'x' && container.scrollWidth > container.clientWidth + 8) return true;
            if (axis === 'y' && container.scrollHeight > container.clientHeight + 8) return true;
        }
        // 手机/小屏：纵向列表始终禁用滑选以免抢占滚动
        if (isCompactTouchDevice() && axis === 'y') return true;
        return false;
    }, [axis, disabled, glowOnly]);

    const canEnterScrub = useCallback((dx: number, dy: number, _elapsedMs: number, isTouch: boolean) => {
        if (isSwipeDisabledNow()) return false;
        const primary = axis === 'x' ? dx : dy;
        const secondary = axis === 'x' ? dy : dx;
        const minMove = isTouch ? Math.max(thresholdPx, 12) : Math.max(thresholdPx, 6);
        const ratio = isTouch ? 1.15 : 0.85;
        return primary >= minMove && primary >= secondary * ratio;
    }, [axis, isSwipeDisabledNow, thresholdPx]);

    const onPointerDown = useCallback((e: React.PointerEvent<T>) => {
        if (disabled) return;
        if (e.pointerType === 'touch') {
            lastTouchAtRef.current = performance.now();
        }
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (clearSuppressTimerRef.current !== null) {
            window.clearTimeout(clearSuppressTimerRef.current);
            clearSuppressTimerRef.current = null;
        }
        suppressClickRef.current = false;
        updateGlow(e.clientX, e.clientY, 1);
        if (glowOnly) return;
        swipeRef.current = {
            pointerId: e.pointerId,
            pointerType: e.pointerType || 'mouse',
            startX: e.clientX,
            startY: e.clientY,
            active: false,
            lastEl: hitTestItem(e.clientX, e.clientY, false),
            startAt: performance.now(),
        };
    }, [disabled, glowOnly, hitTestItem, updateGlow]);

    const onPointerMove = useCallback((e: React.PointerEvent<T>) => {
        if (e.pointerType === 'touch') {
            lastTouchAtRef.current = performance.now();
        } else if (e.pointerType === 'mouse' && e.buttons === 0 && performance.now() - lastTouchAtRef.current < 650) {
            // 忽略触摸抬手后浏览器补发的兼容 mousemove，防止光感永久卡死常亮
            return;
        }
        const st = swipeRef.current;
        const isPressed = Boolean(st && e.pointerId === st.pointerId) || e.buttons > 0 || e.pointerType === 'touch';
        updateGlow(e.clientX, e.clientY, isPressed ? 1 : 0.78);
        if (glowOnly || !st || disabled || e.pointerId !== st.pointerId) return;

        const dx = Math.abs(e.clientX - st.startX);
        const dy = Math.abs(e.clientY - st.startY);
        if (!st.active) {
            const isTouch = st.pointerType === 'touch' || e.pointerType === 'touch';
            if (!canEnterScrub(dx, dy, performance.now() - st.startAt, isTouch)) return;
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
    }, [canEnterScrub, disabled, glowOnly, hitTestItem, selectItemSafely, setScrubbingAttr, updateGlow]);

    const endSwipe = useCallback((e: React.PointerEvent<T>) => {
        if (e.pointerType === 'touch') {
            lastTouchAtRef.current = performance.now();
        }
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
            hideGlow();
        } else {
            const host = resolveGlowEl();
            if (host) {
                const rect = host.getBoundingClientRect();
                const inside = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
                if (inside) updateGlow(e.clientX, e.clientY, 0.78);
                else hideGlow();
            }
        }
    }, [hideGlow, resolveGlowEl, scheduleClearSuppress, setScrubbingAttr, updateGlow]);

    const onPointerLeave = useCallback(() => {
        if (!swipeRef.current?.active) {
            hideGlow();
        }
    }, [hideGlow]);

    const onClickCapture = useCallback((e: React.MouseEvent<T>) => {
        if (glowOnly || isInternalClickRef.current) return;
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
    }, [glowOnly]);

    // 原生 touch-action 与按需 passive:false 兜底：可滚动容器与 glowOnly 模式保持全 passive:true 不阻塞 120Hz 滚动
    useEffect(() => {
        const el = boundNode ?? containerRef.current;
        if (!el) return;
        if (disabled) {
            hideGlow();
            setScrubbingAttr(false);
            el.style.touchAction = '';
            return;
        }
        if (glowOnly) {
            el.style.touchAction = '';
            let touchTracking = false;
            const onGlowTouchStart = (ev: TouchEvent) => {
                if (ev.touches.length !== 1) return;
                lastTouchAtRef.current = performance.now();
                touchTracking = true;
                const t = ev.touches[0];
                updateGlow(t.clientX, t.clientY, 1);
            };
            const onGlowTouchMove = (ev: TouchEvent) => {
                if (!touchTracking || ev.touches.length !== 1) return;
                lastTouchAtRef.current = performance.now();
                const t = ev.touches[0];
                updateGlow(t.clientX, t.clientY, 1);
            };
            const onGlowTouchEnd = () => {
                lastTouchAtRef.current = performance.now();
                touchTracking = false;
                hideGlow();
            };
            const onGlowScroll = () => {
                if (performance.now() - lastTouchAtRef.current < 1000) hideGlow();
            };
            const onGlowBlur = () => {
                touchTracking = false;
                hideGlow();
            };
            el.addEventListener('touchstart', onGlowTouchStart, { passive: true });
            el.addEventListener('touchmove', onGlowTouchMove, { passive: true });
            el.addEventListener('touchend', onGlowTouchEnd, { passive: true });
            el.addEventListener('touchcancel', onGlowTouchEnd, { passive: true });
            el.addEventListener('scroll', onGlowScroll, { passive: true });
            window.addEventListener('blur', onGlowBlur);
            return () => {
                el.removeEventListener('touchstart', onGlowTouchStart);
                el.removeEventListener('touchmove', onGlowTouchMove);
                el.removeEventListener('touchend', onGlowTouchEnd);
                el.removeEventListener('touchcancel', onGlowTouchEnd);
                el.removeEventListener('scroll', onGlowScroll);
                window.removeEventListener('blur', onGlowBlur);
                hideGlow();
                setScrubbingAttr(false);
            };
        }

        let touchStart: { x: number; y: number; t: number; lastEl: HTMLElement | null } | null = null;
        let currentPassive: boolean | null = null;

        const onTouchStart = (ev: TouchEvent) => {
            if (ev.touches.length !== 1) return;
            lastTouchAtRef.current = performance.now();
            syncTouchAction();
            const t = ev.touches[0];
            touchActiveRef.current = false;
            touchStart = {
                x: t.clientX,
                y: t.clientY,
                t: performance.now(),
                lastEl: hitTestItem(t.clientX, t.clientY, false),
            };
            updateGlow(t.clientX, t.clientY, 1);
        };

        const onTouchMove = (ev: TouchEvent) => {
            if (!touchStart || ev.touches.length !== 1) return;
            lastTouchAtRef.current = performance.now();
            const t = ev.touches[0];
            updateGlow(t.clientX, t.clientY, 1);
            const dx = Math.abs(t.clientX - touchStart.x);
            const dy = Math.abs(t.clientY - touchStart.y);
            if (!touchActiveRef.current) {
                if (!canEnterScrub(dx, dy, performance.now() - touchStart.t, true)) return;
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
            lastTouchAtRef.current = performance.now();
            if (touchActiveRef.current) {
                suppressClickRef.current = true;
                scheduleClearSuppress();
            }
            touchActiveRef.current = false;
            touchStart = null;
            setScrubbingAttr(false);
            hideGlow();
        };

        const bindTouchMove = (passive: boolean) => {
            if (currentPassive === passive) return;
            if (currentPassive !== null) {
                el.removeEventListener('touchmove', onTouchMove);
            }
            currentPassive = passive;
            el.addEventListener('touchmove', onTouchMove, { passive });
        };

        const syncTouchAction = () => {
            const swipeOff = isSwipeDisabledNow();
            el.style.touchAction = swipeOff
                ? (axis === 'x' ? 'pan-x pan-y' : 'pan-y')
                : (axis === 'x' ? 'pan-y' : 'none');
            bindTouchMove(swipeOff);
        };
        syncTouchAction();
        const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(syncTouchAction) : null;
        ro?.observe(el);

        const onWindowBlur = () => {
            hideGlow();
            setScrubbingAttr(false);
        };

        const onScroll = () => {
            if (!swipeRef.current?.active && (touchActiveRef.current || performance.now() - lastTouchAtRef.current < 1000)) {
                hideGlow();
            }
        };

        el.addEventListener('touchstart', onTouchStart, { passive: true });
        el.addEventListener('touchend', onTouchEnd, { passive: true });
        el.addEventListener('touchcancel', onTouchEnd, { passive: true });
        el.addEventListener('scroll', onScroll, { passive: true });
        window.addEventListener('blur', onWindowBlur);

        return () => {
            ro?.disconnect();
            el.removeEventListener('touchstart', onTouchStart);
            if (currentPassive !== null) el.removeEventListener('touchmove', onTouchMove);
            el.removeEventListener('touchend', onTouchEnd);
            el.removeEventListener('touchcancel', onTouchEnd);
            el.removeEventListener('scroll', onScroll);
            window.removeEventListener('blur', onWindowBlur);
            el.style.touchAction = '';
            hideGlow();
            setScrubbingAttr(false);
            if (clearSuppressTimerRef.current !== null) {
                window.clearTimeout(clearSuppressTimerRef.current);
                clearSuppressTimerRef.current = null;
            }
        };
    }, [axis, boundNode, canEnterScrub, disabled, glowOnly, hideGlow, hitTestItem, isSwipeDisabledNow, scheduleClearSuppress, selectItemSafely, setScrubbingAttr, updateGlow]);

    const bindRef = useCallback((node: T | null) => {
        containerRef.current = node;
        setBoundNode(prev => (prev === node ? prev : node));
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
