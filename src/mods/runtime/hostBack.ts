import { useAppViewStore } from '@/stores/useAppViewStore';
import { useCollectionNavigationStore } from '@/stores/useCollectionNavigationStore';
import { useSearchNavigationStore } from '@/stores/useSearchNavigationStore';
import { closeFoliumHomeTab, useFoliumHomeTabStore } from '../folium/registries/homeTabs';

// src/mods/runtime/hostBack.ts
// `folium.ui.back()` (Folium 1.9): one level back, for a mod that binds a mouse button or a gesture to it.
// Harmonised for HarmonyOS side-swipe back: penetrates ShadowRoot mod pages without getting trapped by
// FoliumHomePage's key stopPropagation, blurs stuck text inputs to retry Escape, falls back to visible
// close/cancel buttons on blocking keyboard windows, and uses a single clean page-back stack.

/** The App's in-app back actions (hooks/useAppNavigation.ts). */
export interface FoliumBackNavigation {
    backFromPlayer: () => void;
    backFromWall: () => void;
    backCollection: () => void;
    closeSearch: () => void;
}

// A mod's home page marks itself too, to keep the wall's keys off it, but it is a page: it steps back below.
const MOD_HOME_PAGE_SELECTOR = '[data-folium-home-page]';
const KEYBOARD_WINDOW_SELECTOR = `[data-folia-keyboard-window="true"]:not(${MOD_HOME_PAGE_SELECTOR})`;

/* The window drawn last: the one over the others. */
const topKeyboardWindow = (): Element | null => {
    const windows = document.querySelectorAll(KEYBOARD_WINDOW_SELECTOR);
    for (let i = windows.length - 1; i >= 0; i -= 1) {
        if (isVisibleElement(windows[i])) return windows[i];
    }
    return null;
};

// The queue wall's own field (components/app/lattice/PosterWall.tsx): its Escape ladder (an open card, the
// card focus, then back) is a handler on this element. The library wall shares the class and listens on the window.
const WALL_FIELD_SELECTOR = '.lattice-field:not(.bravais-field)';

const isTextEntryEl = (el: Element | null): el is HTMLElement => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
};

const isVisibleElement = (el: Element): boolean => {
    if (!(el instanceof HTMLElement)) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
    if (parseFloat(style.opacity || '1') <= 0.02) return false;
    const r = el.getBoundingClientRect();
    // In jsdom (no layout engine), getBoundingClientRect() returns 0x0 for connected visible elements.
    if (r.width === 0 && r.height === 0) {
        return !(el.hidden || el.style.width === '0px' || el.style.height === '0px');
    }
    return r.width > 0 && r.height > 0;
};

const dispatchEscapeEvent = (target: Element): { defaultPrevented: boolean; reachedWindow: boolean } => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true, composed: true });
    let reachedWindow = false;
    const hear = () => { reachedWindow = true; };
    window.addEventListener('keydown', hear);
    try {
        target.dispatchEvent(event);
    } finally {
        window.removeEventListener('keydown', hear);
    }
    return { defaultPrevented: event.defaultPrevented, reachedWindow };
};

/* One Escape on `target`; whether a layer took it: it came back marked, or was stopped before the window. */
const sendEscape = (target: Element): boolean => {
    const res = dispatchEscapeEvent(target);
    return res.defaultPrevented || !res.reachedWindow;
};

const hasOpenShadowDialog = (shadow: ShadowRoot | null | undefined): boolean => {
    if (!shadow) return false;
    return Array.from(shadow.querySelectorAll<HTMLElement>('[role="dialog"], [aria-modal="true"], dialog[open]'))
        .some(el => getComputedStyle(el).display !== 'none');
};

const tryClickWindowCloseButton = (win: Element): boolean => {
    const candidates = win.querySelectorAll<HTMLButtonElement>(
        'button[data-testid*="close"], button[aria-label*="关闭"], button[aria-label*="Close"], button[aria-label*="取消"], button[aria-label*="Cancel"]'
    );
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
        const btn = candidates[i];
        if (!btn.disabled && isVisibleElement(btn)) {
            btn.click();
            return true;
        }
    }
    return false;
};

/*
 * One press of Escape where the user's would land, the focused element; then, when no layer took it and the
 * focus is outside what the pointer is over (the top window, or the wall), once more there. Whether a layer
 * took it.
 */
