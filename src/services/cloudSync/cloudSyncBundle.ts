// src/services/cloudSync/cloudSyncBundle.ts
// 双端通用「全量设置 + 全部模组 + 模组数据 + 桌面主进程配置 + AI 主题库」快照打包与还原引擎（v2，兼容 v1）。

import { gunzipSync, gzipSync, strFromU8, strToU8 } from 'fflate';
import { notifyMobileModsReload } from '../mobile/mobileModsBridge';
import { mergeLocalThemesIntoRecords, saveSyncLibraryBundleToLocalCache } from '../sync/syncRepository';
import { SYNC_SCHEMA_VERSION, type SyncedThemeRecord } from '../sync/syncTypes';

export interface PureModBundleEntry {
    id: string;
    name: string;
    version: string;
    enabled: boolean;
    hasMain?: boolean;
    files: Record<string, string>;
}

export interface ModCatalogEntry {
    id: string;
    name: string;
    version: string;
    enabled: boolean;
    hasMain: boolean;
    isPure?: boolean;
    embedded?: boolean;
    totalBytes?: number;
    digest?: string;
}

export interface FoliaCloudSyncStats {
    localStorageKeys: number;
    modsTotal: number;
    modsEmbedded: number;
    modsDataFiles: number;
    themesCount: number;
    skippedDataFiles: string[];
}

export interface FoliaCloudSyncSnapshot {
    schema: 'folia-cloud-sync/v2' | 'folia-cloud-sync/v1';
    exportedAt: string;
    sourcePlatform: 'openharmony-desktop' | 'openharmony-mobile' | 'web';
    includeSecrets: boolean;
    localStorage: Record<string, string>;
    electronConfig?: Record<string, unknown> | null;
    hwPrefs?: Record<string, unknown> | null;
    modSystem?: Record<string, unknown> | null;
    modsData?: Record<string, Record<string, string>>;
    modsCatalog?: ModCatalogEntry[];
    modPackages?: PureModBundleEntry[];
    pureMods: PureModBundleEntry[];
    themes?: SyncedThemeRecord[];
    stats?: FoliaCloudSyncStats;
}

export interface ExportCloudSyncOptions {
    includeSecrets?: boolean;
    includeMods?: boolean;
    includeDesktopMods?: boolean;
    includeModsData?: boolean;
    includeThemes?: boolean;
}

export interface ImportCloudSyncResult {
    ok: boolean;
    appliedKeys: number;
    importedMods: number;
    restoredDataFiles: number;
    restoredThemes: number;
    marketInstalledMods: number;
    marketFailedMods: string[];
    skippedDesktopMods: number;
    error?: string;
}

const SECRET_KEY_RE = /(api_?key|token|cookie|password|secret|credential)/i;
const SECRET_STORAGE_KEYS = new Set([
    'folia_mobile_ai_settings_v1',
    'folia_mobile_qq_cred_v2',
    'folia_mobile_fnmusic_config_v1',
    'navidrome_config',
    'folia_sync_config_v1',
]);
const isSecretStorageKey = (key: string): boolean => (
    SECRET_KEY_RE.test(key)
    || SECRET_STORAGE_KEYS.has(key)
    || key.startsWith('folia_mod_secrets_')
);
const PRESERVE_ALWAYS_KEYS = new Set([
    'folia_mobile_suite_migrated_v1',
    'folia_mobile_suite_restore_bravais_v2',
]);

const getElectronHarmony = () => (
    typeof window !== 'undefined'
        ? (window as unknown as {
            electron?: {
                ohosHarmony?: {
                    invoke?: (a: string, p?: Record<string, unknown>) => Promise<Record<string, unknown>>;
                };
                mods?: {
                    installModFromZip?: (zipPath: string) => Promise<{ ok?: boolean; error?: string }>;
                    reloadMods?: () => Promise<unknown>;
                };
            };
        }).electron
        : undefined
);

