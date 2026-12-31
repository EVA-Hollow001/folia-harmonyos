// src/mods/runtime/foliumPanelMotion.ts
// 统一的 Folia 原生插件面板「音源级」转场动画引擎与场景类插件豁免规则。
// 复刻 LoginWindow + LoginDone + Sheet 的完整转场体验：
// 点击原点飞出展开 + 径向圆形光环揭幕（clip-path: circle + radial-gradient 柔光环）+ 顶角主题光晕底衬 + 穿透放大淡出。
// 显式豁免 3D 专辑墙、莱茵生命、动态壁纸、粒子等全屏场景插件，避免影响 WebGL / 3D 坐标与画质。

export const FOLIA_PANEL_EASE = [0.22, 1, 0.36, 1] as const;

export const FOLIA_PANEL_ENTER = {
    initial: { opacity: 0, y: 12, scale: 0.985 },
    animate: { opacity: 1, y: 0, scale: 1 },
    exit: { opacity: 0, scale: 1.045 },
} as const;

export const FOLIA_PANEL_TAB_ENTER = {
    initial: { opacity: 0, y: 8, scale: 0.992 },
    animate: { opacity: 1, y: 0, scale: 1 },
    exit: { opacity: 0, scale: 1.03 },
} as const;

export const FOLIA_SCENE_FADE = {
    initial: { opacity: 0 },
    animate: { opacity: 1 },
    exit: { opacity: 0 },
} as const;

export interface FoliumTriggerOrigin {
    x: number;
    y: number;
    width: number;
    height: number;
    timestamp: number;
}

const SCENE_MOD_IDS = new Set([
    'album-wall-folia',
    'folia-rhinelab',
    'folia-wallpaper-enhanced',
    'particles3d',
    'molten-iron-fireworks',
    'sample-aurora-visualizer',
    'sonic-bg',
]);

const SCENE_KEYWORDS = [
    'album-wall',
    'rhinelab',
    'rhine-lab',
    'wallpaper',
    'scene-3d',
    'particles3d',
    'firework',
    'aurora',
    'sonic-bg',
] as const;

/** 判断模组或入口是否属于全屏场景类插件（豁免缩放/位移/径向揭幕动画）。 */
export const isFoliumSceneMod = (modId?: string | null, entryId?: string | null): boolean => {
    const id = (modId ?? '').trim().toLowerCase();
    if (id && SCENE_MOD_IDS.has(id)) return true;
    const entry = (entryId ?? '').trim().toLowerCase();
    return SCENE_KEYWORDS.some((kw) => id.includes(kw) || entry.includes(kw));
};

const isSceneElement = (el: HTMLElement): boolean => {
    const cls = typeof el.className === 'string' ? el.className : '';
    const sig = `${el.id} ${cls} ${el.dataset.foliumOwner ?? ''} ${el.dataset.foliumEntry ?? ''}`.toLowerCase();
    return SCENE_KEYWORDS.some((kw) => sig.includes(kw));
};

const isReducedMotion = (): boolean => {
    try {
        return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    } catch {
        return false;
    }
};

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

let lastOrigin: FoliumTriggerOrigin | null = null;
let trackerRefCount = 0;
let trackerCleanup: (() => void) | null = null;

const captureOriginFromEvent = (event: Event) => {
    const mouseEvent = event as MouseEvent | PointerEvent;
    let x = typeof mouseEvent.clientX === 'number' ? mouseEvent.clientX : window.innerWidth / 2;
    let y = typeof mouseEvent.clientY === 'number' ? mouseEvent.clientY : window.innerHeight / 2;
    let width = 40;
    let height = 40;

    if (event.target instanceof Element) {
        const trigger = event.target.closest(
            'button, a, [role="button"], [role="tab"], [data-home-group], [data-home-extra-tab], [data-folium-nav-item]',
        ) ?? event.target;
        const rect = trigger.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            x = rect.left + rect.width / 2;
            y = rect.top + rect.height / 2;
            width = rect.width;
            height = rect.height;
        }
    }

    lastOrigin = { x, y, width, height, timestamp: performance.now() };
};

