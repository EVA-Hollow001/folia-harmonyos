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
    if (mobile && action === 'openCastPicker' && typeof mobile.openCastPicker === 'function') {
        await mobile.openCastPicker();
        return { ok: true, message: '已拉起系统投播' } as T;
    }
    const resp = await fetch(`http://127.0.0.1:19761/harmony-action?action=${encodeURIComponent(action)}`, {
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

        const measure = () => {
            const btn = btnRef.current;
            if (!btn || document.hidden) {
                pushAnchor({ visible: false, x: 0, y: 0, width: 0, height: 0 });
                return;
            }
            const rect = btn.getBoundingClientRect();
            const vw = window.innerWidth || 0;
            const vh = window.innerHeight || 0;
            const inViewport = rect.width > 0 && rect.height > 0
                && rect.right > 0 && rect.bottom > 0
                && rect.left < vw && rect.top < vh;
            if (!inViewport) {
                pushAnchor({ visible: false, x: 0, y: 0, width: 0, height: 0 });
                return;
            }
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            const topEl = document.elementFromPoint(cx, cy);
            const unoccluded = !!topEl && (btn === topEl || btn.contains(topEl));
            if (!unoccluded) {
                pushAnchor({ visible: false, x: 0, y: 0, width: 0, height: 0 });
                return;
            }
            pushAnchor({
                visible: true,
                x: Math.round(rect.left),
                y: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
            });
        };

        measure();
        const timer = window.setInterval(measure, 300);
        window.addEventListener('resize', measure);
        window.addEventListener('scroll', measure, true);
        document.addEventListener('visibilitychange', measure);
        return () => {
            window.clearInterval(timer);
            window.removeEventListener('resize', measure);
            window.removeEventListener('scroll', measure, true);
            document.removeEventListener('visibilitychange', measure);
            void mobile.setCastAnchor?.({ visible: false, x: 0, y: 0, width: 0, height: 0 });
        };
    }, [isMobile]);

    if (!isOpenHarmonyRuntime()) return null;

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        if (isMobile) return;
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
