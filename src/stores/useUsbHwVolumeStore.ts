import { create } from 'zustand';

// src/stores/useUsbHwVolumeStore.ts
// 鸿蒙 USB DAC 真硬件音量（UAC2 Feature Unit SET_CUR）实时状态与直控同步工具。
// 当系统独占已接管 AudioControl (Interface 0) 且声卡具备 Feature Unit 时，
// 允许在保持比特完美的前提下直接解锁 Folia 音量滑块、命令面板与快捷键，
// 将线性 0..100 音量实时 1:1 写入 DAC 芯片与屏幕（如乐彼 W2 0..100）。

export interface UsbHwVolumeStatus {
    active: boolean;
    acClaimed: boolean;
    directModeEnabled: boolean;
    deviceName: string;
    volCurDb: number | null;
}

interface UsbHwVolumeState extends UsbHwVolumeStatus {
    setUsbHwStatus: (partial: Partial<UsbHwVolumeStatus>) => void;
}

export const useUsbHwVolumeStore = create<UsbHwVolumeState>((set) => ({
    active: false,
    acClaimed: false,
    directModeEnabled: false,
    deviceName: '',
    volCurDb: null,
    setUsbHwStatus: (partial) => set((prev) => {
        const nextAcClaimed = partial.acClaimed ?? prev.acClaimed;
        const nextDirect = partial.directModeEnabled ?? prev.directModeEnabled;
        const nextActive = partial.active ?? prev.active;
        const nextDev = partial.deviceName ?? prev.deviceName;
        const nextDb = partial.volCurDb !== undefined ? partial.volCurDb : prev.volCurDb;
        if (
            nextActive === prev.active
            && nextAcClaimed === prev.acClaimed
            && nextDirect === prev.directModeEnabled
            && nextDev === prev.deviceName
            && nextDb === prev.volCurDb
        ) {
            return prev;
        }
        return {
            active: nextActive,
            acClaimed: nextAcClaimed,
            directModeEnabled: nextDirect,
            deviceName: nextDev,
            volCurDb: nextDb,
        };
    }),
}));

export const invokeOhosUsbDac = async <T,>(action: string, payload?: Record<string, unknown>): Promise<T | null> => {
    if (typeof window === 'undefined') return null;
    const win = window as unknown as {
        electron?: { ohosHarmony?: { invoke?: (a: string, p?: Record<string, unknown>) => Promise<T> } };
        foliaMobile?: { platform?: string; usbDacInvoke?: (a: string, p?: Record<string, unknown>) => Promise<T> };
    };
    const desktopFn = win.electron?.ohosHarmony?.invoke;
    if (desktopFn) {
        try { return await desktopFn(action, payload); } catch { return null; }
    }
    const mobileFn = win.foliaMobile?.platform === 'openharmony-mobile' ? win.foliaMobile.usbDacInvoke : undefined;
    if (mobileFn) {
        try { return await mobileFn(action, payload); } catch { return null; }
    }
    return null;
};

export const isOhosUsbDacHost = (): boolean => {
    if (typeof window === 'undefined') return false;
    const win = window as unknown as {
        electron?: { ohosHarmony?: { invoke?: unknown } };
        foliaMobile?: { platform?: string; usbDacInvoke?: unknown };
    };
    return Boolean(
        win.electron?.ohosHarmony?.invoke
        || (win.foliaMobile?.platform === 'openharmony-mobile' && win.foliaMobile?.usbDacInvoke),
    );
};

export const syncUsbHardwareVolumeNow = async (volume01: number, muted: boolean): Promise<boolean> => {
    const pct = Math.max(0, Math.min(100, Math.round((Number.isFinite(volume01) ? volume01 : 1) * 100)));
    const res = await invokeOhosUsbDac<{ ok?: boolean }>('usbDacSetHardwareVolume', {
        percent: pct,
        muted: Boolean(muted),
    });
    return Boolean(res && res.ok);
};