/** 安装全局点击原点追踪器（引用计数，安全复用）。 */
export function installFoliumPointerOriginTracker(): () => void {
    if (typeof window === 'undefined') return () => {};
    trackerRefCount += 1;
    if (trackerRefCount === 1) {
        window.addEventListener('pointerdown', captureOriginFromEvent, { capture: true, passive: true });
        window.addEventListener('click', captureOriginFromEvent, { capture: true, passive: true });
        trackerCleanup = () => {
            window.removeEventListener('pointerdown', captureOriginFromEvent, { capture: true });
            window.removeEventListener('click', captureOriginFromEvent, { capture: true });
        };
    }
    let released = false;
    return () => {
        if (released) return;
        released = true;
        trackerRefCount = Math.max(0, trackerRefCount - 1);
        if (trackerRefCount === 0 && trackerCleanup) {
            trackerCleanup();
            trackerCleanup = null;
        }
    };
}

/** 读取最近的点击触发原点；超时或缺失时回退窗口中心。 */
export function getFoliumTriggerOrigin(maxAgeMs = 1500): FoliumTriggerOrigin {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (
        lastOrigin
        && now - lastOrigin.timestamp <= maxAgeMs
        && Number.isFinite(lastOrigin.x)
        && Number.isFinite(lastOrigin.y)
    ) {
        return lastOrigin;
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    return { x: vw / 2, y: vh / 2, width: 40, height: 40, timestamp: now };
}

/** 复刻 LoginWindow.tsx：计算面板从触发原点飞出时的初始偏移量。 */
export function computeOriginOffset(
    origin: FoliumTriggerOrigin,
    targetRect: { left: number; top: number; width: number; height: number },
    factor = 0.28,
    maxPx = 160,
): { dx: number; dy: number } {
    const centerX = targetRect.left + targetRect.width / 2;
    const centerY = targetRect.top + targetRect.height / 2;
    return {
        dx: clamp(Math.round((origin.x - centerX) * factor), -maxPx, maxPx),
        dy: clamp(Math.round((origin.y - centerY) * factor), -maxPx, maxPx),
    };
}

/** 复刻 LoginDone.tsx：计算从触发点扩散至覆盖整个视口所需的径向半径。 */
export function computeRadialReach(ox: number, oy: number, vw: number, vh: number): number {
    return Math.hypot(Math.max(ox, vw - ox), Math.max(oy, vh - oy)) + 20;
}

/** 播放音源 LoginDone 同款径向柔光环揭幕覆盖层（WAAPI，结束后自动销毁，零常驻 DOM）。 */
export function playSourceStyleRevealOverlay(origin: FoliumTriggerOrigin, accentColor?: string | null): void {
    if (typeof document === 'undefined' || !document.body || isReducedMotion()) return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const reach = computeRadialReach(origin.x, origin.y, vw, vh);
    const size = Math.max(320, reach * 2);
    const tone = (accentColor && accentColor.trim()) || 'rgba(120, 180, 255, 0.9)';

    const overlay = document.createElement('div');
    overlay.setAttribute('data-folia-source-reveal-ring', '1');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9995;pointer-events:none;overflow:hidden;';

    const ring = document.createElement('div');
    ring.style.cssText = [
        'position:absolute',
        `left:${origin.x - size / 2}px`,
        `top:${origin.y - size / 2}px`,
        `width:${size}px`,
        `height:${size}px`,
        'border-radius:50%',
        `background:radial-gradient(circle, transparent 58%, color-mix(in srgb, ${tone} 32%, transparent) 66%, rgba(255,255,255,0.42) 70%, transparent 76%)`,
        'transform-origin:50% 50%',
        'will-change:transform,opacity',
    ].join(';');
    overlay.appendChild(ring);
    document.body.appendChild(overlay);

    let removed = false;
    const cleanup = () => {
        if (removed) return;
        removed = true;
        overlay.remove();
    };
    const safetyTimer = window.setTimeout(cleanup, 650);

    if (typeof ring.animate === 'function') {
        const anim = ring.animate([
            { transform: 'scale(0.08)', opacity: 0 },
            { transform: 'scale(0.42)', opacity: 0.85, offset: 0.35 },
            { transform: 'scale(1.06)', opacity: 0 },
        ], {
            duration: 480,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'none',
        });
        anim.onfinish = () => {
            window.clearTimeout(safetyTimer);
            cleanup();
        };
        anim.oncancel = () => {
            window.clearTimeout(safetyTimer);
            cleanup();
        };
    } else {
        window.clearTimeout(safetyTimer);
        cleanup();
    }
}

/** 对整页插件容器执行音源同款径向圆形揭幕动画（fill: 'none'，结束后不锁死 clipPath/transform）。 */
export function animateSourcePageReveal(el: HTMLElement | null, origin: FoliumTriggerOrigin): void {
    if (!el || isReducedMotion() || typeof el.animate !== 'function') return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const ox = clamp(origin.x, 0, vw);
    const oy = clamp(origin.y, 0, vh);
    const reach = computeRadialReach(ox, oy, vw, vh);
    const { dx, dy } = computeOriginOffset(origin, { left: 0, top: 0, width: vw, height: vh }, 0.08, 72);

    el.setAttribute('data-folia-source-transition', 'active');
    const anim = el.animate([
        {
            opacity: 0.72,
            transform: `translate3d(${dx}px, ${dy}px, 0) scale(0.965)`,
            clipPath: `circle(24px at ${ox}px ${oy}px)`,
        },
        {
            opacity: 1,
            transform: 'translate3d(0, 0, 0) scale(1)',
            clipPath: `circle(${reach}px at ${ox}px ${oy}px)`,
        },
    ], {
        duration: 460,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'none',
    });
    const finish = () => {
        el.setAttribute('data-folia-source-transition', 'done');
    };
    anim.onfinish = finish;
    anim.oncancel = finish;
}

/** 对浮层插件面板执行与 Bravais 缝翻牌一致的 3D 翻牌飞入动画（fill: 'none'，不锁死 transform）。 */
export function animateSourcePanelFromOrigin(el: HTMLElement | null, origin: FoliumTriggerOrigin): void {
    if (!el || isReducedMotion() || typeof el.animate !== 'function') return;
    const computedTransform = window.getComputedStyle(el).transform;
    if (computedTransform && computedTransform !== 'none') {
        // 已有固有定位 transform（如 translate(-50%, -50%)），降级为纯淡入以免瞬移
        el.setAttribute('data-folia-source-panel', 'in');
        el.animate([{ opacity: 0 }, { opacity: 1 }], {
            duration: 220,
            easing: 'ease-out',
            fill: 'none',
        });
        return;
    }
    const rect = el.getBoundingClientRect();
    const { dx, dy } = computeOriginOffset(origin, rect, 0.22, 120);
    el.setAttribute('data-folia-source-panel', 'in');
    el.animate([
        { opacity: 0, transform: `perspective(1400px) rotateY(-14deg) translate3d(${dx}px, ${dy}px, 0) scale(0.95)` },
        { opacity: 1, transform: 'perspective(1400px) rotateY(0deg) translate3d(0, 0, 0) scale(1)' },
    ], {
        duration: 300,
        easing: 'cubic-bezier(0.2, 0.7, 0.25, 1)',
        fill: 'none',
    });
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'AUDIO', 'VIDEO', 'TEMPLATE', 'NOSCRIPT', 'META']);

