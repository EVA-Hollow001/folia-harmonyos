import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { zlib, BusinessError } from '@kit.BasicServicesKit';

export interface MobileModManifest {
  id: string;
  name: string;
  version: string;
  author?: string;
  description?: string;
  client?: string;
  main?: string;
  permissions?: string[];
  kind?: string;
  folium?: number;
  experimental?: string[];
  embedOrigins?: string[];
}

export interface MobileModEntry {
  id: string;
  name: string;
  version: string;
  author: string | null;
  description: string | null;
  enabled: boolean;
  clientUrl: string | null;
  permissions: string[];
  hasMain: boolean;
  status: string;
  error: string | null;
  folium: number;
  experimental: string[];
  embedOrigins: string[];
}

export interface MobileModInstallResult {
  ok: boolean;
  id?: string;
  error?: string;
}

export interface MobileModBundleItem {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  files: Record<string, string>;
}

export interface MobileModBundleImportResult {
  ok: boolean;
  imported: number;
}

interface StoredRegistry {
  enabled: Record<string, boolean>;
}

const REGISTRY_FILE = 'registry.json';
const MOBILE_DEFAULT_OFF_MODS: string[] = [
  'lyrics-list',
  'more-progress-buttons',
  'control-bar-tweaks',
  'antialias-ssaa-msaa',
  'particles3d',
  'molten-iron-fireworks',
];
const MAX_FILE_CACHE_BYTES = 256 * 1024;
const MAX_FILE_CACHE_ENTRIES = 64;

export class MobileModStore {
  private context: common.UIAbilityContext | null = null;
  private modsDir: string = '';
  private fileCache: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();

  private clearFileCache(): void {
    this.fileCache.clear();
  }

  init(context: common.UIAbilityContext): void {
    this.context = context;
    this.modsDir = `${context.filesDir}/mobile-mods`;
    this.ensureDir(this.modsDir);
  }

  private ensureDir(dir: string): void {
    try {
      if (!fs.accessSync(dir)) {
        fs.mkdirSync(dir);
      }
    } catch {
      try {
        fs.mkdirSync(dir);
      } catch {
        // ignore
      }
    }
  }