const MOBILE_VAULT_SYNC_KEYS = new Set([
    'folia_mobile_ai_settings_v1',
    'folia_mobile_qq_api_base',
    'folia_mobile_kugou_api_base',
    'folia_mobile_qq_cred_v2',
    'folia_mobile_cookie_jar_v1',
    'folia_mobile_lx_scripts_v2',
    'folia_mobile_fnmusic_config_v1',
    'folia_mobile_fnmusic_device_id',
]);

const isMobileVaultKey = (key: string): boolean => (
    MOBILE_VAULT_SYNC_KEYS.has(key)
    || key.startsWith('folia_mod_secrets_')
    || key.startsWith('folia_mod_storage_')
);

const getMobileBridge = () => (
    typeof window !== 'undefined'
        ? (window as unknown as {
            foliaMobile?: {
                listMobileMods?: () => Promise<Array<{ id: string; version: string; builtin?: boolean; enabled: boolean }>>;
                exportMobileModsBundle?: () => Promise<PureModBundleEntry[]>;
                importMobileModsBundle?: (mods: PureModBundleEntry[]) => Promise<{ ok: boolean; imported: number }>;
                syncMobileModStates?: (enabledMap: Record<string, boolean>) => Promise<unknown>;
                vaultSet?: (key: string, value: string) => Promise<boolean>;
                vaultRemove?: (key: string) => Promise<boolean>;
            };
        }).foliaMobile
        : undefined
);

const MOBILE_PROTECTED_BUILTIN_IDS = new Set([
    'album-wall-folia',
    'folia-wallpaper-enhanced',
    'particles3d',
    'sonic-bg',
    'antialias-ssaa-msaa',
    'spectrum-visualizer',
    'ohos-hw-center',
]);

const MOBILE_DESKTOP_ONLY_OFF_IDS = new Set([
    'remote-window-kit',
    'transparent-mov-export',
    'just-enough-setting-steam',
    'workbuddy-bridge',
]);

export function detectSyncPlatform(): FoliaCloudSyncSnapshot['sourcePlatform'] {
    if (getMobileBridge()?.exportMobileModsBundle) return 'openharmony-mobile';
    if (getElectronHarmony()?.ohosHarmony?.invoke) return 'openharmony-desktop';
    return 'web';
}

export function encodeSyncSnapshotGzip(snap: FoliaCloudSyncSnapshot): Uint8Array {
    return gzipSync(strToU8(JSON.stringify(snap)), { level: 6 });
}

export function decodeSyncSnapshotAuto(bytes: Uint8Array): FoliaCloudSyncSnapshot {
    const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
    const rawText = strFromU8(isGzip ? gunzipSync(bytes) : bytes);
    const parsed = JSON.parse(rawText) as FoliaCloudSyncSnapshot;
    if (!parsed || typeof parsed !== 'object' || !parsed.localStorage || typeof parsed.localStorage !== 'object') {
        throw new Error('同步快照格式无效');
    }
    return parsed;
}

export function summarizeSyncSnapshot(snap: FoliaCloudSyncSnapshot): string {
    const lsCount = Object.keys(snap.localStorage || {}).length;
    const catCount = Array.isArray(snap.modsCatalog) ? snap.modsCatalog.length : (snap.pureMods?.length || 0);
    const embCount = Array.isArray(snap.modPackages) ? snap.modPackages.length : (snap.pureMods?.length || 0);
    let dataFiles = 0;
    if (snap.modsData && typeof snap.modsData === 'object') {
        for (const bucket of Object.values(snap.modsData)) {
            if (bucket && typeof bucket === 'object') dataFiles += Object.keys(bucket).length;
        }
    }
    const themeCount = Array.isArray(snap.themes) ? snap.themes.length : 0;
    return `${lsCount} 项配置 · ${catCount} 个模组（内嵌 ${embCount}） · ${dataFiles} 个模组数据文件 · ${themeCount} 个 AI 主题`;
}

