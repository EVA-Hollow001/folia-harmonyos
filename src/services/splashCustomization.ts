// src/services/splashCustomization.ts
// 双端共用的「自定义开屏」配置读写、图片压缩与实时预览服务。

export type SplashMode = 'default' | 'custom' | 'skip';

export interface SplashCustomization {
    mode: SplashMode;
    title: string;
    subtitle: string;
    bgImage: string;
    bgOpacity: number;
    showLogoBlocks: boolean;
}

export const SPLASH_CUSTOM_STORAGE_KEY = 'folia_splash_custom_v1';

export const DEFAULT_SPLASH_CUSTOMIZATION: SplashCustomization = {
    mode: 'default',
    title: 'Folia',
    subtitle: 'HarmonyOS 定制版',
    bgImage: '',
    bgOpacity: 0.45,
    showLogoBlocks: true,
};

export function readSplashCustomization(): SplashCustomization {
    if (typeof window === 'undefined') return { ...DEFAULT_SPLASH_CUSTOMIZATION };
    try {
        const raw = localStorage.getItem(SPLASH_CUSTOM_STORAGE_KEY);
        if (!raw) return { ...DEFAULT_SPLASH_CUSTOMIZATION };
        const parsed = JSON.parse(raw) as Partial<SplashCustomization>;
        const mode: SplashMode =
            parsed.mode === 'custom' || parsed.mode === 'skip' || parsed.mode === 'default'
                ? parsed.mode
                : 'default';
        const opacity =
            typeof parsed.bgOpacity === 'number' && Number.isFinite(parsed.bgOpacity)
                ? Math.max(0, Math.min(1, parsed.bgOpacity))
                : DEFAULT_SPLASH_CUSTOMIZATION.bgOpacity;
        return {
            mode,
            title: typeof parsed.title === 'string' ? parsed.title : DEFAULT_SPLASH_CUSTOMIZATION.title,
            subtitle: typeof parsed.subtitle === 'string' ? parsed.subtitle : DEFAULT_SPLASH_CUSTOMIZATION.subtitle,
            bgImage: typeof parsed.bgImage === 'string' ? parsed.bgImage : '',
            bgOpacity: opacity,
            showLogoBlocks: typeof parsed.showLogoBlocks === 'boolean' ? parsed.showLogoBlocks : true,
        };
    } catch {
        return { ...DEFAULT_SPLASH_CUSTOMIZATION };
    }
}

export function sanitizeSplashImageUrl(raw: string): string {
    const cleaned = String(raw || '').replace(/[\r\n\0-\x1f\x7f]/g, '').trim();
    if (!cleaned) return '';
    return /^(?:data:image\/|https?:\/\/|blob:)/i.test(cleaned) ? cleaned : '';
}

export function writeSplashCustomization(next: SplashCustomization): boolean {
    if (typeof window === 'undefined') return false;
    try {
        localStorage.setItem(SPLASH_CUSTOM_STORAGE_KEY, JSON.stringify(next));
        return true;
    } catch {
        // 存储空间不足（例如超大 base64 图片）时返回 false 由调用方降级或提示。
        return false;
    }
}

export async function compressImageFileToDataUrl(file: File, maxEdge = 1280, quality = 0.82): Promise<string> {
    const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取图片失败'));
        reader.readAsDataURL(file);
    });
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('解析图片失败'));
        el.src = dataUrl;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    const scale = Math.min(1, maxEdge / Math.max(w, h, 1));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, tw, th);
    ctx.drawImage(img, 0, 0, tw, th);
    return canvas.toDataURL('image/jpeg', quality);
}

