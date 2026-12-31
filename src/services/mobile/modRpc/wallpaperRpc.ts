// src/services/mobile/modRpc/wallpaperRpc.ts
// 鸿蒙移动端「壁纸引擎（增强版）folia-wallpaper-enhanced」完整 RPC 后端

import { emitMobileModRpcMessage, makeId, readModState, writeModState } from './rpcBus';

const MOD_ID = 'folia-wallpaper-enhanced';
const STATE_KEY = '__mobile_we_state_v1';
const LOCAL_KEY = '__mobile_we_local_v1';

interface LocalMediaRecord {
    id: string;
    title: string;
    kind: 'image' | 'animated-image' | 'video';
    origin: 'local';
    live: 'video' | null;
    source: 'custom';
    workshopId: null;
    tags: string[];
    previewUrl: string | null;
    fileUrl: string;
    artUrl: null;
    sceneUrl: null;
    file: string;
    sizeBytes: number;
    status: 'ready';
    mediaId: string;
}

interface WallpaperState {
    revision: number;
    includeWe: boolean;
    favorites: string[];
    blacklist: string[];
    hiddenIds: string[];
    watchedFolders: string[];
    collections: Array<{ id: string; name: string; wallpaperIds: string[] }>;
    smartCollections: Array<Record<string, unknown>>;
    bindings: Array<Record<string, unknown>>;
    timelines: Array<Record<string, unknown>>;
    customShaders: Array<Record<string, unknown>>;
    perWallpaper: Record<string, Record<string, unknown>>;
    wallpaperMeta: Record<string, Record<string, unknown>>;
    presets: Array<Record<string, unknown>>;
    weProperties: Record<string, Record<string, unknown>>;
}

interface NativeMediaItem {
    id: string;
    name: string;
    kind: string;
    mimeType: string;
    size: number;
    url: string;
}

interface MobileBridgeMedia {
    pickLocalMedia?: (accept?: string, maxSelect?: number) => Promise<NativeMediaItem[]>;
    deleteLocalMedia?: (id: string) => Promise<{ ok: boolean }>;
}

const getMediaBridge = (): MobileBridgeMedia | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileBridgeMedia }).foliaMobile
        : undefined
);

const DEFAULT_STATE: WallpaperState = {
    revision: 1,
    includeWe: false,
    favorites: [],
    blacklist: [],
    hiddenIds: [],
    watchedFolders: [],
    collections: [],
    smartCollections: [],
    bindings: [],
    timelines: [],
    customShaders: [],
    perWallpaper: {},
    wallpaperMeta: {},
    presets: [],
    weProperties: {},
};

let cachedState: WallpaperState | null = null;
let cachedLocals: LocalMediaRecord[] | null = null;

async function ensureState(): Promise<WallpaperState> {
    if (cachedState) return cachedState;
    const loaded = await readModState<Partial<WallpaperState>>(MOD_ID, STATE_KEY, {});
    cachedState = {
        ...DEFAULT_STATE,
        ...loaded,
        favorites: Array.isArray(loaded.favorites) ? loaded.favorites : [],
        blacklist: Array.isArray(loaded.blacklist) ? loaded.blacklist : [],
        hiddenIds: Array.isArray(loaded.hiddenIds) ? loaded.hiddenIds : [],
        watchedFolders: Array.isArray(loaded.watchedFolders) ? loaded.watchedFolders : [],
        collections: Array.isArray(loaded.collections) ? loaded.collections : [],
        smartCollections: Array.isArray(loaded.smartCollections) ? loaded.smartCollections : [],
        bindings: Array.isArray(loaded.bindings) ? loaded.bindings : [],
        timelines: Array.isArray(loaded.timelines) ? loaded.timelines : [],
        customShaders: Array.isArray(loaded.customShaders) ? loaded.customShaders : [],
        perWallpaper: (loaded.perWallpaper && typeof loaded.perWallpaper === 'object') ? loaded.perWallpaper : {},
        wallpaperMeta: (loaded.wallpaperMeta && typeof loaded.wallpaperMeta === 'object') ? loaded.wallpaperMeta : {},
        presets: Array.isArray(loaded.presets) ? loaded.presets : [],
        weProperties: (loaded.weProperties && typeof loaded.weProperties === 'object') ? loaded.weProperties : {},
    };
    return cachedState;
}