export async function exportCloudSyncSnapshot(opts?: ExportCloudSyncOptions): Promise<FoliaCloudSyncSnapshot> {
    const includeSecrets = opts?.includeSecrets !== false;
    const includeMods = opts?.includeMods !== false;
    const includeDesktopMods = opts?.includeDesktopMods !== false;
    const includeModsData = opts?.includeModsData !== false;
    const includeThemes = opts?.includeThemes !== false;

    const storage: Record<string, string> = {};
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k) continue;
        if (k.startsWith('folia_cloud_sync_cfg')) continue;
        if (!includeSecrets && isSecretStorageKey(k)) continue;
        const v = localStorage.getItem(k);
        if (typeof v === 'string') storage[k] = v;
    }

    let electronConfig: Record<string, unknown> | null = null;
    let hwPrefs: Record<string, unknown> | null = null;
    let modSystem: Record<string, unknown> | null = null;
    let modsData: Record<string, Record<string, string>> = {};
    let skippedDataFiles: string[] = [];
    let modsCatalog: ModCatalogEntry[] = [];
    let modPackages: PureModBundleEntry[] = [];
    let pureMods: PureModBundleEntry[] = [];

    const electron = getElectronHarmony();
    const invoke = electron?.ohosHarmony?.invoke;
    const mobile = getMobileBridge();

    if (invoke && (includeMods || includeModsData)) {
        try {
            const res = await invoke('exportFullSyncData', {
                includeMods,
                includeDesktopMods,
                includeModsData,
                includeSecrets,
            });
            if (res && res.ok) {
                electronConfig = (res.electronConfig as Record<string, unknown> | null) ?? null;
                hwPrefs = (res.hwPrefs as Record<string, unknown> | null) ?? null;
                modSystem = (res.modSystem as Record<string, unknown> | null) ?? null;
                modsData = (res.modsData as Record<string, Record<string, string>>) || {};
                skippedDataFiles = Array.isArray(res.skippedDataFiles) ? (res.skippedDataFiles as string[]) : [];
                modsCatalog = Array.isArray(res.modsCatalog) ? (res.modsCatalog as ModCatalogEntry[]) : [];
                modPackages = Array.isArray(res.modPackages) ? (res.modPackages as PureModBundleEntry[]) : [];
                pureMods = Array.isArray(res.pureMods) ? (res.pureMods as PureModBundleEntry[]) : [];
            }
        } catch {
            // fallback to legacy pure mods export if older native layer
            if (includeMods) {
                try {
                    const legacy = await invoke('exportPureModsBundle', { onlyEnabled: true });
                    if (legacy && legacy.ok && Array.isArray(legacy.mods)) {
                        pureMods = legacy.mods as PureModBundleEntry[];
                        modPackages = pureMods;
                    }
                } catch {
                    // ignore
                }
            }
        }
    } else if (mobile?.exportMobileModsBundle && includeMods) {
        try {
            const list = await mobile.exportMobileModsBundle();
            if (Array.isArray(list)) {
                pureMods = list;
                modPackages = list;
                modsCatalog = list.map(m => ({
                    id: m.id,
                    name: m.name,
                    version: m.version,
                    enabled: m.enabled,
                    hasMain: false,
                    isPure: true,
                    embedded: true,
                }));
            }
        } catch {
            // ignore
        }
    }

    let themes: SyncedThemeRecord[] = [];
    if (includeThemes) {
        try {
            themes = await mergeLocalThemesIntoRecords([]);
        } catch {
            themes = [];
        }
    }

    let modsDataFiles = 0;
    for (const bucket of Object.values(modsData)) {
        if (bucket && typeof bucket === 'object') modsDataFiles += Object.keys(bucket).length;
    }

    return {
        schema: 'folia-cloud-sync/v2',
        exportedAt: new Date().toISOString(),
        sourcePlatform: detectSyncPlatform(),
        includeSecrets,
        localStorage: storage,
        electronConfig,
        hwPrefs,
        modSystem,
        modsData,
        modsCatalog,
        modPackages,
        pureMods,
        themes,
        stats: {
            localStorageKeys: Object.keys(storage).length,
            modsTotal: modsCatalog.length || modPackages.length || pureMods.length,
            modsEmbedded: modPackages.length || pureMods.length,
            modsDataFiles,
            themesCount: themes.length,
            skippedDataFiles,
        },
    };
}