  private ensureDirRecursive(dirPath: string): void {
    const normalized = dirPath.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normalized) return;
    const parts = normalized.split('/');
    let current = normalized.startsWith('/') ? '' : parts[0];
    const startIdx = normalized.startsWith('/') ? 1 : 1;
    for (let i = startIdx; i < parts.length; i++) {
      if (!parts[i]) continue;
      current = current ? `${current}/${parts[i]}` : `/${parts[i]}`;
      this.ensureDir(current);
    }
  }

  private collectTextFiles(rootDir: string, subRel: string, out: Record<string, string>): void {
    const dir = subRel ? `${rootDir}/${subRel}` : rootDir;
    let names: string[] = [];
    try {
      names = fs.listFileSync(dir);
    } catch {
      return;
    }
    for (let i = 0; i < names.length; i++) {
      const fname = names[i];
      if (!fname || fname === 'node_modules' || fname.startsWith('.')) continue;
      const rel = subRel ? `${subRel}/${fname}` : fname;
      const fpath = `${rootDir}/${rel}`;
      try {
        const st = fs.statSync(fpath);
        if (st.isDirectory()) {
          this.collectTextFiles(rootDir, rel, out);
          continue;
        }
        if (st.size > 12 * 1024 * 1024) continue;
        const lower = fname.toLowerCase();
        if (
          lower.endsWith('.json') ||
          lower.endsWith('.mjs') ||
          lower.endsWith('.js') ||
          lower.endsWith('.css') ||
          lower.endsWith('.txt') ||
          lower.endsWith('.md') ||
          lower.endsWith('.svg')
        ) {
          out[rel] = fs.readTextSync(fpath);
        }
      } catch {
        // skip
      }
    }
  }

  private readRegistry(): StoredRegistry {
    const p = `${this.modsDir}/${REGISTRY_FILE}`;
    try {
      if (!fs.accessSync(p)) return { enabled: {} };
      const text = fs.readTextSync(p);
      const parsed = JSON.parse(text) as StoredRegistry;
      return { enabled: parsed?.enabled ?? {} };
    } catch {
      return { enabled: {} };
    }
  }

  private writeRegistry(reg: StoredRegistry): void {
    const p = `${this.modsDir}/${REGISTRY_FILE}`;
    try {
      const f = fs.openSync(p, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      fs.writeSync(f.fd, JSON.stringify(reg, null, 2));
      fs.closeSync(f);
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaMods] writeRegistry err: ${e?.message ?? ''}`);
    }
  }

  listMods(): MobileModEntry[] {
    if (!this.modsDir) return [];
    const reg = this.readRegistry();
    const out: MobileModEntry[] = [];
    try {
      const names = fs.listFileSync(this.modsDir);
      for (let i = 0; i < names.length; i++) {
        const dirName = names[i];
        if (dirName === REGISTRY_FILE || dirName.startsWith('.')) continue;
        const manifestPath = `${this.modsDir}/${dirName}/mod.json`;
        try {
          if (!fs.accessSync(manifestPath)) continue;
          const m = JSON.parse(fs.readTextSync(manifestPath)) as MobileModManifest;
          if (!m || !m.id || !m.name) continue;
          const explicit = reg.enabled[m.id];
          const enabled = explicit !== undefined ? explicit !== false : (MOBILE_DEFAULT_OFF_MODS.indexOf(m.id) < 0);
          const hasMain = Boolean(m.main);
          const clientFile = m.client ?? '';
          out.push({
            id: m.id,
            name: m.name,
            version: m.version ?? '1.0.0',
            author: m.author ?? null,
            description: m.description ?? null,
            enabled,
            clientUrl: clientFile ? `https://folia.local/mobile-mods/${m.id}/${clientFile}` : null,
            permissions: Array.isArray(m.permissions) ? m.permissions : [],
            hasMain,
            status: hasMain && !clientFile ? 'error' : (enabled ? 'loaded' : 'disabled'),
            error: hasMain && !clientFile ? '该模组依赖桌面 Node 后端，手机端仅支持纯前端模组' : null,
            folium: typeof m.folium === 'number' ? m.folium : 1,
            experimental: Array.isArray(m.experimental) ? m.experimental : [],
            embedOrigins: Array.isArray(m.embedOrigins) ? m.embedOrigins : [],
          });
        } catch {
          // skip invalid mod dir
        }
      }
    } catch {
      // ignore empty dir
    }
    return out;
  }

  setModEnabled(modId: string, enabled: boolean): MobileModEntry[] {
    const reg = this.readRegistry();
    reg.enabled[modId] = enabled;
    this.writeRegistry(reg);
    return this.listMods();
  }

  private removeDirRecursive(dirPath: string): void {
    try {
      if (!fs.accessSync(dirPath)) return;
    } catch {
      return;
    }
    let entries: string[] = [];
    try {
      entries = fs.listFileSync(dirPath);
    } catch {
      entries = [];
    }
    for (let i = 0; i < entries.length; i++) {
      const child = `${dirPath}/${entries[i]}`;
      try {
        const st = fs.statSync(child);
        if (st.isDirectory()) {
          this.removeDirRecursive(child);
        } else {
          fs.unlinkSync(child);
        }
      } catch {
        try {
          fs.unlinkSync(child);
        } catch {
          // ignore single entry removal failure
        }
      }
    }
    try {
      fs.rmdirSync(dirPath);
    } catch {
      // ignore
    }
  }

  uninstallMod(modId: string): MobileModEntry[] {
    if (!modId || modId.indexOf('/') >= 0 || modId.indexOf('\\') >= 0 || modId.indexOf('..') >= 0) {
      return this.listMods();
    }
    const dir = `${this.modsDir}/${modId}`;
    this.clearFileCache();
    this.removeDirRecursive(dir);
    const reg = this.readRegistry();
    const nextEnabled: Record<string, boolean> = {};
    const keys = Object.keys(reg.enabled);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k !== modId) {
        nextEnabled[k] = reg.enabled[k];
      }
    }
    this.writeRegistry({ enabled: nextEnabled });
    return this.listMods();
  }

  async installFromPickedZip(): Promise<MobileModInstallResult> {
    if (!this.context || !this.modsDir) {
      const fail: MobileModInstallResult = { ok: false, error: 'mod store not ready' };
      return fail;
    }
    try {
      const docPicker = new picker.DocumentViewPicker(this.context);
      const opts = new picker.DocumentSelectOptions();
      opts.maxSelectNumber = 1;
      opts.fileSuffixFilters = ['.zip'];
      const uris = await docPicker.select(opts);
      if (!uris || uris.length === 0) {
        const cancel: MobileModInstallResult = { ok: false, error: 'cancelled' };
        return cancel;
      }

      const tmpZip = `${this.context.cacheDir}/mod_import_${Date.now()}.zip`;
      const src = fs.openSync(uris[0], fs.OpenMode.READ_ONLY);
      const dst = fs.openSync(tmpZip, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      const buf = new ArrayBuffer(64 * 1024);
      let readLen = fs.readSync(src.fd, buf);
      while (readLen > 0) {
        fs.writeSync(dst.fd, buf, { length: readLen });
        readLen = fs.readSync(src.fd, buf);
      }
      fs.closeSync(src);
      fs.closeSync(dst);

      const tmpOut = `${this.context.cacheDir}/mod_extract_${Date.now()}`;
      this.ensureDir(tmpOut);
      await zlib.decompressFile(tmpZip, tmpOut);
      try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }

      let modRoot = tmpOut;
      let manifestPath = `${modRoot}/mod.json`;
      let hasManifest = false;
      try { hasManifest = fs.accessSync(manifestPath); } catch { hasManifest = false; }
      if (!hasManifest) {
        // 兼容常见嵌套单层目录 ZIP（如 GitHub Release 压缩包）
        try {
          const topItems = fs.listFileSync(tmpOut);
          const subDirs: string[] = [];
          for (let i = 0; i < topItems.length; i++) {
            const name = topItems[i];
            if (name === '__MACOSX' || name.startsWith('.')) continue;
            const child = `${tmpOut}/${name}`;
            try {
              if (fs.statSync(child).isDirectory()) subDirs.push(child);
            } catch { /* ignore */ }
          }
          if (subDirs.length === 1) {
            const nestedManifest = `${subDirs[0]}/mod.json`;
            if (fs.accessSync(nestedManifest)) {
              modRoot = subDirs[0];
              manifestPath = nestedManifest;
              hasManifest = true;
            }
          }
        } catch { /* ignore */ }
      }
      if (!hasManifest) {
        this.removeDirRecursive(tmpOut);
        const miss: MobileModInstallResult = { ok: false, error: '压缩包根目录缺少 mod.json' };
        return miss;
      }
      const manifest = JSON.parse(fs.readTextSync(manifestPath)) as MobileModManifest;
      if (!manifest.id || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.id)) {
        this.removeDirRecursive(tmpOut);
        const badId: MobileModInstallResult = { ok: false, error: 'mod.json 中的 id 不合法' };
        return badId;
      }
      if (!manifest.client && manifest.main) {
        this.removeDirRecursive(tmpOut);
        const nodeOnly: MobileModInstallResult = { ok: false, error: '该模组依赖桌面 Node 后端，手机端仅支持纯前端模组' };
        return nodeOnly;
      }

      const targetDir = `${this.modsDir}/${manifest.id}`;
      this.removeDirRecursive(targetDir);
      fs.moveDirSync(modRoot, targetDir);
      if (modRoot !== tmpOut) {
        this.removeDirRecursive(tmpOut);
      }

      const reg = this.readRegistry();
      reg.enabled[manifest.id] = true;
      this.writeRegistry(reg);
      this.clearFileCache();
      const okRes: MobileModInstallResult = { ok: true, id: manifest.id };
      return okRes;
    } catch (err) {
      const e = err as BusinessError;
      const errRes: MobileModInstallResult = { ok: false, error: e?.message ?? String(err) };
      return errRes;
    }
  }

  exportModsBundle(): MobileModBundleItem[] {
    if (!this.modsDir) return [];
    const reg = this.readRegistry();
    const out: MobileModBundleItem[] = [];
    try {
      const names = fs.listFileSync(this.modsDir);
      for (let i = 0; i < names.length; i++) {
        const dirName = names[i];
        if (dirName === REGISTRY_FILE || dirName.startsWith('.')) continue;
        const dir = `${this.modsDir}/${dirName}`;
        const manifestPath = `${dir}/mod.json`;
        try {
          if (!fs.accessSync(manifestPath)) continue;
          const m = JSON.parse(fs.readTextSync(manifestPath)) as MobileModManifest;
          if (!m || !m.id || !m.name) continue;
          const files: Record<string, string> = {};
          this.collectTextFiles(dir, '', files);
          out.push({
            id: m.id,
            name: m.name,
            version: m.version ?? '1.0.0',
            enabled: reg.enabled[m.id] !== false,
            files,
          });
        } catch {
          // skip
        }
      }
    } catch {
      // ignore
    }
    return out;
  }

  importModsBundle(items: MobileModBundleItem[]): MobileModBundleImportResult {
    if (!this.modsDir) {
      const emptyRes: MobileModBundleImportResult = { ok: false, imported: 0 };
      return emptyRes;
    }
    const reg = this.readRegistry();
    const b64Helper = new util.Base64Helper();
    let imported = 0;
    for (let i = 0; i < items.length; i++) {
      const mod = items[i];
      if (!mod || !mod.id || !/^[a-z0-9][a-z0-9-]*$/i.test(mod.id) || !mod.files) continue;
      const manifestText = mod.files['mod.json'];
      if (manifestText && !manifestText.startsWith('b64:')) {
        try {
          const parsedManifest = JSON.parse(manifestText) as MobileModManifest;
          if (parsedManifest.main && !parsedManifest.client) {
            continue;
          }
        } catch {
          // ignore malformed manifest
        }
      }
      const targetDir = `${this.modsDir}/${mod.id}`;
      this.ensureDir(targetDir);
      const relKeys = Object.keys(mod.files);
      for (let j = 0; j < relKeys.length; j++) {
        const rel = relKeys[j].replace(/\\/g, '/').replace(/\.\./g, '').replace(/^\/+/, '');
        if (!rel || rel.endsWith('/')) continue;
        const full = `${targetDir}/${rel}`;
        const slash = full.lastIndexOf('/');
        if (slash > 0) {
          this.ensureDirRecursive(full.substring(0, slash));
        }
        try {
          const content = mod.files[relKeys[j]];
          const f = fs.openSync(full, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
          if (typeof content === 'string' && content.startsWith('b64:')) {
            const rawBytes = b64Helper.decodeSync(content.substring(4));
            const rawBuf = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
            fs.writeSync(f.fd, rawBuf);
          } else {
            fs.writeSync(f.fd, content);
          }
          fs.closeSync(f);
        } catch {
          // skip
        }
      }
      reg.enabled[mod.id] = MOBILE_DEFAULT_OFF_MODS.indexOf(mod.id) >= 0 ? false : (mod.enabled !== false);
      imported += 1;
    }
    this.writeRegistry(reg);
    this.clearFileCache();
    const okRes: MobileModBundleImportResult = { ok: true, imported };
    return okRes;
  }

  readModFile(modId: string, relPath: string): ArrayBuffer | null {
    const cleanRel = relPath.replace(/\.\./g, '').replace(/^\/+/, '');
    const cacheKey = `${modId}/${cleanRel}`;
    const cached = this.fileCache.get(cacheKey);
    if (cached) {
      // Refresh LRU order
      this.fileCache.delete(cacheKey);
      this.fileCache.set(cacheKey, cached);
      return cached.slice(0);
    }
    const full = `${this.modsDir}/${modId}/${cleanRel}`;
    try {
      if (!fs.accessSync(full)) return null;
      const f = fs.openSync(full, fs.OpenMode.READ_ONLY);
      const stat = fs.statSync(f.fd);
      const buf = new ArrayBuffer(stat.size);
      fs.readSync(f.fd, buf, { offset: 0, length: stat.size });
      fs.closeSync(f);
      if (stat.size > 0 && stat.size <= MAX_FILE_CACHE_BYTES) {
        if (this.fileCache.size >= MAX_FILE_CACHE_ENTRIES) {
          const oldestKey = this.fileCache.keys().next().value as string | undefined;
          if (oldestKey) this.fileCache.delete(oldestKey);
        }
        this.fileCache.set(cacheKey, buf.slice(0));
      }
      return buf;
    } catch {
      return null;
    }
  }
}
