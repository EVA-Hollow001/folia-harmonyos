// src/services/mobile/mobileModRpc.ts
// 鸿蒙移动端 Mod RPC 统一路由器 + 文件选择器/模组市场桥接

import type { ModMarketCatalogResult } from '../../mods/types';
import { isHarmonyMobile } from './harmonyMobileHost';
import { notifyMobileModsReload } from './mobileModsBridge';
import { subscribeMobileModRpcMessages } from './modRpc/rpcBus';
import { handleWallpaperRpc } from './modRpc/wallpaperRpc';
import { handleTogetherRpc } from './modRpc/togetherRpc';
import {
    handleAiRecommendRpc,
    handleBilingualRubyRpc,
    handleDaily30Rpc,
    handleListeningArchiveRpc,
    handleListeningStatsRpc,
    handleLxFavoritesSyncRpc,
    handleLxmc2FoliaRpc,
} from './modRpc/archiveStatsRpc';
import { handleBiliMvRpc, handleKugouMvRpc } from './modRpc/mvRpc';
import { handleDesktopOnlyFallbackRpc, handleLxProRpc, handleLxSourceRpc, handleOhosHwCenterRpc } from './modRpc/miscRpc';
import { handleJesRemoteRpc } from './modRpc/jesRemoteRpc';

export { subscribeMobileModRpcMessages };

const MARKET_ORIGIN = 'https://folium-compound.cielaniska.top';

function resolveMarketUrl(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const s = raw.trim();
    if (!s) return undefined;
    if (/^https?:\/\//i.test(s) || s.startsWith('data:')) return s;
    try {
        return new URL(s, MARKET_ORIGIN).toString();
    } catch {
        return undefined;
    }
}

function normalizeMarketEntry(entry: unknown): Record<string, unknown> {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {};
    const out: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
    if (out.preview && typeof out.preview === 'object') {
        const pv = out.preview as Record<string, unknown>;
        const resolved = resolveMarketUrl(pv.url ?? pv.path ?? pv.src);
        if (resolved) out.preview = { ...pv, url: resolved };
    } else if (typeof out.preview === 'string') {
        const resolved = resolveMarketUrl(out.preview);
        if (resolved) out.preview = { url: resolved };
    }
    if (typeof out.readme === 'string') out.readme = resolveMarketUrl(out.readme) ?? out.readme;
    if (typeof out.readmeUrl === 'string') out.readmeUrl = resolveMarketUrl(out.readmeUrl) ?? out.readmeUrl;
    if (typeof out.page === 'string') out.page = resolveMarketUrl(out.page) ?? out.page;
    if (typeof out.zipUrl === 'string') out.zipUrl = resolveMarketUrl(out.zipUrl) ?? out.zipUrl;
    if (out.download && typeof out.download === 'object') {
        const dl = out.download as Record<string, unknown>;
        if (typeof dl.url === 'string') out.download = { ...dl, url: resolveMarketUrl(dl.url) ?? dl.url };
    }
    return out;
}

interface NativeMobileMediaBridge {
    pickLocalMedia?: (accept?: string, maxSelect?: number) => Promise<Array<{ id: string; name: string; mimeType: string; size: number; url: string }>>;
    listLocalMedia?: () => Promise<Array<{ id: string; name: string; mimeType: string; size: number; url: string }>>;
    deleteLocalMedia?: (id: string) => Promise<{ ok: boolean }>;
    httpFetch?: (req: { url: string; method?: string; timeoutMs?: number }) => Promise<{ ok: boolean; status: number; body: string; error?: string }>;
    installMobileModFromUrl?: (url: string) => Promise<{ ok: boolean; id?: string; error?: string }>;
}

const getBridge = (): NativeMobileMediaBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: NativeMobileMediaBridge }).foliaMobile
        : undefined
);

