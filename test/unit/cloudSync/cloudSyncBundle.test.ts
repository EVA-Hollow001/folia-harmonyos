// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/mobile/mobileModsBridge', () => ({
    notifyMobileModsReload: async () => [],
}));
vi.mock('@/services/sync/syncRepository', () => ({
    mergeLocalThemesIntoRecords: async () => [],
    saveSyncLibraryBundleToLocalCache: async () => undefined,
}));

const { exportCloudSyncSnapshot, importCloudSyncSnapshot } = await import('@/services/cloudSync/cloudSyncBundle');

beforeEach(() => {
    localStorage.clear();
    delete (window as unknown as { electron?: unknown }).electron;
    delete (window as unknown as { foliaMobile?: unknown }).foliaMobile;
});

describe('cloudSyncBundle privacy and mobile vault overwrite cleanup', () => {
    it('passes includeSecrets: false through to electron exportFullSyncData', async () => {
        const invoke = vi.fn(async () => ({
            ok: true,
            electronConfig: { theme: 'dark' },
            hwPrefs: null,
            modSystem: null,
            modsData: {},
            skippedDataFiles: [],
            modsCatalog: [],
            modPackages: [],
            pureMods: [],
        }));
        (window as unknown as { electron: unknown }).electron = {
            ohosHarmony: { invoke },
        };

        localStorage.setItem('folia_theme', 'dark');
        localStorage.setItem('folia_mobile_qq_cred_v2', 'secret-cred');

        const snap = await exportCloudSyncSnapshot({ includeSecrets: false, includeMods: true, includeModsData: true });
        expect(invoke).toHaveBeenCalledWith('exportFullSyncData', {
            includeMods: true,
            includeDesktopMods: true,
            includeModsData: true,
            includeSecrets: false,
        });
        expect(snap.localStorage.folia_theme).toBe('dark');
        expect(snap.localStorage.folia_mobile_qq_cred_v2).toBeUndefined();
    });

    it('calls vaultRemove for removed mobile vault keys during overwrite import', async () => {
        const vaultSet = vi.fn(async () => true);
        const vaultRemove = vi.fn(async () => true);
        (window as unknown as { foliaMobile: unknown }).foliaMobile = { vaultSet, vaultRemove };

        localStorage.setItem('folia_mobile_qq_api_base', 'http://old.local');
        localStorage.setItem('folia_mod_storage_alpha', '{"x":1}');
        localStorage.setItem('folia_mod_storage_keep', '{"k":1}');
        localStorage.setItem('folia_mobile_qq_cred_v2', 'keep-secret');

        const res = await importCloudSyncSnapshot({
            schema: 'folia-cloud-sync/v2',
            exportedAt: new Date().toISOString(),
            sourcePlatform: 'openharmony-mobile',
            includeSecrets: false,
            localStorage: {
                folia_mod_storage_keep: '{"k":2}',
            },
            pureMods: [],
        }, 'overwrite');

        expect(res.ok).toBe(true);
        expect(localStorage.getItem('folia_mobile_qq_api_base')).toBeNull();
        expect(localStorage.getItem('folia_mod_storage_alpha')).toBeNull();
        expect(localStorage.getItem('folia_mod_storage_keep')).toBe('{"k":2}');
        expect(localStorage.getItem('folia_mobile_qq_cred_v2')).toBe('keep-secret');
        expect(vaultSet).toHaveBeenCalledWith('folia_mod_storage_keep', '{"k":2}');
        expect(vaultRemove).toHaveBeenCalledWith('folia_mobile_qq_api_base');
        expect(vaultRemove).toHaveBeenCalledWith('folia_mod_storage_alpha');
        expect(vaultRemove).not.toHaveBeenCalledWith('folia_mod_storage_keep');
        expect(vaultRemove).not.toHaveBeenCalledWith('folia_mobile_qq_cred_v2');
    });
});
