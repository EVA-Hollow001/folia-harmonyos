import React, { useEffect, useRef, useState } from 'react';
import { selectDisplayCoverUrl, usePlaybackStore } from '../../stores/usePlaybackStore';
import { isOpenHarmonyRuntime } from './OhosHarmonyCastButton';

// 鸿蒙 Electron 预构建 XComponent 窗口表面当前不透明，官方 transparent:true 无法透出桌面。
// 开启「毛玻璃」时，在底层铺设一层零帧率损耗的静态柔焦封面 + 磨砂光学遮罩，
// 直接订阅播放 Store 封面变化并用 160x160 离屏 canvas 模糊一次，避免定时轮询 DOM 与回流。

const readBlurEnabled = (): boolean => {
    try {
        return localStorage.getItem('enable_player_page_native_blur') === 'true';
    } catch {
        return false;
    }
};

const blurImageOnce = (url: string, signal: AbortSignal): Promise<string | null> => new Promise((resolve) => {
    if (signal.aborted) {
        resolve(null);
        return;
    }
    let settled = false;
    const img = new Image();
    let fallbackImg: HTMLImageElement | null = null;
    let timer = 0;
    let fbTimer = 0;
    const cleanup = () => {
        window.clearTimeout(timer);
        window.clearTimeout(fbTimer);
        img.onload = null;
        img.onerror = null;
        if (fallbackImg) {
            fallbackImg.onload = null;
            fallbackImg.onerror = null;
        }
        signal.removeEventListener('abort', onAbort);
    };
    const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
    };
    const onAbort = () => finish(null);
    signal.addEventListener('abort', onAbort, { once: true });

    img.crossOrigin = 'anonymous';
    timer = window.setTimeout(() => finish(null), 5000);
    img.onload = () => {
        try {
            const c = document.createElement('canvas');
            c.width = 160;
            c.height = 160;
            const ctx = c.getContext('2d');
            if (!ctx) {
                finish(url);
                return;
            }
            ctx.filter = 'blur(18px) saturate(1.45)';
            ctx.drawImage(img, -20, -20, 200, 200);
            finish(c.toDataURL('image/jpeg', 0.82));
        } catch {
            // 跨域图片无法导出 canvas，直接回退使用原图 URL + CSS 缩放层
            finish(url);
        }
    };
    img.onerror = () => {
        window.clearTimeout(timer);
        if (signal.aborted) {
            finish(null);
            return;
        }
        // 无 CORS 头封面（如部分 QQ 音乐图床）不带 crossOrigin 验证可加载后走 CSS 模糊层
        fallbackImg = new Image();
        fbTimer = window.setTimeout(() => finish(null), 5000);
        fallbackImg.onload = () => finish(url);
        fallbackImg.onerror = () => finish(null);
        fallbackImg.src = url;
    };
    img.src = url;
});

type OhosBlurBackdropProps = {
    isDaylight: boolean;
};

export const OhosBlurBackdrop: React.FC<OhosBlurBackdropProps> = ({ isDaylight }) => {
    const [enabled, setEnabled] = useState<boolean>(() => readBlurEnabled());
    const [bgDataUrl, setBgDataUrl] = useState<string | null>(null);
    const [isRawImg, setIsRawImg] = useState(false);
    const displayCoverUrl = usePlaybackStore(selectDisplayCoverUrl);
    const lastCoverRef = useRef<string>('');

    useEffect(() => {
        if (!isOpenHarmonyRuntime()) return;
        const sync = () => setEnabled(readBlurEnabled());
        window.addEventListener('storage', sync);
        window.addEventListener('ohos-blur-changed', sync);
        return () => {
            window.removeEventListener('storage', sync);
            window.removeEventListener('ohos-blur-changed', sync);
        };
    }, []);

    useEffect(() => {
        if (!enabled || !isOpenHarmonyRuntime()) return;
        const url = (displayCoverUrl || '').trim();
        if (!url || url === lastCoverRef.current) return;
        const controller = new AbortController();
        void blurImageOnce(url, controller.signal).then((out) => {
            if (!controller.signal.aborted && out) {
                lastCoverRef.current = url;
                setIsRawImg(!out.startsWith('data:'));
                setBgDataUrl(out);
            }
        });
        return () => {
            controller.abort();
        };
    }, [enabled, displayCoverUrl]);

    if (!enabled || !isOpenHarmonyRuntime()) return null;
    if (typeof document !== 'undefined' && document.documentElement.dataset.ohosGlass === 'desktop') return null;

    const fallbackGradient = isDaylight
        ? 'radial-gradient(1100px circle at 18% 12%, rgba(56,189,248,0.34), transparent 62%), radial-gradient(900px circle at 84% 78%, rgba(168,85,247,0.28), transparent 60%), linear-gradient(145deg, #f3f6fc 0%, #e7eef8 52%, #f1f5fb 100%)'
        : 'radial-gradient(1100px circle at 16% 12%, rgba(56,189,248,0.28), transparent 60%), radial-gradient(960px circle at 82% 80%, rgba(139,92,246,0.26), transparent 58%), radial-gradient(760px circle at 52% 48%, rgba(20,184,166,0.16), transparent 62%), linear-gradient(155deg, #131a29 0%, #161425 52%, #101926 100%)';

    const frostedTint = isDaylight
        ? 'linear-gradient(180deg, rgba(255,255,255,0.56) 0%, rgba(244,247,252,0.46) 100%)'
        : 'linear-gradient(180deg, rgba(22,26,38,0.42) 0%, rgba(14,16,24,0.52) 100%)';

    return (
        <div
            data-ohos-blur-backdrop="true"
            aria-hidden="true"
            className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
        >
            <div
                className="absolute inset-0"
                style={{ backgroundImage: fallbackGradient }}
            />
            {bgDataUrl && (
                <img
                    src={bgDataUrl}
                    alt=""
                    className="absolute inset-0 h-full w-full scale-110 object-cover opacity-80 transition-opacity duration-700"
                    style={isRawImg ? { filter: 'blur(36px) saturate(1.35)' } : undefined}
                />
            )}
            <div
                className="absolute inset-0"
                style={{
                    backgroundImage: frostedTint,
                    boxShadow: isDaylight
                        ? 'inset 0 1px 0 rgba(255,255,255,0.75)'
                        : 'inset 0 1px 0 rgba(255,255,255,0.12)',
                }}
            />
        </div>
    );
};

export default OhosBlurBackdrop;