const shouldSkipBodyNode = (el: HTMLElement): boolean => {
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.id === 'root' || el.id === 'app-splash' || el.id === 'app-splash-preview' || el.id.startsWith('ohos-')) return true;
    if (
        el.dataset.foliaSourcePanel
        || el.dataset.foliaSourceRevealRing
        || el.dataset.foliaHostPortal
        || el.dataset.foliaSheet
        || el.dataset.foliaKeyboardWindow
        || el.dataset.foliaOverlay
        || el.dataset.ohosBlurBackdrop
        || el.hasAttribute('data-radix-popper-content-wrapper')
        || el.hasAttribute('data-floating-ui-portal')
    ) return true;
    const role = el.getAttribute('role');
    if (role === 'tooltip' || role === 'menu' || role === 'listbox' || role === 'alertdialog') return true;
    if (el.querySelector('[data-folia-sheet], [data-folia-host-portal], [data-radix-popper-content-wrapper], [data-floating-ui-portal]')) return true;
    if (isSceneElement(el)) return true;
    return false;
};

/** 监听挂在 document.body 上的社区插件浮层弹窗，自动补齐音源同款飞出 + 光环揭幕转场。 */
export function installFoliumBodyOverlayMotion(): () => void {
    if (typeof document === 'undefined' || !document.body || typeof MutationObserver === 'undefined') {
        return () => {};
    }
    const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            for (const added of mutation.addedNodes) {
                if (!(added instanceof HTMLElement)) continue;
                if (shouldSkipBodyNode(added)) continue;
                const origin = getFoliumTriggerOrigin();
                window.requestAnimationFrame(() => {
                    if (!added.isConnected || shouldSkipBodyNode(added)) return;
                    const style = window.getComputedStyle(added);
                    if (style.position !== 'fixed' && style.position !== 'absolute') return;
                    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return;
                    const rect = added.getBoundingClientRect();
                    const vw = window.innerWidth || 1280;
                    const vh = window.innerHeight || 800;

                    if (rect.width >= vw * 0.85 && rect.height >= vh * 0.85) {
                        // 全屏遮罩 + 居中弹窗卡片结构
                        let card: HTMLElement | null = null;
                        for (const child of Array.from(added.children)) {
                            if (!(child instanceof HTMLElement)) continue;
                            const cr = child.getBoundingClientRect();
                            if (cr.width >= 200 && cr.height >= 120 && !(cr.width >= vw * 0.9 && cr.height >= vh * 0.9)) {
                                card = child;
                                break;
                            }
                        }
                        if (!card) return;
                        added.setAttribute('data-folia-source-panel', '1');
                        if (!isReducedMotion() && typeof added.animate === 'function') {
                            added.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out', fill: 'none' });
                        }
                        animateSourcePanelFromOrigin(card, origin);
                    } else if (rect.width >= 220 && rect.height >= 140) {
                        added.setAttribute('data-folia-source-panel', '1');
                        animateSourcePanelFromOrigin(added, origin);
                    }
                });
            }
        }
    });
    observer.observe(document.body, { childList: true });
    return () => observer.disconnect();
}