export async function mobileInvokeModRpc(
    modId: string,
    name: string,
    args: unknown[],
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    if (!isHarmonyMobile()) {
        return { ok: false, error: 'no-electron-bridge' };
    }
    try {
        let result: unknown;
        if (modId === 'folia-wallpaper-enhanced') {
            result = await handleWallpaperRpc(name, args);
        } else if (modId === 'jiafee-together-listen') {
            result = await handleTogetherRpc(name, args);
        } else if (modId === 'daily-30') {
            result = await handleDaily30Rpc(name, args);
        } else if (modId === 'listening-archive') {
            result = await handleListeningArchiveRpc(name, args);
        } else if (modId === 'listening-stats') {
            result = await handleListeningStatsRpc(name, args);
        } else if (modId === 'lx-favorites-sync') {
            result = await handleLxFavoritesSyncRpc(name, args);
        } else if (modId === 'lxmc2folia') {
            result = await handleLxmc2FoliaRpc(name, args);
        } else if (modId === 'bilingual-ruby-lyrics') {
            result = await handleBilingualRubyRpc(name);
        } else if (modId === 'ai-music-recommend') {
            result = await handleAiRecommendRpc(name, args);
        } else if (modId === 'bili-mv-window' || modId === 'bili-mv-cinema') {
            result = await handleBiliMvRpc(name, args);
        } else if (modId === 'kugou-mv-cinema') {
            result = await handleKugouMvRpc(name, args);
        } else if (modId === 'ohos-hw-center') {
            result = await handleOhosHwCenterRpc(name, args);
        } else if (modId === 'lx-music-source') {
            result = await handleLxSourceRpc(name, args);
        } else if (modId === 'lxpro-music') {
            result = await handleLxProRpc(name, args);
        } else if (modId === 'just-enough-setting' && name.startsWith('remote.')) {
            result = await handleJesRemoteRpc(name, args);
        } else {
            result = await handleDesktopOnlyFallbackRpc(modId, name);
        }
        return { ok: true, result };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function mobileInvokeModPickFile(
    _modId: string,
    accept: string,
    persist: boolean,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const api = getBridge();
    if (!api?.pickLocalMedia) return { ok: false, error: 'mobile media picker unavailable' };
    try {
        const picked = await api.pickLocalMedia(accept || 'any', 1);
        const first = picked?.[0];
        if (!first) return { ok: true, result: null };
        return {
            ok: true,
            result: {
                url: first.url,
                name: first.name,
                type: first.mimeType,
                size: first.size,
                ...(persist ? { grantId: first.id } : {}),
            },
        };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function mobileInvokeModRestoreFile(
    _modId: string,
    grantId: string,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const api = getBridge();
    if (!api?.listLocalMedia) return { ok: true, result: null };
    try {
        const items = await api.listLocalMedia();
        const found = (items || []).find((x) => x.id === grantId);
        if (!found) return { ok: true, result: null };
        return {
            ok: true,
            result: {
                url: found.url,
                name: found.name,
                type: found.mimeType,
                size: found.size,
                grantId: found.id,
            },
        };
    } catch {
        return { ok: true, result: null };
    }
}

export async function mobileInvokeModReleaseFile(
    _modId: string,
    grantId: string,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const api = getBridge();
    if (!api?.deleteLocalMedia || !grantId) return { ok: true, result: true };
    try {
        await api.deleteLocalMedia(grantId);
        return { ok: true, result: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

let cachedCatalog: { at: number; data: ModMarketCatalogResult } | null = null;

export async function mobileGetMarketCatalog(options?: { force?: boolean }): Promise<ModMarketCatalogResult> {
    if (!options?.force && cachedCatalog && Date.now() - cachedCatalog.at < 5 * 60 * 1000) {
        return cachedCatalog.data;
    }
    const api = getBridge();
    if (!api?.httpFetch) return { ok: false, error: 'mobile httpFetch unavailable' };
    try {
        const res = await api.httpFetch({ url: `${MARKET_ORIGIN}/catalog.json`, method: 'GET', timeoutMs: 15000 });
        if (!res.ok || !res.body) return { ok: false, error: res.error || `HTTP ${res.status}` };
        const raw = JSON.parse(res.body) as {
            version?: number | null;
            commit?: string | null;
            categories?: ModMarketCatalogResult extends { ok: true; catalog: infer C } ? (C extends { categories: infer K } ? K : never) : never;
            mods?: unknown[];
            awesome?: unknown[];
        };
        const data: ModMarketCatalogResult = {
            ok: true,
            catalog: {
                version: typeof raw.version === 'number' ? raw.version : null,
                commit: typeof raw.commit === 'string' ? raw.commit : null,
                origin: MARKET_ORIGIN,
                categories: Array.isArray(raw.categories) ? raw.categories : [],
                mods: (Array.isArray(raw.mods) ? raw.mods.map(normalizeMarketEntry) : []) as unknown as Extract<ModMarketCatalogResult, { ok: true }>['catalog']['mods'],
                awesome: (Array.isArray(raw.awesome) ? raw.awesome.map(normalizeMarketEntry) : []) as unknown as Extract<ModMarketCatalogResult, { ok: true }>['catalog']['awesome'],
            },
            fetchedAt: Date.now(),
            stale: false,
        };
        cachedCatalog = { at: Date.now(), data };
        return data;
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function mobileGetMarketReadme(url: string): Promise<{ ok: boolean; text?: string; error?: string }> {
    const api = getBridge();
    if (!api?.httpFetch) return { ok: false, error: 'mobile httpFetch unavailable' };
    const resolvedUrl = resolveMarketUrl(url);
    if (!resolvedUrl) return { ok: false, error: '无效的 README 地址' };
    try {
        const res = await api.httpFetch({ url: resolvedUrl, method: 'GET', timeoutMs: 15000 });
        if (!res.ok) return { ok: false, error: res.error || `HTTP ${res.status}` };
        return { ok: true, text: res.body || '' };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

export async function mobileInstallFromMarket(modId: string) {
    const cat = await mobileGetMarketCatalog();
    if (!cat.ok) return { ok: false, error: cat.error || '无法加载模组市场目录' };
    const mods = Array.isArray(cat.catalog.mods) ? (cat.catalog.mods as unknown as Array<Record<string, unknown>>) : [];
    const hit = mods.find((m) => m.id === modId);
    const dl = hit?.download as { url?: string } | undefined;
    const rawUrl = resolveMarketUrl(
        typeof dl?.url === 'string'
            ? dl.url
            : (typeof hit?.zipUrl === 'string' ? hit.zipUrl : ''),
    ) ?? '';
    if (!rawUrl) {
        return { ok: false, error: '该模组在市场目录中没有提供直链安装包，请从本地 ZIP 导入' };
    }
    const api = getBridge();
    if (!api?.installMobileModFromUrl) return { ok: false, error: 'mobile installer unavailable' };
    const res = await api.installMobileModFromUrl(rawUrl);
    if (res.ok) {
        const updated = await notifyMobileModsReload();
        return { ok: true, id: res.id, mods: updated };
    }
    return { ok: false, error: res.error || '安装失败' };
}
