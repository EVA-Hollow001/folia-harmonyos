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
    return Boolean(mobile && mobile.platform === 'openharmony-mobile');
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
            try {
                await mobile.openCastPicker();
                return { ok: true, message: '已拉起系统投播' } as T;
            } catch (err) {
                console.warn('[OhosCast] mobile openCastPicker failed:', err);
                return { ok: false, error: String(err) } as T;
            }
        }
        return { ok: false, error: 'desktop-only harmony action' } as T;
    }
    const srPort = typeof window !== 'undefined'
        ? ((window as unknown as { __ohosSrPort?: number }).__ohosSrPort || 19761)
        : 19761;
    const srToken = typeof window !== 'undefined'
        ? String((window as unknown as { __ohosSrToken?: string }).__ohosSrToken || '')
        : '';
    const resp = await fetch(`http://127.0.0.1:${srPort}/harmony-action?action=${encodeURIComponent(action)}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(srToken ? { 'X-Folia-Sr-Token': srToken } : {}),
        },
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
 * - 平板（CPF-Electron）：单击调用 ohosHarmony.invoke('openCastPicker') 经由 AVCastPickerHelper 拉起系统原生投播卡片，右键打开硬件中心。
 * - 手机（ArkUI Web）：单击调用 foliaMobile.openCastPicker() 经由原生 AVCastPickerHelper.select({ sessionType: 'audio' }) 直接拉起系统投播卡片。
 */
export const OhosHarmonyCastButton: React.FC<OhosHarmonyCastButtonProps> = ({ isDaylight = false, compact = false }) => {
    const [busy, setBusy] = useState(false);
    const busyTimerRef = useRef<number | undefined>(undefined);
    const isMobile = isHarmonyMobileRuntime();

    useEffect(() => () => {
        if (busyTimerRef.current !== undefined) {
            window.clearTimeout(busyTimerRef.current);
            busyTimerRef.current = undefined;
        }
    }, []);

    if (!isOpenHarmonyRuntime()) return null;

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        if (busy) return;
        setBusy(true);
        void invokeOhosHarmony('openCastPicker')
            .catch((err) => {
                console.warn('[OhosCast] openCastPicker failed:', err);
            })
            .finally(() => {
                if (busyTimerRef.current !== undefined) window.clearTimeout(busyTimerRef.current);
                busyTimerRef.current = window.setTimeout(() => {
                    busyTimerRef.current = undefined;
                    setBusy(false);
                }, 320);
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
