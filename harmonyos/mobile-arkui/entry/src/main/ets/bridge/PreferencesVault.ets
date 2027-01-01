import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

const STORE_NAME = 'folia_mobile_vault';
const FILE_REF_PREFIX = '__FOLIA_VAULT_FILE__:';
const INLINE_LIMIT_BYTES = 7000;

function blobNameForKey(key: string): string {
  // FNV-1a 双哈希 + 长度，生成不含特殊字符的稳定沙箱文件名
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `vb_${p1}_${p2}_${key.length}.txt`;
}

export class PreferencesVault {
  private prefs: preferences.Preferences | null = null;
  private blobDir: string = '';

  async init(context: common.UIAbilityContext): Promise<void> {
    if (!this.blobDir) {
      this.blobDir = `${context.filesDir}/vault_blobs`;
      try {
        if (!fs.accessSync(this.blobDir)) {
          fs.mkdirSync(this.blobDir);
        }
      } catch {
        try { fs.mkdirSync(this.blobDir); } catch { /* ignore */ }
      }
    }
    if (this.prefs) return;
    try {
      this.prefs = await preferences.getPreferences(context, { name: STORE_NAME });
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaVault] init failed: ${e?.code} ${e?.message}`);
    }
  }

  private resolveStoredValue(raw: string): string | null {
    if (raw.startsWith(FILE_REF_PREFIX)) {
      if (!this.blobDir) return null;
      const fname = raw.substring(FILE_REF_PREFIX.length).trim();
      if (!fname || fname.indexOf('/') >= 0 || fname.indexOf('\\') >= 0 || fname.indexOf('..') >= 0) {
        return null;
      }
      const fp = `${this.blobDir}/${fname}`;
      try {
        return fs.readTextSync(fp);
      } catch (err) {
        const e = err as BusinessError;
        console.warn(`[FoliaVault] read blob failed (${fname}): ${e?.code} ${e?.message}`);
        return null;
      }
    }
    return raw;
  }

  private unlinkBlobQuiet(fname: string): void {
    if (!this.blobDir || !fname || fname.indexOf('/') >= 0 || fname.indexOf('\\') >= 0 || fname.indexOf('..') >= 0) {
      return;
    }
    try {
      const fp = `${this.blobDir}/${fname}`;
      if (fs.accessSync(fp)) {
        fs.unlinkSync(fp);
      }
    } catch {
      // ignore missing file
    }
  }

  async get(key: string): Promise<string | null> {
    if (!this.prefs) return null;
    try {
      const has = await this.prefs.has(key);
      if (!has) return null;
      const val = await this.prefs.get(key, '');
      return this.resolveStoredValue(String(val));
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaVault] get failed (${key}): ${e?.code} ${e?.message}`);
      return null;
    }
  }

  async set(key: string, value: string): Promise<boolean> {
    if (!this.prefs) return false;
    try {
      const byteLen = new util.TextEncoder().encodeInto(value).byteLength;
      if (byteLen > INLINE_LIMIT_BYTES && this.blobDir) {
        let prevBlobName = '';
        try {
          const prev = await this.prefs.get(key, '');
          const prevStr = String(prev);
          if (prevStr.startsWith(FILE_REF_PREFIX)) {
            prevBlobName = prevStr.substring(FILE_REF_PREFIX.length).trim();
          }
        } catch {
          // ignore
        }
        const nonce = `${Date.now()}_${Math.floor(Math.random() * 1000000)}`;
        const fname = `${blobNameForKey(key)}_${nonce}`;
        const fp = `${this.blobDir}/${fname}`;
        const tmpFp = `${fp}.tmp`;
        let f: fs.File | null = null;
        try {
          f = fs.openSync(tmpFp, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
          fs.writeSync(f.fd, value);
          fs.closeSync(f);
          f = null;
          fs.renameSync(tmpFp, fp);
        } catch (writeErr) {
          if (f) {
            try { fs.closeSync(f); } catch { /* ignore */ }
            f = null;
          }
          try { if (fs.accessSync(tmpFp)) fs.unlinkSync(tmpFp); } catch { /* ignore */ }
          throw writeErr as Error;
        }
        await this.prefs.put(key, `${FILE_REF_PREFIX}${fname}`);
        await this.prefs.flush();
        if (prevBlobName && prevBlobName !== fname) {
          this.unlinkBlobQuiet(prevBlobName);
        }
        return true;
      }
      // 小值内联写回 preferences，并清理可能遗留的旧 blob 文件
      try {
        const prev = await this.prefs.get(key, '');
        const prevStr = String(prev);
        if (prevStr.startsWith(FILE_REF_PREFIX)) {
          this.unlinkBlobQuiet(prevStr.substring(FILE_REF_PREFIX.length).trim());
        }
      } catch {
        // ignore cleanup check failure
      }
      await this.prefs.put(key, value);
      await this.prefs.flush();
      return true;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaVault] set failed (${key}, len=${value.length}): ${e?.code} ${e?.message}`);
      return false;
    }
  }

  async remove(key: string): Promise<boolean> {
    if (!this.prefs) return false;
    try {
      try {
        const has = await this.prefs.has(key);
        if (has) {
          const prevStr = String(await this.prefs.get(key, ''));
          if (prevStr.startsWith(FILE_REF_PREFIX)) {
            this.unlinkBlobQuiet(prevStr.substring(FILE_REF_PREFIX.length).trim());
          }
        }
      } catch {
        // ignore cleanup error
      }
      await this.prefs.delete(key);
      await this.prefs.flush();
      return true;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaVault] remove failed (${key}): ${e?.code} ${e?.message}`);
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
        const rawStr = v !== undefined && v !== null ? String(v) : '';
        const resolved = this.resolveStoredValue(rawStr);
        if (resolved !== null) {
          out[k] = resolved;
        }
      }
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaVault] getAll failed: ${e?.code} ${e?.message}`);
    }
    return out;
  }
}