const pressEscape = (): boolean => {
    const top = topKeyboardWindow();
    const focused = document.activeElement ?? document.body;
    if (!top && useAppViewStore.getState().view === 'home') {
        const modPage = document.querySelector(MOD_HOME_PAGE_SELECTOR);
        if (modPage) {
            // 优先退出全屏（文档全屏或莱茵生命/专辑墙全屏态）
            if (document.fullscreenElement) {
                void document.exitFullscreen?.().catch(() => {});
                return true;
            }
            const entryHost = modPage.querySelector<HTMLElement>('[data-folium-entry]');
            const shadow = entryHost?.shadowRoot;
            const shadowActive = shadow?.activeElement as Element | null | undefined;
            const shadowTarget = shadow
                ? (shadowActive ?? shadow.firstElementChild)
                : entryHost;
            if (document.documentElement.classList.contains('ohos-rhinelab-fs')) {
                dispatchEscapeEvent(shadowTarget ?? document.body);
                return true;
            }
            const hasOpenAwLayer = (sr: ShadowRoot | null | undefined): boolean => Boolean(
                sr && Array.from(sr.querySelectorAll<HTMLElement>('.aw-page, .awu-page.awu-open, .awu-popover.awu-open, .awu-search-bar.awu-open'))
                    .some(el => getComputedStyle(el).display !== 'none'),
            );
            const hadAwFs = Boolean(shadow?.querySelector('.aw-root.aw-fs, .awu-root.awu-fs'));
            const hadAwDetail = hasOpenAwLayer(shadow);
            const hadShadowDialog = hasOpenShadowDialog(shadow);
            if (shadowTarget) {
                const res = dispatchEscapeEvent(shadowTarget);
                const stillHasAwFs = Boolean(shadow?.querySelector('.aw-root.aw-fs, .awu-root.awu-fs'));
                const stillHasAwDetail = hasOpenAwLayer(shadow);
                const stillHasShadowDialog = hasOpenShadowDialog(shadow);
                // 仅当模组实际消费（preventDefault）或真正关闭了自身子层时视为已处理，绝不让未关闭的层锁死返回
                if (
                    res.defaultPrevented
                    || (hadAwDetail && !stillHasAwDetail)
                    || (hadAwFs && !stillHasAwFs)
                    || (hadShadowDialog && !stillHasShadowDialog)
                ) {
                    return true;
                }
                if (isTextEntryEl(shadowActive ?? null)) {
                    (shadowActive as HTMLElement).blur();
                    const retryTarget = shadow?.firstElementChild ?? entryHost;
                    if (retryTarget) {
                        const retryRes = dispatchEscapeEvent(retryTarget);
                        const afterDetail = hasOpenAwLayer(shadow);
                        const afterFs = Boolean(shadow?.querySelector('.aw-root.aw-fs, .awu-root.awu-fs'));
                        const afterDialog = hasOpenShadowDialog(shadow);
                        if (
                            retryRes.defaultPrevented
                            || (hadAwDetail && !afterDetail)
                            || (hadAwFs && !afterFs)
                            || (hadShadowDialog && !afterDialog)
                        ) {
                            return true;
                        }
                    }
                }
            }
            return false;
        }
    }
    if (sendEscape(focused)) return true;
    // 移动端输入框持焦时先收起软键盘/失焦，不连带关闭页面
    if (isTextEntryEl(focused)) {
        focused.blur();
        if (typeof window !== 'undefined' && (window as unknown as { foliaMobile?: { platform?: string } }).foliaMobile?.platform === 'openharmony-mobile') {
            return true;
        }
    }
    const surface = top ?? (useAppViewStore.getState().view === 'lattice' ? document.querySelector(WALL_FIELD_SELECTOR) : null);
    if (surface && !surface.contains(focused) && sendEscape(surface)) return true;
    if (top !== null) {
        if (tryClickWindowCloseButton(top)) return true;
        return true;
    }
    return false;
};

/* The page on screen steps back, as its own back button does; false on the home page with nothing open. */
const stepPageBack = (navigation: FoliumBackNavigation): boolean => {
    const view = useAppViewStore.getState();
    if (view.isPanelOpen) {
        view.setIsPanelOpen(false);
        return true;
    }
    if (view.view === 'player') {
        navigation.backFromPlayer();
        return true;
    }
    if (view.view === 'lattice') {
        navigation.backFromWall();
        return true;
    }
    if (useFoliumHomeTabStore.getState().activeId !== null) {
        closeFoliumHomeTab();
        return true;
    }
    if (useCollectionNavigationStore.getState().snapshot) {
        navigation.backCollection();
        return true;
    }
    if (useSearchNavigationStore.getState().isSearchOpen) {
        navigation.closeSearch();
        return true;
    }
    return false;
};

// A mod that calls back() from its own Escape handler would be called again by the key this sends.
let stepping = false;

/** Steps one level back; whether the host took it. */
export const stepFoliumHostBack = (navigation: FoliumBackNavigation): boolean => {
    if (stepping) return false;
    stepping = true;
    try {
        return pressEscape() || stepPageBack(navigation);
    } finally {
        stepping = false;
    }
};
