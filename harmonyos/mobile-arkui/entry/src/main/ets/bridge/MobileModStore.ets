import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { zlib, BusinessError } from '@kit.BasicServicesKit';

export interface MobileModManifestSource {
  id: string;
  name?: string | Record<string, string>;
  displayName?: string | Record<string, string>;
  requires?: string[];
  keepForMatching?: boolean;
}

export interface MobileModManifest {
  id: string;
  name: string | Record<string, string>;
  version: string;
  author?: string;
  description?: string | Record<string, string>;
  client?: string;
  main?: string;
  icon?: string;
  preview?: string;
  permissions?: string[];
  kind?: string;
  defaultEnabled?: boolean;
  folium?: number;
  experimental?: string[];
  embedOrigins?: string[];
  sources?: MobileModManifestSource[];
}

export interface MobileModSourceEntry {
  localId: string;
  id: string;
  name?: string;
  state: string;
  requires?: string[];
  keepForMatching?: boolean;
}

export interface MobileModEntry {
  id: string;
  name: string;
  version: string;
  author: string | null;
  description: string | null;
  enabled: boolean;
  clientUrl: string | null;
  iconUrl?: string | null;
  previewUrl?: string | null;
  permissions: string[];
  hasMain: boolean;
  status: string;
  error: string | null;
  folium: number;
  experimental: string[];
  embedOrigins: string[];
  kind: string;
  sources?: MobileModSourceEntry[];
  builtin?: boolean;
}

interface BuiltinModIndexItem {
  id: string;
  name: string;
  version: string;
  author?: string | null;
  description?: string | null;
  client?: string | null;
  icon?: string | null;
  preview?: string | null;
  hasMain?: boolean;
  permissions?: string[];
  kind?: string;
  defaultEnabled?: boolean;
  folium?: number;
  experimental?: string[];
  embedOrigins?: string[];
  sources?: MobileModSourceEntry[];
}

interface BuiltinModIndex {
  bundleVersion: string;
  generatedAt?: string;
  mods: BuiltinModIndexItem[];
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
  uninstalled?: string[];
}

function normalizePermissions(raw: string[] | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    let p = raw[i];
    if (p === 'ui.stage') p = 'stageLayers';
    else if (p === 'runtime.playback') p = 'playback.read';
    if (p && out.indexOf(p) < 0) out.push(p);
  }
  return out;
}

function removeFromList(list: string[], target: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] !== target) out.push(list[i]);
  }
  return out;
}

const REGISTRY_FILE = 'registry.json';
const BUILTIN_VERSION_FILE = '.builtin-bundle-version';
const MOBILE_DEFAULT_OFF_MODS: string[] = [
  'lyrics-list',
  'more-progress-buttons',
  'control-bar-tweaks',
  'antialias-ssaa-msaa',
  'particles3d',
  'molten-iron-fireworks',
  'sonic-bg',
  'blank',
  'sample-aurora-visualizer',
  'sample-progress-bar',
  'remote-window-kit',
  'transparent-mov-export',
  'just-enough-setting-steam',
  'workbuddy-bridge',
  'cloud-cache',
  'bilibili',
  'lx-music-source',
  'lxpro-music',
  'folium-netease',
  'kugou-concept',
  'kuwo-music',
  'youtube-music-plus',
];
const DESKTOP_ONLY_OFF_MODS: string[] = [
  'remote-window-kit',
  'transparent-mov-export',
  'just-enough-setting-steam',
  'workbuddy-bridge',
];
const OBSOLETE_REMOVED_MODS: string[] = [
  'sample-progress-bar',
  'kugou-mv-cinema',
];
const MOBILE_PROTECTED_BUILTIN_MODS: string[] = [
  'album-wall-folia',
  'folia-wallpaper-enhanced',
  'particles3d',
  'sonic-bg',
  'antialias-ssaa-msaa',
  'spectrum-visualizer',
  'ohos-hw-center',
];
const MAX_FILE_CACHE_BYTES = 256 * 1024;
const MAX_FILE_CACHE_ENTRIES = 64;

function pickLocaleText(val: string | Record<string, string> | undefined | null, fallback: string): string {
  if (!val) return fallback;
  if (typeof val === 'string') return val;
  return val['zh-CN'] ?? val['zh'] ?? val['en'] ?? fallback;
}