async function saveState(next: WallpaperState): Promise<WallpaperState> {
    next.revision = (Number(next.revision) || 0) + 1;
    cachedState = next;
    await writeModState(MOD_ID, STATE_KEY, next);
    return next;
}

async function ensureLocals(): Promise<LocalMediaRecord[]> {
    if (cachedLocals) return cachedLocals;
    const list = await readModState<LocalMediaRecord[]>(MOD_ID, LOCAL_KEY, []);
    cachedLocals = Array.isArray(list) ? list : [];
    return cachedLocals;
}

async function saveLocals(next: LocalMediaRecord[]): Promise<LocalMediaRecord[]> {
    cachedLocals = next;
    await writeModState(MOD_ID, LOCAL_KEY, next);
    return next;
}

async function buildSnapshot() {
    const state = await ensureState();
    const locals = await ensureLocals();
    return {
        base: 'https://folia.local/mobile-media',
        items: locals.map((item) => ({ ...item })),
        counts: {
            total: locals.length,
            we: 0,
            local: locals.length,
            missing: 0,
            deduped: 0,
        },
        desktopId: null,
        state: structuredClone(state),
    };
}

function asObj(v: unknown): Record<string, unknown> {
    return (v && typeof v === 'object' && !Array.isArray(v)) ? (v as Record<string, unknown>) : {};
}

function strArr(v: unknown): string[] {
    return Array.isArray(v) ? [...new Set(v.map((x) => String(x || '').trim()).filter(Boolean))] : [];
}

function pruneRefsFromState(state: WallpaperState, dropIds: Set<string>): number {
    let removedRefs = 0;
    const f0 = state.favorites.length;
    state.favorites = state.favorites.filter((id) => !dropIds.has(id));
    removedRefs += f0 - state.favorites.length;
    const b0 = state.blacklist.length;
    state.blacklist = state.blacklist.filter((id) => !dropIds.has(id));
    removedRefs += b0 - state.blacklist.length;
    for (const col of state.collections) {
        const c0 = col.wallpaperIds.length;
        col.wallpaperIds = col.wallpaperIds.filter((id) => !dropIds.has(id));
        removedRefs += c0 - col.wallpaperIds.length;
    }
    dropIds.forEach((id) => {
        if (id in state.wallpaperMeta) { delete state.wallpaperMeta[id]; removedRefs += 1; }
        if (id in state.perWallpaper) { delete state.perWallpaper[id]; removedRefs += 1; }
    });
    return removedRefs;
}

