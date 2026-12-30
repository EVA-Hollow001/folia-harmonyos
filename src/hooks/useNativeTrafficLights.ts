import { useEffect, useState } from 'react';

// Whether this window was built with the macOS traffic lights (`titleBarStyle: 'hidden'`).
// The setting is read when the window is created, so until the next start the window and the
// setting can disagree; the titlebar follows the window, or it would lose its only close button.

let known: boolean | null = null;
let pending: Promise<boolean> | null = null;

const askWindow = (): Promise<boolean> => {
    pending ??= (window.electron?.hasNativeTrafficLights() ?? Promise.resolve(false))
        .then(value => value, () => false)
        .then((value) => {
            known = value;
            return value;
        });
    return pending;
};

// 三态：null 表示还没问过窗口（首帧）。调用方在 null 时不要画自绘的窗口按钮：
// 窗口可能本来就带着系统红绿灯，先画出来会和系统按钮撞成两个关闭键。
export const useNativeTrafficLights = (): boolean | null => {
    const [active, setActive] = useState<boolean | null>(known);

    useEffect(() => {
        if (known !== null) return;
        let mounted = true;
        void askWindow().then((value) => {
            if (mounted) setActive(value);
        });
        return () => {
            mounted = false;
        };
    }, []);

    return active;
};