export class MobileModStore {
  private context: common.UIAbilityContext | null = null;
  private modsDir: string = '';
  private builtinIndex: BuiltinModIndex | null = null;
  private fileCache: Map<string, ArrayBuffer> = new Map<string, ArrayBuffer>();

  private clearFileCache(): void {
    this.fileCache.clear();
  }

  init(context: common.UIAbilityContext): void {
    this.context = context;
    this.modsDir = `${context.filesDir}/mobile-mods`;
    this.ensureDir(this.modsDir);
    this.loadBuiltinIndex();
  }

  private loadBuiltinIndex(): void {
    if (!this.context) return;
    try {
      const raw: Uint8Array = this.context.resourceManager.getRawFileContentSync('mobile-mods/builtin-index.json');
      const text = util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(raw);
      const parsed = JSON.parse(text) as BuiltinModIndex;
      if (parsed && Array.isArray(parsed.mods)) {
        this.builtinIndex = parsed;
        this.clearStaleBuiltinDiskCopies(parsed);
      }
    } catch {
      this.builtinIndex = null;
    }
  }

  private clearStaleBuiltinDiskCopies(idx: BuiltinModIndex): void {
    const versionFile = `${this.modsDir}/${BUILTIN_VERSION_FILE}`;
    let prevVersion = '';
    try {
      if (fs.accessSync(versionFile)) {
        prevVersion = fs.readTextSync(versionFile).trim();
      }
    } catch {
      prevVersion = '';
    }
    if (prevVersion === idx.bundleVersion) return;

    // Remove stale disk copies for mods now shipped cleanly inside rawfile/mobile-mods
    // and obsolete deleted mods, and reset builtin registry entries to tablet-aligned defaults
    // while preserving any non-builtin user-installed mod entries!
    const builtinIdSet = new Set<string>();
    const reg = this.readRegistry();
    const nextEnabled: Record<string, boolean> = {};
    for (let i = 0; i < idx.mods.length; i++) {
      const b = idx.mods[i];
      const id = b.id;
      if (!id || id.indexOf('/') >= 0 || id.indexOf('..') >= 0) continue;
      builtinIdSet.add(id);
      this.removeDirRecursive(`${this.modsDir}/${id}`);
      if (DESKTOP_ONLY_OFF_MODS.indexOf(id) >= 0) {
        nextEnabled[id] = false;
      } else if (reg.enabled[id] !== undefined) {
        nextEnabled[id] = reg.enabled[id] !== false;
      } else if (b.defaultEnabled !== undefined) {
        nextEnabled[id] = b.defaultEnabled === true;
      } else {
        nextEnabled[id] = MOBILE_DEFAULT_OFF_MODS.indexOf(id) < 0;
      }
    }
    for (let i = 0; i < OBSOLETE_REMOVED_MODS.length; i++) {
      this.removeDirRecursive(`${this.modsDir}/${OBSOLETE_REMOVED_MODS[i]}`);
    }
    const prevKeys = Object.keys(reg.enabled);
    for (let i = 0; i < prevKeys.length; i++) {
      const k = prevKeys[i];
      if (!builtinIdSet.has(k) && OBSOLETE_REMOVED_MODS.indexOf(k) < 0) {
        nextEnabled[k] = DESKTOP_ONLY_OFF_MODS.indexOf(k) >= 0 ? false : reg.enabled[k];
      }
    }
    this.writeRegistry({ enabled: nextEnabled, uninstalled: reg.uninstalled ?? [] });
    let vf: fs.File | null = null;
    try {
      vf = fs.openSync(versionFile, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      fs.writeSync(vf.fd, idx.bundleVersion);
    } catch {
      // ignore
    } finally {
      if (vf) {
        try { fs.closeSync(vf); } catch { /* ignore */ }
      }
    }
    this.clearFileCache();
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

  private isBinaryResource(lower: string): boolean {
    return lower.endsWith('.png')
      || lower.endsWith('.jpg')
      || lower.endsWith('.jpeg')
      || lower.endsWith('.webp')
      || lower.endsWith('.gif')
      || lower.endsWith('.ico')
      || lower.endsWith('.woff')
      || lower.endsWith('.woff2')
      || lower.endsWith('.ttf')
      || lower.endsWith('.wasm');
  }

  private readAllBytes(fpath: string, size: number): ArrayBuffer | null {
    let f: fs.File | null = null;
    try {
      f = fs.openSync(fpath, fs.OpenMode.READ_ONLY);
      if (size <= 0) return new ArrayBuffer(0);
      const buf = new ArrayBuffer(size);
      const outBytes = new Uint8Array(buf);
      const chunk = new ArrayBuffer(Math.min(size, 262144));
      let totalRead = 0;
      while (totalRead < size) {
        const toRead = Math.min(size - totalRead, 262144);
        const n = fs.readSync(f.fd, chunk, { offset: totalRead, length: toRead });
        if (n <= 0) break;
        outBytes.set(new Uint8Array(chunk, 0, n), totalRead);
        totalRead += n;
      }
      return totalRead < size ? buf.slice(0, totalRead) : buf;
    } catch {
      return null;
    } finally {
      if (f) {
        try { fs.closeSync(f); } catch { /* ignore */ }
      }
    }
  }

  private collectModFiles(rootDir: string, subRel: string, out: Record<string, string>, b64Helper: util.Base64Helper): void {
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
          this.collectModFiles(rootDir, rel, out, b64Helper);
          continue;
        }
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
          if (st.size > 12 * 1024 * 1024) continue;
          out[rel] = fs.readTextSync(fpath);
        } else if (this.isBinaryResource(lower)) {
          if (st.size > 4 * 1024 * 1024) continue;
          const bytesBuf = this.readAllBytes(fpath, st.size);
          if (bytesBuf) {
            out[rel] = `b64:${b64Helper.encodeToStringSync(new Uint8Array(bytesBuf))}`;
          }
        }
      } catch {
        // skip
      }
    }
  }

  private readRegistry(): StoredRegistry {
    const p = `${this.modsDir}/${REGISTRY_FILE}`;
    try {
      if (!fs.accessSync(p)) return { enabled: {}, uninstalled: [] };
      const text = fs.readTextSync(p);
      const parsed = JSON.parse(text) as StoredRegistry;
      const uninstalled: string[] = Array.isArray(parsed?.uninstalled) ? parsed.uninstalled : [];
      return { enabled: parsed?.enabled ?? {}, uninstalled };
    } catch {
      return { enabled: {}, uninstalled: [] };
    }
  }

  private writeRegistry(reg: StoredRegistry): void {
    const p = `${this.modsDir}/${REGISTRY_FILE}`;
    const tmp = `${p}.tmp`;
    let f: fs.File | null = null;
    try {
      f = fs.openSync(tmp, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      fs.writeSync(f.fd, JSON.stringify(reg, null, 2));
      fs.closeSync(f);
      f = null;
      fs.renameSync(tmp, p);
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaMods] writeRegistry err: ${e?.message ?? ''}`);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    } finally {
      if (f) {
        try { fs.closeSync(f); } catch { /* ignore */ }
      }
    }
  }

  listMods(): MobileModEntry[] {
    if (!this.modsDir) return [];
    const reg = this.readRegistry();
    const uninstalledSet = new Set<string>(reg.uninstalled ?? []);
    const byId: Map<string, MobileModEntry> = new Map<string, MobileModEntry>();

    // 1. Seed with built-in mods packed inside HAP rawfile/mobile-mods
    if (this.builtinIndex && Array.isArray(this.builtinIndex.mods)) {
      for (let i = 0; i < this.builtinIndex.mods.length; i++) {
        const b = this.builtinIndex.mods[i];
        if (!b || !b.id) continue;
        if (uninstalledSet.has(b.id)) continue;
        const explicit = reg.enabled[b.id];
        const enabled = explicit !== undefined
          ? explicit !== false
          : (b.defaultEnabled !== undefined ? b.defaultEnabled === true : (MOBILE_DEFAULT_OFF_MODS.indexOf(b.id) < 0));
        const clientFile = b.client ?? '';
        const iconFile = b.icon ?? '';
        const previewFile = b.preview ?? '';
        const verTag = encodeURIComponent(this.builtinIndex?.bundleVersion ?? '1');
        const hasMain = b.hasMain === true;
        const isSource = b.kind === 'source' || (Array.isArray(b.sources) && b.sources.length > 0);
        const entry: MobileModEntry = {
          id: b.id,
          name: b.name || b.id,
          version: b.version || '1.0.0',
          author: b.author ?? null,
          description: b.description ?? null,
          enabled,
          clientUrl: clientFile ? `https://folia.local/mobile-mods/${b.id}/${clientFile}?v=${verTag}` : null,
          iconUrl: iconFile ? `https://folia.local/mobile-mods/${b.id}/${iconFile}?v=${verTag}` : null,
          previewUrl: previewFile ? `https://folia.local/mobile-mods/${b.id}/${previewFile}?v=${verTag}` : null,
          permissions: normalizePermissions(b.permissions),
          hasMain,
          status: !clientFile ? 'error' : (enabled ? 'loaded' : 'disabled'),
          error: !clientFile ? '该模组缺少移动端入口文件' : null,
          folium: typeof b.folium === 'number' ? b.folium : 1,
          experimental: Array.isArray(b.experimental) ? b.experimental : [],
          embedOrigins: Array.isArray(b.embedOrigins) ? b.embedOrigins : [],
          kind: isSource ? 'source' : 'standard',
          sources: Array.isArray(b.sources) ? b.sources : undefined,
          builtin: true,
        };
        byId.set(b.id, entry);
      }
    }

    // 2. Overlay user-installed mods from sandbox directory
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
          const iconFile = typeof m.icon === 'string' ? m.icon : '';
          const previewFile = typeof m.preview === 'string' ? m.preview : '';
          const diskVerTag = encodeURIComponent(m.version || '1');
          const mappedSources: MobileModSourceEntry[] | undefined = Array.isArray(m.sources)
            ? m.sources.map((s: MobileModManifestSource): MobileModSourceEntry => ({
                localId: s.id,
                id: `${m.id}:${s.id}`,
                name: pickLocaleText(s.name ?? s.displayName, s.id),
                state: 'enabled',
                requires: Array.isArray(s.requires) ? s.requires : [],
                keepForMatching: Boolean(s.keepForMatching),
              }))
            : undefined;
          const isDiskSource = m.kind === 'source' || (Array.isArray(m.sources) && m.sources.length > 0);
          const entry: MobileModEntry = {
            id: m.id,
            name: pickLocaleText(m.name, m.id),
            version: m.version ?? '1.0.0',
            author: m.author ?? null,
            description: pickLocaleText(m.description, '') || null,
            enabled,
            clientUrl: clientFile ? `https://folia.local/mobile-mods/${m.id}/${clientFile}?v=${diskVerTag}` : null,
            iconUrl: iconFile ? `https://folia.local/mobile-mods/${m.id}/${iconFile}?v=${diskVerTag}` : null,
            previewUrl: previewFile ? `https://folia.local/mobile-mods/${m.id}/${previewFile}?v=${diskVerTag}` : null,
            permissions: normalizePermissions(m.permissions),
            hasMain,
            status: !clientFile ? 'error' : (enabled ? 'loaded' : 'disabled'),
            error: !clientFile ? '该模组缺少移动端入口文件' : null,
            folium: typeof m.folium === 'number' ? m.folium : 1,
            experimental: Array.isArray(m.experimental) ? m.experimental : [],
            embedOrigins: Array.isArray(m.embedOrigins) ? m.embedOrigins : [],
            kind: isDiskSource ? 'source' : 'standard',
            sources: mappedSources,
            builtin: byId.has(m.id),
          };
          byId.set(m.id, entry);
        } catch {
          // skip invalid mod dir
        }
      }
    } catch {
      // ignore empty dir
    }

    const out: MobileModEntry[] = [];
    byId.forEach((v: MobileModEntry) => out.push(v));
    out.sort((a: MobileModEntry, b: MobileModEntry) => a.id.localeCompare(b.id));
    return out;
  }

  setModEnabled(modId: string, enabled: boolean): MobileModEntry[] {
    const reg = this.readRegistry();
    reg.enabled[modId] = enabled;
    this.writeRegistry(reg);
    return this.listMods();
  }

  private replaceDirAtomically(srcDir: string, targetDir: string): void {
    const backupDir = `${targetDir}.bak_${Date.now()}`;
    let hasBackup = false;
    try {
      if (fs.accessSync(targetDir)) {
        fs.renameSync(targetDir, backupDir);
        hasBackup = true;
      }
    } catch {
      hasBackup = false;
    }
    try {
      fs.moveDirSync(srcDir, targetDir);
    } catch (err) {
      if (hasBackup) {
        try {
          if (!fs.accessSync(targetDir)) {
            fs.renameSync(backupDir, targetDir);
          }
        } catch {
          // ignore rollback error
        }
      }
      const e = err as BusinessError;
      throw new Error(`替换模组目录失败: ${e?.message ?? String(err)}`);
    }
    if (hasBackup) {
      this.removeDirRecursive(backupDir);
    }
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

  private isBuiltinId(modId: string): boolean {
    if (!this.builtinIndex || !Array.isArray(this.builtinIndex.mods)) return false;
    for (let i = 0; i < this.builtinIndex.mods.length; i++) {
      if (this.builtinIndex.mods[i].id === modId) return true;
    }
    return false;
  }

  private sanitizeRelPath(rawRel: string): string {
    const normalized = rawRel.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.indexOf('\0') >= 0) return '';
    const segs = normalized.split('/');
    const out: string[] = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') return '';
      out.push(seg);
    }
    return out.join('/');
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
    const nextUninstalled: string[] = reg.uninstalled ? reg.uninstalled.slice() : [];
    if (this.isBuiltinId(modId) && nextUninstalled.indexOf(modId) < 0) {
      nextUninstalled.push(modId);
    }
    this.writeRegistry({ enabled: nextEnabled, uninstalled: nextUninstalled });
    return this.listMods();
  }

  restoreBuiltinMods(): MobileModEntry[] {
    const reg = this.readRegistry();
    this.writeRegistry({ enabled: reg.enabled, uninstalled: [] });
    this.clearFileCache();
    return this.listMods();
  }

  async installFromPickedZip(): Promise<MobileModInstallResult> {
    if (!this.context || !this.modsDir) {
      const fail: MobileModInstallResult = { ok: false, error: 'mod store not ready' };
      return fail;
    }
    let tmpZip = '';
    let tmpOut = '';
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

      tmpZip = `${this.context.cacheDir}/mod_import_${Date.now()}.zip`;
      let src: fs.File | null = null;
      let dst: fs.File | null = null;
      try {
        src = fs.openSync(uris[0], fs.OpenMode.READ_ONLY);
        dst = fs.openSync(tmpZip, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
        const buf = new ArrayBuffer(64 * 1024);
        let readLen = fs.readSync(src.fd, buf);
        while (readLen > 0) {
          fs.writeSync(dst.fd, buf, { length: readLen });
          readLen = fs.readSync(src.fd, buf);
        }
      } finally {
        if (src) { try { fs.closeSync(src); } catch { /* ignore */ } }
        if (dst) { try { fs.closeSync(dst); } catch { /* ignore */ } }
      }

      tmpOut = `${this.context.cacheDir}/mod_extract_${Date.now()}`;
      this.ensureDir(tmpOut);
      await zlib.decompressFile(tmpZip, tmpOut);
      try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }
      tmpZip = '';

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
      if (!manifest.client) {
        this.removeDirRecursive(tmpOut);
        const nodeOnly: MobileModInstallResult = {
          ok: false,
          error: manifest.main ? '该模组依赖桌面 Node 后端，手机端仅支持纯前端模组' : '该模组缺少移动端入口文件（mod.json client）',
        };
        return nodeOnly;
      }

      const targetDir = `${this.modsDir}/${manifest.id}`;
      this.replaceDirAtomically(modRoot, targetDir);
      if (modRoot !== tmpOut) {
        this.removeDirRecursive(tmpOut);
      }

      const reg = this.readRegistry();
      reg.enabled[manifest.id] = true;
      reg.uninstalled = removeFromList(reg.uninstalled ?? [], manifest.id);
      this.writeRegistry(reg);
      this.clearFileCache();
      const okRes: MobileModInstallResult = { ok: true, id: manifest.id };
      return okRes;
    } catch (err) {
      if (tmpZip) {
        try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }
      }
      if (tmpOut) {
        this.removeDirRecursive(tmpOut);
      }
      const e = err as BusinessError;
      const errRes: MobileModInstallResult = { ok: false, error: e?.message ?? String(err) };
      return errRes;
    }
  }

  exportModsBundle(): MobileModBundleItem[] {
    if (!this.modsDir) return [];
    const reg = this.readRegistry();
    const b64Helper = new util.Base64Helper();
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
          this.collectModFiles(dir, '', files, b64Helper);
          out.push({
            id: m.id,
            name: pickLocaleText(m.name, m.id),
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
      const effectiveEnabled = DESKTOP_ONLY_OFF_MODS.indexOf(mod.id) >= 0 ? false : (mod.enabled !== false);
      if (MOBILE_PROTECTED_BUILTIN_MODS.indexOf(mod.id) >= 0) {
        // Keep mobile-patched built-in files intact; only sync enabled switch and restore visibility
        reg.enabled[mod.id] = effectiveEnabled;
        reg.uninstalled = removeFromList(reg.uninstalled ?? [], mod.id);
        imported += 1;
        continue;
      }
      const targetDir = `${this.modsDir}/${mod.id}`;
      this.removeDirRecursive(targetDir);
      this.ensureDir(targetDir);
      const relKeys = Object.keys(mod.files);
      for (let j = 0; j < relKeys.length; j++) {
        const rawRel = relKeys[j];
        if (!rawRel || rawRel.endsWith('/')) continue;
        const rel = this.sanitizeRelPath(rawRel);
        if (!rel) continue;
        const full = `${targetDir}/${rel}`;
        const slash = full.lastIndexOf('/');
        if (slash > 0) {
          this.ensureDirRecursive(full.substring(0, slash));
        }
        let f: fs.File | null = null;
        try {
          const content = mod.files[relKeys[j]];
          f = fs.openSync(full, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
          if (typeof content === 'string' && content.startsWith('b64:')) {
            const rawBytes = b64Helper.decodeSync(content.substring(4));
            const rawBuf = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
            fs.writeSync(f.fd, rawBuf);
          } else {
            fs.writeSync(f.fd, content);
          }
        } catch {
          // skip
        } finally {
          if (f) {
            try { fs.closeSync(f); } catch { /* ignore */ }
          }
        }
      }
      reg.enabled[mod.id] = effectiveEnabled;
      reg.uninstalled = removeFromList(reg.uninstalled ?? [], mod.id);
      imported += 1;
    }
    this.writeRegistry(reg);
    this.clearFileCache();
    const okRes: MobileModBundleImportResult = { ok: true, imported };
    return okRes;
  }

  syncModStates(enabledMap: Record<string, boolean>): MobileModEntry[] {
    const reg = this.readRegistry();
    const keys = enabledMap ? Object.keys(enabledMap) : [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!k || k.indexOf('/') >= 0 || k.indexOf('..') >= 0) continue;
      if (DESKTOP_ONLY_OFF_MODS.indexOf(k) >= 0) {
        reg.enabled[k] = false;
      } else {
        reg.enabled[k] = enabledMap[k] !== false;
      }
    }
    this.writeRegistry(reg);
    return this.listMods();
  }

  readModFile(modId: string, relPath: string): ArrayBuffer | null {
    if (!modId || modId.indexOf('/') >= 0 || modId.indexOf('\\') >= 0 || modId.indexOf('..') >= 0 || modId.indexOf('\0') >= 0) {
      return null;
    }
    const cleanRel = this.sanitizeRelPath(relPath);
    if (!cleanRel) return null;
    const cacheKey = `${modId}/${cleanRel}`;
    const cached = this.fileCache.get(cacheKey);
    if (cached) {
      this.fileCache.delete(cacheKey);
      this.fileCache.set(cacheKey, cached);
      return cached.slice(0);
    }
    // 1. User sandbox directory override
    const full = `${this.modsDir}/${modId}/${cleanRel}`;
    try {
      if (fs.accessSync(full)) {
        const stat = fs.statSync(full);
        const buf = this.readAllBytes(full, stat.size);
        if (buf) {
          if (buf.byteLength > 0 && buf.byteLength <= MAX_FILE_CACHE_BYTES) {
            if (this.fileCache.size >= MAX_FILE_CACHE_ENTRIES) {
              const oldestKey = this.fileCache.keys().next().value as string | undefined;
              if (oldestKey) this.fileCache.delete(oldestKey);
            }
            this.fileCache.set(cacheKey, buf.slice(0));
          }
          return buf;
        }
      }
    } catch {
      // fallback to bundled rawfile
    }
    // 2. Built-in rawfile/mobile-mods fallback
    if (!this.context) return null;
    const rawPath = `mobile-mods/${modId}/${cleanRel}`;
    try {
      const raw: Uint8Array = this.context.resourceManager.getRawFileContentSync(rawPath);
      const copyBuf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
      if (copyBuf.byteLength > 0 && copyBuf.byteLength <= MAX_FILE_CACHE_BYTES) {
        if (this.fileCache.size >= MAX_FILE_CACHE_ENTRIES) {
          const oldestKey = this.fileCache.keys().next().value as string | undefined;
          if (oldestKey) this.fileCache.delete(oldestKey);
        }
        this.fileCache.set(cacheKey, copyBuf.slice(0));
      }
      return copyBuf;
    } catch {
      return null;
    }
  }

  async installFromZipBytes(zipBytes: Uint8Array): Promise<MobileModInstallResult> {
    if (!this.context || !this.modsDir) {
      return { ok: false, error: 'mod store not ready' };
    }
    let tmpZip = '';
    let tmpOut = '';
    try {
      tmpZip = `${this.context.cacheDir}/mod_url_${Date.now()}.zip`;
      let zf: fs.File | null = null;
      try {
        zf = fs.openSync(tmpZip, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
        fs.writeSync(zf.fd, zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength));
      } finally {
        if (zf) {
          try { fs.closeSync(zf); } catch { /* ignore */ }
        }
      }

      tmpOut = `${this.context.cacheDir}/mod_extract_${Date.now()}`;
      this.ensureDir(tmpOut);
      await zlib.decompressFile(tmpZip, tmpOut);
      try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }
      tmpZip = '';

      let modRoot = tmpOut;
      let manifestPath = `${modRoot}/mod.json`;
      let hasManifest = false;
      try { hasManifest = fs.accessSync(manifestPath); } catch { hasManifest = false; }
      if (!hasManifest) {
        try {
          const topItems = fs.listFileSync(tmpOut);
          const subDirs: string[] = [];
          for (let i = 0; i < topItems.length; i++) {
            const name = topItems[i];
            if (name === '__MACOSX' || name.startsWith('.')) continue;
            const child = `${tmpOut}/${name}`;
            try { if (fs.statSync(child).isDirectory()) subDirs.push(child); } catch { /* ignore */ }
          }
          if (subDirs.length === 1 && fs.accessSync(`${subDirs[0]}/mod.json`)) {
            modRoot = subDirs[0];
            manifestPath = `${modRoot}/mod.json`;
            hasManifest = true;
          }
        } catch { /* ignore */ }
      }
      if (!hasManifest) {
        this.removeDirRecursive(tmpOut);
        return { ok: false, error: '压缩包缺少 mod.json' };
      }
      const manifest = JSON.parse(fs.readTextSync(manifestPath)) as MobileModManifest;
      if (!manifest.id || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.id)) {
        this.removeDirRecursive(tmpOut);
        return { ok: false, error: 'mod.json 中的 id 不合法' };
      }
      if (!manifest.client) {
        this.removeDirRecursive(tmpOut);
        return { ok: false, error: '该模组缺少移动端入口文件' };
      }
      const targetDir = `${this.modsDir}/${manifest.id}`;
      this.replaceDirAtomically(modRoot, targetDir);
      if (modRoot !== tmpOut) this.removeDirRecursive(tmpOut);
      const reg = this.readRegistry();
      reg.enabled[manifest.id] = true;
      reg.uninstalled = removeFromList(reg.uninstalled ?? [], manifest.id);
      this.writeRegistry(reg);
      this.clearFileCache();
      return { ok: true, id: manifest.id };
    } catch (err) {
      if (tmpZip) { try { fs.unlinkSync(tmpZip); } catch { /* ignore */ } }
      if (tmpOut) { this.removeDirRecursive(tmpOut); }
      const e = err as BusinessError;
      return { ok: false, error: e?.message ?? String(err) };
    }
  }
}
