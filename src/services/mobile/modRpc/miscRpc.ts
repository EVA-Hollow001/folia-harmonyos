// src/services/mobile/modRpc/miscRpc.ts
// 鸿蒙移动端其余桌面模组 RPC 兼容适配层（ohos-hw-center、lx-music-source 及桌面专属安全兜底）

import { readModState, writeModState } from './rpcBus';

interface MobileHwBridge {
    getNativeCapabilities?: () => Promise<{ mpvLoaded: boolean; mnnLoaded: boolean; mnnIsa: string }>;
    mnnStatus?: () => Promise<Record<string, unknown>>;
    usbDacInvoke?: (action: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

const getBridge = (): MobileHwBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileHwBridge }).foliaMobile
        : undefined
);

export async function handleOhosHwCenterRpc(name: string, args: unknown[]): Promise<unknown> {
    const api = getBridge();
    if (name === 'hw.getState') {
        const caps = await api?.getNativeCapabilities?.().catch(() => null);
        const usb = await api?.usbDacInvoke?.('usbDacList', {}).catch(() => null);
        const mnn = await api?.mnnStatus?.().catch(() => null);
        return {
            ok: true,
            platform: 'openharmony-mobile',
            capabilities: caps || { mpvLoaded: false, mnnLoaded: false, mnnIsa: 'fallback' },
            usb,
            mnn,
        };
    }
    if (name === 'hw.action') {
        const req = (args[0] && typeof args[0] === 'object') ? (args[0] as { action?: string; payload?: Record<string, unknown> }) : {};
        if (req.action && req.action.startsWith('usbDac')) {
            return (await api?.usbDacInvoke?.(req.action, req.payload || {})) ?? { ok: false };
        }
        return { ok: true };
    }
    return { ok: true };
}

export async function handleLxSourceRpc(name: string, args: unknown[]): Promise<unknown> {
    const modId = 'lx-music-source';
    if (name === 'lx.status') {
        return {
            ready: true,
            mobileBuiltin: true,
            note: '手机端已内置免后端洛雪音源（支持导入 JS 脚本与批量导入）',
            options: await readModState(modId, 'options', {}),
        };
    }
    if (name === 'lx.setOptions') {
        await writeModState(modId, 'options', args[0] ?? {});
        return { ok: true };
    }
    if (name === 'lx.reload' || name === 'lx.clearCache' || name === 'lx.invalidate') {
        return { ok: true };
    }
    if (name === 'lx.resolve' || name === 'lx.prefetch') {
        return { ok: false, error: '请使用设置 -> 音源 中的移动端内置洛雪音源导入脚本播放' };
    }
    return { ok: true };
}

export async function handleLxProRpc(name: string, args: unknown[]): Promise<unknown> {
    if (name === 'state' || name === 'list') {
        let scripts: Array<{ id: string; name: string; version?: string; author?: string; enabled?: boolean }> = [];
        try {
            const raw = localStorage.getItem('folia_mobile_lx_scripts_v2');
            if (raw) {
                const parsed = JSON.parse(raw) as unknown;
                const list = Array.isArray(parsed) ? parsed : [];
                scripts = list
                    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
                    .map((item) => ({
                        id: String(item.id ?? ''),
                        name: String(item.name ?? item.id ?? 'LX Script'),
                        version: item.version ? String(item.version) : undefined,
                        author: item.author ? String(item.author) : undefined,
                        enabled: item.enabled !== false,
                    }));
            }
        } catch {
            scripts = [];
        }
        const active = scripts.find((s) => s.enabled !== false)?.id ?? scripts[0]?.id ?? null;
        return {
            scripts,
            activeId: active,
            platform: 'kw',
            platforms: ['kw', 'kg', 'tx', 'wy'],
            searchPlatforms: ['kw', 'kg', 'tx', 'wy'],
            dir: 'mobile://lx-scripts',
        };
    }
    void args;
    return { ok: true };
}

export async function handleDesktopOnlyFallbackRpc(modId: string, name: string): Promise<unknown> {
    if (modId === 'folium-netease') {
        if (name === 'status') {
            return { ok: true, running: false, ready: false, port: 0, mobileBuiltin: true };
        }
        return { ok: true, mobileBuiltin: true };
    }
    if (modId === 'remote-window-kit') {
        if (name === 'settings') return { enabled: false };
        if (name === 'status') return { available: false, reason: '桌面悬浮小窗仅适用于桌面端' };
        return { ok: true };
    }
    if (modId === 'transparent-mov-export') {
        return { ok: false, error: '透明 MOV 歌词导出依赖桌面 FFmpeg 编码器，暂不支持移动端' };
    }
    if (modId === 'just-enough-setting') {
        if (name === 'lyricWs.status' || name === 'remote.status') {
            return { ok: true, enabled: false, running: false, port: 0, devices: [] };
        }
        if (name === 'together.consent.get') {
            return { ok: true, accepted: false };
        }
        if (name === 'remote.config') {
            return { ok: true, config: {} };
        }
        return { ok: true };
    }
    if (modId === 'workbuddy-bridge') {
        if (name === 'status' || name === 'login-status' || name === 'current-login') {
            return { ok: false, connected: false, loggedIn: false, reason: 'WorkBuddy 本机网关仅支持桌面端' };
        }
        return { ok: false, error: 'WorkBuddy 本机网关仅支持桌面端' };
    }
    return { ok: false, error: `mobile-unsupported:${modId}:${name}` };
}