export async function handleWallpaperRpc(name: string, args: unknown[]): Promise<unknown> {
    const opts = asObj(args[0]);

    if (name === 'ping') return { ok: true, base: 'https://folia.local/mobile-media' };
    if (name === 'library.snapshot') return buildSnapshot();

    if (name === 'local.pick') {
        const api = getMediaBridge();
        if (!api?.pickLocalMedia) {
            return { canceled: true, added: 0, replaced: 0, skippedConflicts: 0, duplicates: 0 };
        }
        const picked = await api.pickLocalMedia('any', 20);
        if (!picked || picked.length === 0) {
            return { canceled: true, added: 0, replaced: 0, skippedConflicts: 0, duplicates: 0 };
        }
        const locals = await ensureLocals();
        const existingNames = new Set(locals.map((x) => x.file));
        let added = 0;
        let duplicates = 0;
        for (const item of picked) {
            if (!item || !item.url) continue;
            if (existingNames.has(item.name)) {
                duplicates += 1;
                continue;
            }
            const kind: 'image' | 'animated-image' | 'video' = item.kind === 'video'
                ? 'video'
                : (item.kind === 'animated-image' ? 'animated-image' : 'image');
            locals.push({
                id: `local:${item.id}`,
                mediaId: item.id,
                title: item.name.replace(/\.[^.]+$/, '') || item.name,
                kind,
                origin: 'local',
                live: kind === 'video' ? 'video' : null,
                source: 'custom',
                workshopId: null,
                tags: [],
                previewUrl: kind === 'video' ? null : item.url,
                fileUrl: item.url,
                artUrl: null,
                sceneUrl: null,
                file: item.name,
                sizeBytes: Number(item.size) || 0,
                status: 'ready',
            });
            existingNames.add(item.name);
            added += 1;
        }
        if (added > 0) {
            await saveLocals(locals);
            emitMobileModRpcMessage(MOD_ID, 'library.updated', { added, dir: 'mobile-media' });
        }
        return { canceled: false, added, replaced: 0, skippedConflicts: 0, duplicates };
    }

    if (name === 'local.importWe') {
        return { imported: 0, added: 0, duplicates: 0, note: '移动端不支持扫描 Steam Wallpaper Engine 目录，请点击「导入图片/视频」或直接使用内置 GLSL 3D 着色器' };
    }

    if (name === 'local.remove' || name === 'local.removeBatch') {
        const ids = new Set(name === 'local.remove' ? strArr([opts.id]) : strArr(opts.ids));
        if (ids.size === 0) return { removed: false, count: 0 };
        const locals = await ensureLocals();
        const keep: LocalMediaRecord[] = [];
        const removed: LocalMediaRecord[] = [];
        for (const it of locals) {
            if (ids.has(it.id)) removed.push(it);
            else keep.push(it);
        }
        if (removed.length > 0) {
            const mediaApi = getMediaBridge();
            for (const rem of removed) {
                if (rem.mediaId && mediaApi?.deleteLocalMedia) {
                    void mediaApi.deleteLocalMedia(rem.mediaId).catch(() => {});
                }
            }
            await saveLocals(keep);
            const state = await ensureState();
            pruneRefsFromState(state, ids);
            await saveState(state);
        }
        return name === 'local.remove' ? { removed: removed.length > 0, count: removed.length } : { removed: removed.length, removedIds: removed.map((r) => r.id) };
    }

    if (name === 'local.pruneMissing') {
        const locals = await ensureLocals();
        return { removed: 0, removedMissing: 0, removedDuplicates: 0, removedOrphans: 0, remaining: locals.length };
    }
    if (name === 'local.relink') return { relinked: false };

    if (name === 'frame.scene' || name === 'frame.web') {
        return { ok: false, error: '移动端暂不支持 Steam WE 场景/网页子框架，请使用 GLSL 3D 着色器或本地图片/视频壁纸' };
    }
    if (name === 'frame.releaseScene' || name === 'frame.releaseWeb') return { ok: true };

    if (name === 'we.getProperties') {
        const state = await ensureState();
        const id = String(opts.id || '');
        return { properties: [], overrides: state.weProperties[id] || {} };
    }

    if (name === 'diagnostics.get') {
        const state = await ensureState();
        const locals = await ensureLocals();
        return {
            version: '0.7.3-mobile',
            serverRunning: true,
            activeSceneFrames: 0,
            activeWebFrames: 0,
            weCount: 0,
            localCount: locals.length,
            collections: state.collections.length,
            smartCollections: state.smartCollections.length,
            bindings: state.bindings.length,
            timelines: state.timelines.length,
            customShaders: state.customShaders.length,
            presets: state.presets.length,
            wePropertyOverrides: Object.keys(state.weProperties).length,
            favorites: state.favorites.length,
            blacklist: state.blacklist.length,
            watchedFolders: 0,
            stateFile: 'mobile-vault',
        };
    }

    if (name === 'config.export') {
        const state = await ensureState();
        return { format: 'folia-wallpaper-enhanced-config', version: 1, exportedAt: new Date().toISOString(), state };
    }
    if (name === 'config.import') {
        const payload = asObj(opts.payload);
        const imported = asObj(payload.state || payload);
        const cur = await ensureState();
        const next: WallpaperState = opts.replace === true
            ? { ...DEFAULT_STATE, ...imported, revision: cur.revision }
            : { ...cur, ...imported, revision: cur.revision };
        await saveState(next);
        return { ok: true, state: next };
    }

    const state = await ensureState();

    if (name === 'state.setIncludeWe') {
        state.includeWe = opts.enabled !== false;
        await saveState(state);
        return { includeWe: state.includeWe, state };
    }
    if (name === 'state.toggleFavorite') {
        const id = String(opts.id || '').trim();
        const set = new Set(state.favorites);
        const active = !set.has(id);
        if (active) set.add(id); else set.delete(id);
        state.favorites = [...set];
        await saveState(state);
        return { favorite: active, state };
    }
    if (name === 'state.toggleBlacklist') {
        const id = String(opts.id || '').trim();
        const set = new Set(state.blacklist);
        const active = !set.has(id);
        if (active) set.add(id); else set.delete(id);
        state.blacklist = [...set];
        await saveState(state);
        return { blacklisted: active, state };
    }
    if (name === 'state.addBlacklistBatch') {
        const ids = strArr(opts.ids);
        const set = new Set(state.blacklist);
        let added = 0;
        for (const id of ids) { if (!set.has(id)) { set.add(id); added += 1; } }
        state.blacklist = [...set];
        await saveState(state);
        return { added, state };
    }
    if (name === 'state.removeBlacklistBatch') {
        const drop = new Set(strArr(opts.ids));
        const before = state.blacklist.length;
        state.blacklist = state.blacklist.filter((id) => !drop.has(id));
        await saveState(state);
        return { removed: before - state.blacklist.length, state };
    }
    if (name === 'state.hideWallpapersBatch') {
        const drop = new Set(strArr(opts.ids));
        const hidden = new Set(state.hiddenIds);
        let count = 0;
        drop.forEach((id) => { if (!hidden.has(id)) { hidden.add(id); count += 1; } });
        state.hiddenIds = [...hidden];
        pruneRefsFromState(state, drop);
        await saveState(state);
        return { hidden: count, state };
    }
    if (name === 'state.clearHiddenWallpapers') {
        const restored = state.hiddenIds.length;
        state.hiddenIds = [];
        await saveState(state);
        return { restored, state };
    }
    if (name === 'state.saveCollection') {
        const id = typeof opts.id === 'string' && opts.id ? opts.id : makeId('col');
        const col = { id, name: String(opts.name || '未命名合集').slice(0, 60), wallpaperIds: strArr(opts.wallpaperIds) };
        const idx = state.collections.findIndex((c) => c.id === id);
        if (idx >= 0) state.collections[idx] = col; else state.collections.push(col);
        await saveState(state);
        return { ...col, state };
    }
    if (name === 'state.addToCollection') {
        const col = state.collections.find((c) => c.id === String(opts.collectionId || ''));
        if (col) {
            const set = new Set([...col.wallpaperIds, ...strArr(opts.wallpaperIds)]);
            col.wallpaperIds = [...set];
            await saveState(state);
        }
        return { state };
    }
    if (name === 'state.removeFromCollection' || name === 'state.removeFromCollectionBatch') {
        const col = state.collections.find((c) => c.id === String(opts.collectionId || ''));
        const drop = new Set(name === 'state.removeFromCollection' ? strArr([opts.wallpaperId]) : strArr(opts.wallpaperIds));
        let removed = 0;
        if (col) {
            const before = col.wallpaperIds.length;
            col.wallpaperIds = col.wallpaperIds.filter((id) => !drop.has(id));
            removed = before - col.wallpaperIds.length;
            await saveState(state);
        }
        return { removed, state };
    }
    if (name === 'state.deleteCollection') {
        state.collections = state.collections.filter((c) => c.id !== String(opts.collectionId || ''));
        await saveState(state);
        return { state };
    }
    if (name === 'state.upsertBinding') {
        const id = typeof opts.id === 'string' && opts.id ? opts.id : makeId('bind');
        const entry = { ...opts, id, enabled: opts.enabled !== false };
        const idx = state.bindings.findIndex((b) => b.id === id);
        if (idx >= 0) state.bindings[idx] = entry; else state.bindings.push(entry);
        await saveState(state);
        return { binding: entry, state };
    }
    if (name === 'state.toggleBinding') {
        const b = state.bindings.find((x) => x.id === String(opts.id || ''));
        if (b) { b.enabled = b.enabled === false; await saveState(state); }
        return { state };
    }
    if (name === 'state.deleteBinding') {
        state.bindings = state.bindings.filter((x) => x.id !== String(opts.id || ''));
        await saveState(state);
        return { state };
    }
    if (name === 'state.setPerWallpaper') {
        const id = String(opts.id || '');
        if (id) {
            state.perWallpaper[id] = asObj(opts.config);
            await saveState(state);
        }
        return { state };
    }
    if (name === 'state.setWallpaperMeta' || name === 'state.setWallpaperMetaBatch') {
        const ids = name === 'state.setWallpaperMeta' ? strArr([opts.id]) : strArr(opts.ids);
        const patch = asObj(opts.patch);
        const addTags = strArr(patch.addTags);
        for (const id of ids) {
            const cur = asObj(state.wallpaperMeta[id]);
            const next: Record<string, unknown> = { ...cur, ...patch };
            if (addTags.length > 0) {
                next.customTags = [...new Set([...strArr(cur.customTags), ...addTags])];
                delete next.addTags;
            }
            state.wallpaperMeta[id] = next;
        }
        await saveState(state);
        return { state };
    }
    if (name === 'state.removeWatchedFolder') {
        const p = String(opts.path || '');
        state.watchedFolders = state.watchedFolders.filter((x) => x !== p);
        await saveState(state);
        return { state };
    }
    if (name === 'state.savePreset') {
        const id = typeof opts.id === 'string' && opts.id ? opts.id : makeId('preset');
        const entry = { ...opts, id };
        const idx = state.presets.findIndex((x) => x.id === id);
        if (idx >= 0) state.presets[idx] = entry; else state.presets.push(entry);
        await saveState(state);
        return { preset: entry, state };
    }
    if (name === 'state.deletePreset') {
        state.presets = state.presets.filter((x) => x.id !== String(opts.id || ''));
        await saveState(state);
        return { state };
    }
    if (name === 'state.saveSmartCollection') {
        const id = typeof opts.id === 'string' && opts.id ? opts.id : makeId('scol');
        const entry = { ...opts, id };
        const idx = state.smartCollections.findIndex((x) => x.id === id);
        if (idx >= 0) state.smartCollections[idx] = entry; else state.smartCollections.push(entry);
        await saveState(state);
        return { smartCollection: entry, state };
    }
    if (name === 'state.deleteSmartCollection') {
        state.smartCollections = state.smartCollections.filter((x) => x.id !== String(opts.id || ''));
        await saveState(state);
        return { state };
    }
    if (name === 'state.saveTimeline') {
        const id = typeof opts.id === 'string' && opts.id ? opts.id : makeId('tl');
        const entry = { ...opts, id };
        const idx = state.timelines.findIndex((x) => x.id === id);
        if (idx >= 0) state.timelines[idx] = entry; else state.timelines.push(entry);
        await saveState(state);
        return { timeline: entry, state };
    }
    if (name === 'state.deleteTimeline') {
        state.timelines = state.timelines.filter((x) => x.id !== String(opts.id || ''));
        await saveState(state);
        return { state };
    }
    if (name === 'state.saveCustomShader') {
        const id = typeof opts.id === 'string' && opts.id ? opts.id : makeId('shader:custom');
        const entry = { ...opts, id };
        const idx = state.customShaders.findIndex((x) => x.id === id);
        if (idx >= 0) state.customShaders[idx] = entry; else state.customShaders.push(entry);
        await saveState(state);
        return { shader: entry, state };
    }
    if (name === 'state.deleteCustomShader') {
        state.customShaders = state.customShaders.filter((x) => x.id !== String(opts.id || ''));
        await saveState(state);
        return { state };
    }
    if (name === 'state.setWeProperties') {
        const id = String(opts.id || '');
        if (id) {
            state.weProperties[id] = { ...asObj(state.weProperties[id]), ...asObj(opts.patch) };
            await saveState(state);
        }
        return { state };
    }
    if (name === 'state.resetWeProperties') {
        const id = String(opts.id || '');
        if (id) { delete state.weProperties[id]; await saveState(state); }
        return { state };
    }
    return { ok: true, state };
}