export async function importCloudSyncSnapshot(
    snap: FoliaCloudSyncSnapshot,
    mode: 'merge' | 'overwrite' = 'merge',
    onProgress?: (msg: string) => void,
): Promise<ImportCloudSyncResult> {
    if (!snap || typeof snap !== 'object' || !snap.localStorage || typeof snap.localStorage !== 'object') {
        return {
            ok: false,
            appliedKeys: 0,
            importedMods: 0,
            restoredDataFiles: 0,
            restoredThemes: 0,
            marketInstalledMods: 0,
            marketFailedMods: [],
            skippedDesktopMods: 0,
            error: '同步快照格式无效',
        };
    }

    const removedBackup = new Map<string, string>();
    const removedVaultKeys: string[] = [];
    if (mode === 'overwrite') {
        const existingKeys: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k) existingKeys.push(k);
        }
        for (const k of existingKeys) {
            if (k.startsWith('folia_cloud_sync_cfg')) continue;
            if (PRESERVE_ALWAYS_KEYS.has(k)) continue;
            if (!snap.includeSecrets && isSecretStorageKey(k)) continue;
            try {
                const prev = localStorage.getItem(k);
                if (typeof prev === 'string') removedBackup.set(k, prev);
                localStorage.removeItem(k);
                if (isMobileVaultKey(k)) removedVaultKeys.push(k);
            } catch {
                // ignore
            }
        }
    }

    onProgress?.('正在还原界面与系统设置…');
    const mobileBridgeForVault = getMobileBridge();
    let appliedKeys = 0;
    try {
        for (const [k, v] of Object.entries(snap.localStorage)) {
            if (k.startsWith('folia_cloud_sync_cfg')) continue;
            if (PRESERVE_ALWAYS_KEYS.has(k)) continue;
            if (typeof v === 'string') {
                try {
                    localStorage.setItem(k, v);
                    appliedKeys += 1;
                } catch (err) {
                    console.warn('[cloudSync] skipped localStorage key due to storage error:', k, err);
                }
                if (mobileBridgeForVault?.vaultSet && isMobileVaultKey(k)) {
                    try {
                        await mobileBridgeForVault.vaultSet(k, v);
                    } catch {
                        // non-fatal
                    }
                }
            }
        }
    } catch (err) {
        if (mode === 'overwrite') {
            for (const [k, prev] of removedBackup.entries()) {
                try { localStorage.setItem(k, prev); } catch { /* ignore */ }
            }
        }
        return {
            ok: false,
            appliedKeys,
            importedMods: 0,
            restoredDataFiles: 0,
            restoredThemes: 0,
            marketInstalledMods: 0,
            marketFailedMods: [],
            skippedDesktopMods: 0,
            error: err instanceof Error ? err.message : String(err),
        };
    }

    if (mode === 'overwrite' && mobileBridgeForVault?.vaultRemove && removedVaultKeys.length > 0) {
        for (const k of removedVaultKeys) {
            if (Object.prototype.hasOwnProperty.call(snap.localStorage, k)) continue;
            try {
                await mobileBridgeForVault.vaultRemove(k);
            } catch {
                // non-fatal
            }
        }
    }

    let restoredThemes = 0;
    if (Array.isArray(snap.themes) && snap.themes.length > 0) {
        onProgress?.(`正在还原 ${snap.themes.length} 个 AI 主题…`);
        try {
            await saveSyncLibraryBundleToLocalCache({
                kind: 'folia-sync-export',
                schemaVersion: SYNC_SCHEMA_VERSION,
                exportedAt: snap.exportedAt || new Date().toISOString(),
                settings: null,
                themes: snap.themes,
            });
            restoredThemes = snap.themes.length;
        } catch {
            // non-fatal
        }
    }

    let importedMods = 0;
    let restoredDataFiles = 0;
    let marketInstalledMods = 0;
    const marketFailedMods: string[] = [];
    let skippedDesktopMods = 0;

    const electron = getElectronHarmony();
    const invoke = electron?.ohosHarmony?.invoke;
    const mobile = getMobileBridge();

    if (invoke) {
        onProgress?.('正在还原模组数据与内嵌模组包…');
        try {
            const res = await invoke('importFullSyncData', {
                electronConfig: snap.electronConfig ?? null,
                hwPrefs: snap.hwPrefs ?? null,
                modSystem: snap.modSystem ?? null,
                modsData: snap.modsData ?? null,
                modsCatalog: Array.isArray(snap.modsCatalog) ? snap.modsCatalog : [],
                modPackages: Array.isArray(snap.modPackages) && snap.modPackages.length > 0 ? snap.modPackages : snap.pureMods,
                pureMods: Array.isArray(snap.pureMods) ? snap.pureMods : [],
            });
            if (res && res.ok) {
                importedMods = Number(res.importedMods || 0);
                restoredDataFiles = Number(res.restoredDataFiles || 0);
                const missing = Array.isArray(res.missingModIds) ? (res.missingModIds as string[]) : [];
                if (missing.length > 0 && electron?.mods?.installModFromZip) {
                    onProgress?.(`正在从官方市场补装 ${missing.length} 个大模组…`);
                    const dlRes = await invoke('downloadMarketModZips', { modIds: missing });
                    const downloaded = dlRes && Array.isArray(dlRes.downloaded)
                        ? (dlRes.downloaded as Array<{ id: string; zipPath: string }>)
                        : [];
                    const failed = dlRes && Array.isArray(dlRes.failed)
                        ? (dlRes.failed as Array<{ id: string; error: string }>)
                        : [];
                    for (const f of failed) marketFailedMods.push(`${f.id}: ${f.error}`);
                    for (const item of downloaded) {
                        onProgress?.(`正在安装模组 ${item.id}…`);
                        try {
                            const inst = await electron.mods.installModFromZip(item.zipPath);
                            if (inst && inst.ok !== false) marketInstalledMods += 1;
                            else marketFailedMods.push(`${item.id}: ${inst?.error || '安装失败'}`);
                        } catch (e) {
                            marketFailedMods.push(`${item.id}: ${e instanceof Error ? e.message : String(e)}`);
                        }
                    }
                }
            }
            if (electron?.mods?.reloadMods) {
                onProgress?.('正在热重载模组系统…');
                await electron.mods.reloadMods();
            }
        } catch {
            // fallback legacy
            if (Array.isArray(snap.pureMods) && snap.pureMods.length > 0) {
                const leg = await invoke('importPureModsBundle', { mods: snap.pureMods });
                if (leg && leg.ok) importedMods = Number(leg.imported || 0);
            }
        }
    } else if (mobile?.importMobileModsBundle) {
        const candidates = Array.isArray(snap.modPackages) && snap.modPackages.length > 0 ? snap.modPackages : (snap.pureMods || []);
        const existingMap = new Map<string, { version: string; builtin: boolean }>();
        try {
            const curMods = (await mobile.listMobileMods?.()) ?? [];
            for (const cm of curMods) {
                if (cm && cm.id) existingMap.set(cm.id, { version: String(cm.version || ''), builtin: cm.builtin === true });
            }
        } catch {
            // non-fatal
        }

        const desiredStates: Record<string, boolean> = {};
        const msEnabled = (snap.modSystem as { mods?: { enabled?: Record<string, { enabled?: boolean }> } } | null)?.mods?.enabled;
        if (msEnabled && typeof msEnabled === 'object') {
            for (const [id, st] of Object.entries(msEnabled)) {
                if (st && typeof st.enabled === 'boolean') {
                    desiredStates[id] = MOBILE_DESKTOP_ONLY_OFF_IDS.has(id) ? false : st.enabled;
                }
            }
        }
        if (Array.isArray(snap.modsCatalog)) {
            for (const cat of snap.modsCatalog) {
                if (cat && cat.id && typeof cat.enabled === 'boolean') {
                    desiredStates[cat.id] = MOBILE_DESKTOP_ONLY_OFF_IDS.has(cat.id) ? false : cat.enabled;
                }
            }
        }

        for (let i = 0; i < candidates.length; i++) {
            const m = candidates[i];
            if (!m || !m.id) continue;
            let hasClient = !m.hasMain;
            if (!hasClient && m.files && typeof m.files['mod.json'] === 'string' && !m.files['mod.json'].startsWith('b64:')) {
                try {
                    const mf = JSON.parse(m.files['mod.json']) as { client?: string };
                    hasClient = Boolean(mf.client);
                } catch {
                    hasClient = false;
                }
            }
            if (!hasClient) {
                skippedDesktopMods += 1;
                continue;
            }
            desiredStates[m.id] = MOBILE_DESKTOP_ONLY_OFF_IDS.has(m.id) ? false : (m.enabled !== false);
            const existing = existingMap.get(m.id);
            if (MOBILE_PROTECTED_BUILTIN_IDS.has(m.id) || (existing && existing.builtin && existing.version === String(m.version || ''))) {
                importedMods += 1;
                continue;
            }
            let approxLen = 0;
            try { approxLen = JSON.stringify(m).length; } catch { approxLen = Infinity; }
            if (approxLen > 3 * 1024 * 1024) {
                marketFailedMods.push(`${m.id}: 体积超过移动端单包上限，保留内置版本`);
                continue;
            }
            onProgress?.(`正在同步模组 ${m.id} (${i + 1}/${candidates.length})…`);
            try {
                const res = await mobile.importMobileModsBundle([m]);
                if (res && res.ok) {
                    importedMods += Number(res.imported || 0);
                }
            } catch (err) {
                console.warn('[cloudSync] failed to import mobile mod:', m.id, err);
            }
        }

        // Restore small JSON mod config files into mobile mod storage + vault
        const modDataBucket = snap.modsData?.['mods-data'];
        if (modDataBucket && typeof modDataBucket === 'object') {
            for (const [rel, rawContent] of Object.entries(modDataBucket)) {
                if (typeof rawContent !== 'string' || rawContent.startsWith('b64:') || rawContent.length > 256 * 1024) continue;
                const lower = rel.toLowerCase();
                if (!lower.endsWith('.json')) continue;
                const slash = rel.indexOf('/');
                if (slash <= 0) continue;
                const modId = rel.slice(0, slash);
                const fname = rel.slice(slash + 1);
                if (fname.includes('/')) continue;
                if (!/(storage|config|settings|prefs)\.json$/i.test(fname)) continue;
                try {
                    const parsed = JSON.parse(rawContent) as unknown;
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        const storeKey = `folia_mod_storage_${modId}`;
                        const existingRaw = localStorage.getItem(storeKey);
                        const merged = existingRaw
                            ? { ...(JSON.parse(existingRaw) as Record<string, unknown>), ...(parsed as Record<string, unknown>) }
                            : parsed;
                        const serialized = JSON.stringify(merged);
                        try { localStorage.setItem(storeKey, serialized); } catch { /* quota fallback */ }
                        if (mobileBridgeForVault?.vaultSet) {
                            await mobileBridgeForVault.vaultSet(storeKey, serialized).catch(() => undefined);
                        }
                        restoredDataFiles += 1;
                    }
                } catch {
                    // skip non-JSON or malformed config
                }
            }
        }

        try {
            await mobile.syncMobileModStates?.(desiredStates);
            void notifyMobileModsReload();
        } catch {
            // non-fatal
        }
    }

    return {
        ok: true,
        appliedKeys,
        importedMods,
        restoredDataFiles,
        restoredThemes,
        marketInstalledMods,
        marketFailedMods,
        skippedDesktopMods,
    };
}