/** 注入非场景插件 ShadowRoot 内的原生 Folia 进场动画关键帧（对齐 Bravais 缝 3D 翻牌曲线）。 */
export const FOLIA_NATIVE_PANEL_SHADOW_CSS = `
@keyframes foliaNativePanelIn {
    from {
        opacity: 0;
        transform: perspective(1400px) rotateY(-10deg) translate3d(var(--folia-from-x, 0px), var(--folia-from-y, 12px), 0) scale(0.96);
    }
    to {
        opacity: 1;
        transform: perspective(1400px) rotateY(0deg) translate3d(0, 0, 0) scale(1);
    }
}
@keyframes foliaNativePanelChildIn {
    from {
        opacity: 0;
        transform: perspective(1400px) rotateY(-14deg) translate3d(var(--folia-child-from-x, 0px), var(--folia-child-from-y, 12px), 0) scale(0.94);
    }
    to {
        opacity: 1;
        transform: perspective(1400px) rotateY(0deg) translate3d(0, 0, 0) scale(1);
    }
}
[data-folia-panel-animate="in"] {
    animation: foliaNativePanelIn 0.30s cubic-bezier(0.2, 0.7, 0.25, 1) both;
}
[data-folia-panel-child-animate="in"] {
    animation: foliaNativePanelChildIn 0.28s cubic-bezier(0.2, 0.7, 0.25, 1) both;
}
@media (prefers-reduced-motion: reduce) {
    [data-folia-panel-animate="in"],
    [data-folia-panel-child-animate="in"] {
        animation: none !important;
    }
}
`;
