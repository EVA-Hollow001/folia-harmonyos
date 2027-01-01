import React, { useEffect, useRef, useState } from 'react';
import { isOpenHarmonyRuntime } from './OhosHarmonyCastButton';

// 鸿蒙 Electron 预构建 XComponent 窗口表面当前不透明，官方 transparent:true 无法透出桌面。
// 开启「毛玻璃」时，在底层铺设一层零帧率损耗的静态柔焦封面 + 磨砂光学遮罩，
// 仅在切歌或封面变化时用 160x160 离屏 canvas 模糊一次，绝不对动画层挂实时 filter:blur。

const readBlurEnabled = (): boolean => {
    try {
        return localStorage.getItem('enable_player_page_native_blur') === 'true';
    } catch {
        return false;
    }
};

const pickCoverUrlFromDom = (): string => {
    try {
        const art = navigator.mediaSession?.metadata?.artwork;
        if (art && art.length) {
            for (const item of art) {
                if (item?.src && /^https?:\/\//i.test(item.src)) return item.src;
            }
        }
        let best = '';
        let bestArea = 0;
        const imgs = document.querySelectorAll('img');
        for (const im of imgs) {
            const src = im.getAttribute('data-xeg-orig') || im.currentSrc || im.src || '';
            if (!/^https?:\/\//i.test(src) || src.includes('127.0.0.1')) continue;
            const r = im.getBoundingClientRect();
            const area = r.width * r.height;
            if (r.width >= 90 && r.height >= 90 && area > bestArea) {
                bestArea = area;
                best = src;
            }
        }
        return best;
    } catch {
        return '';
    }
};

const blurImageOnce = (url: string): Promise<string | null> => new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = window.setTimeout(() => resolve(null), 5000);
    img.onload = () => {
        window.clearTimeout(timer);
        try {
            const c = document.createElement('canvas');
            c.width = 160;
            c.height = 160;
            const ctx = c.getContext('2d');
            if (!ctx) { resolve(url); return; }
            ctx.filter = 'blur(18px) saturate(1.45)';
            ctx.drawImage(img, -20, -20, 200, 200);
            resolve(c.toDataURL('image/jpeg', 0.82));
        } catch {
            // 跨域图片无法导出 canvas，直接回退使用原图 URL + CSS 缩放层
            resolve(url);
        }
    };
    img.onerror = () => {
        window.clearTimeout(timer);
        // 无 CORS 头封面（如部分 QQ 音乐图床）不带 crossOrigin 验证可加载后走 CSS 模糊层
        const fallbackImg = new Image();
        const fbTimer = window.setTimeout(() => resolve(null), 5000);
        fallbackImg.onload = () => {
            window.clearTimeout(fbTimer);
            resolve(url);
        };
        fallbackImg.onerror = () => {
            window.clearTimeout(fbTimer);
            resolve(null);
        };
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
    const lastCoverRef = useRef<string>('');
    const inFlightUrlRef = useRef<string>('');
    const localCoverFailCountRef = useRef<number>(0);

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
        let cancelled = false;
        const hasDesktopElectron = typeof window !== 'undefined' && Boolean((window as { electron?: unknown }).electron);

        const refreshCover = async () => {
            let url = pickCoverUrlFromDom();
            if (!url && hasDesktopElectron && localCoverFailCountRef.current < 2) {
                try {
                    const srPort = (window as unknown as { __ohosSrPort?: number }).__ohosSrPort || 19761;
                    const resp = await fetch(`http://127.0.0.1:${srPort}/cover-url`);
                    if (resp.ok) {
                        const data = await resp.json() as { url?: string };
                        if (data?.url) {
                            url = data.url;
                            localCoverFailCountRef.current = 0;
                        }
                    } else {
                        localCoverFailCountRef.current += 1;
                    }
                } catch {
                    localCoverFailCountRef.current += 1;
                }
            }
            if (!url || url === lastCoverRef.current || url === inFlightUrlRef.current || cancelled) return;
            inFlightUrlRef.current = url;
            const out = await blurImageOnce(url);
            if (inFlightUrlRef.current === url) inFlightUrlRef.current = '';
            if (!cancelled && out) {
                lastCoverRef.current = url;
                setIsRawImg(!out.startsWith('data:'));
                setBgDataUrl(out);
            }
        };

        void refreshCover();
        const timer = window.setInterval(() => { void refreshCover(); }, 3500);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
        };
    }, [enabled]);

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