/** 2.2s 实时开屏预览（点击任意位置立即关闭）。 */
export function previewSplashOverlay(cfg: SplashCustomization): void {
    if (typeof document === 'undefined') return;
    const existing = document.getElementById('app-splash-preview');
    if (existing) existing.remove();

    const wrap = document.createElement('div');
    wrap.id = 'app-splash-preview';
    wrap.setAttribute('role', 'dialog');
    wrap.style.cssText = [
        'position:fixed',
        'inset:0',
        'z-index:2147483640',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'background:#09090b',
        'overflow:hidden',
        'opacity:0',
        'transition:opacity 240ms ease',
        'cursor:pointer',
        "font-family:'Inter',system-ui,-apple-system,'Segoe UI',sans-serif",
    ].join(';');

    const safeBgUrl = cfg.mode === 'custom' ? sanitizeSplashImageUrl(cfg.bgImage) : '';
    if (safeBgUrl) {
        const bg = document.createElement('div');
        bg.style.position = 'absolute';
        bg.style.inset = '0';
        bg.style.backgroundImage = `url("${safeBgUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}")`;
        bg.style.backgroundSize = 'cover';
        bg.style.backgroundPosition = 'center';
        bg.style.opacity = String(Math.max(0, Math.min(1, cfg.bgOpacity)));
        wrap.appendChild(bg);

        const scrim = document.createElement('div');
        scrim.style.cssText = 'position:absolute;inset:0;background:radial-gradient(circle at center, rgba(9,9,11,0.18), rgba(9,9,11,0.68));';
        wrap.appendChild(scrim);
    }

    const inner = document.createElement('div');
    inner.style.cssText = 'position:relative;z-index:1;display:flex;flex-direction:column;align-items:center;gap:18px;text-align:center;padding:24px;';

    const showBlocks = cfg.mode !== 'custom' || cfg.showLogoBlocks;
    if (showBlocks) {
        const logo = document.createElement('div');
        logo.style.cssText = 'position:relative;width:108px;aspect-ratio:250/340;';
        const pieces: Array<[string, string]> = [
            ['left:0;top:0;width:35.2%;height:45.88%;background:#e3342a;', ''],
            ['left:40%;top:0;width:60%;height:24.71%;background:#f7c918;', ''],
            ['left:0;top:49.41%;width:80%;height:23.53%;background:#1f5bc6;', ''],
            ['left:0;top:76.47%;width:35.2%;height:23.53%;background:#ffffff;', ''],
        ];
        for (const [css] of pieces) {
            const s = document.createElement('span');
            s.style.cssText = `position:absolute;border-radius:5px;${css}`;
            logo.appendChild(s);
        }
        inner.appendChild(logo);
    }

    if (cfg.mode === 'custom') {
        if (cfg.title.trim()) {
            const h = document.createElement('div');
            h.textContent = cfg.title.trim();
            h.style.cssText = 'font-size:32px;font-weight:700;letter-spacing:0.06em;color:#fafafa;text-shadow:0 2px 18px rgba(0,0,0,0.45);';
            inner.appendChild(h);
        }
        if (cfg.subtitle.trim()) {
            const sub = document.createElement('div');
            sub.textContent = cfg.subtitle.trim();
            sub.style.cssText = 'font-size:14px;letter-spacing:0.14em;color:rgba(244,244,245,0.78);text-shadow:0 1px 10px rgba(0,0,0,0.4);';
            inner.appendChild(sub);
        }
    }

    const hint = document.createElement('div');
    hint.textContent = cfg.mode === 'skip' ? '已设为「跳过开屏动画（秒进）」，点击关闭' : '点击任意位置关闭预览';
    hint.style.cssText = 'position:absolute;bottom:28px;left:0;right:0;text-align:center;font-size:12px;color:rgba(255,255,255,0.5);z-index:2;';
    wrap.appendChild(inner);
    wrap.appendChild(hint);

    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        wrap.style.opacity = '0';
        window.setTimeout(() => wrap.remove(), 260);
    };
    wrap.addEventListener('click', close);
    document.body.appendChild(wrap);
    requestAnimationFrame(() => {
        wrap.style.opacity = '1';
    });
    window.setTimeout(close, 2200);
}
