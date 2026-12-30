import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { BusinessError } from '@kit.BasicServicesKit';

const STORE_NAME = 'folia_mobile_vault';

export class PreferencesVault {
  private prefs: preferences.Preferences | null = null;

  async init(context: common.UIAbilityContext): Promise<void> {
    if (this.prefs) return;
    try {
      this.prefs = await preferences.getPreferences(context, { name: STORE_NAME });
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaVault] init failed: ${e?.code} ${e?.message}`);
    }
  }

  async get(key: string): Promise<string | null> {
    if (!this.prefs) return null;
    try {
      const val = await this.prefs.get(key, '');
      const has = await this.prefs.has(key);
      if (!has) return null;
      return String(val);
    } catch {
      return null;
    }
  }

  async set(key: string, value: string): Promise<boolean> {
    if (!this.prefs) return false;
    try {
      await this.prefs.put(key, value);
      await this.prefs.flush();
      return true;
    } catch {
      return false;
    }
  }

  async remove(key: string): Promise<boolean> {
    if (!this.prefs) return false;
    try {
      await this.prefs.delete(key);
      await this.prefs.flush();
      return true;
    } catch {
      return false;
    }
  }

  async getAll(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (!this.prefs) return out;
    try {
      const allObj = await this.prefs.getAll();
      const keys = Object.keys(allObj);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = (allObj as Record<string, Object>)[k];
        out[k] = v !== undefined && v !== null ? String(v) : '';
      }
    } catch {
      // ignore
    }
    return out;
  }
}
