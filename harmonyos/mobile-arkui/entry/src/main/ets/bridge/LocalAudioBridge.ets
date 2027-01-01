import { common } from '@kit.AbilityKit';
import { fileIo as fs, fileShare, fileUri, picker } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { PreferencesVault } from './PreferencesVault';

export interface PickedAudioItem {
  id: string;
  name: string;
  uri: string;
  url: string;
  size: number;
  mimeType: string;
}

export interface PickedTextFileItem {
  name: string;
  content: string;
  size: number;
}

const AUDIO_EXTENSIONS: string[] = [
  '.flac', '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus',
  '.alac', '.aiff', '.ape', '.wv', '.dsf', '.dff',
];

function isAudioFileName(name: string): boolean {
  const lower = name.toLowerCase();
  for (let i = 0; i < AUDIO_EXTENSIONS.length; i++) {
    if (lower.endsWith(AUDIO_EXTENSIONS[i])) return true;
  }
  return false;
}

const REGISTRY_KEY = 'folia_mobile_local_audio_registry_v1';

interface CacheFileEntry {
  path: string;
  size: number;
  mtime: number;
}

const MAX_HIFI_CACHE_OTHERS = 2;
const MAX_HIFI_CACHE_TOTAL_BYTES = 250 * 1024 * 1024;

const MIME_MAP: Record<string, string> = {
  'flac': 'audio/flac',
  'mp3': 'audio/mpeg',
  'wav': 'audio/wav',
  'm4a': 'audio/mp4',
  'aac': 'audio/aac',
  'ogg': 'audio/ogg',
  'opus': 'audio/opus',
  'alac': 'audio/mp4',
  'aiff': 'audio/aiff',
  'ape': 'audio/x-ape',
  'wv': 'audio/x-wavpack',
  'dsf': 'audio/x-dsf',
  'dff': 'audio/x-dff',
  'webm': 'audio/webm',
};

function guessAudioMime(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'audio/mpeg';
  const ext = name.substring(dot + 1).toLowerCase();
  return MIME_MAP[ext] ?? 'audio/mpeg';
}

function fileNameFromUri(uri: string): string {
  let decoded = uri;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    decoded = uri;
  }
  const slash = decoded.lastIndexOf('/');
  return slash >= 0 ? decoded.substring(slash + 1) : decoded;
}

export class LocalAudioBridge {
  private context: common.UIAbilityContext | null = null;
  private vault: PreferencesVault | null = null;
  private entries: Map<string, PickedAudioItem> = new Map();
  private counter: number = 0;
  private base64Helper: util.Base64Helper = new util.Base64Helper();

  async init(context: common.UIAbilityContext, vault?: PreferencesVault): Promise<void> {
    this.context = context;
    if (vault) {
      this.vault = vault;
      await this.restoreRegistry();
    }
  }

  private registryFilePath(): string {
    return this.context ? `${this.context.filesDir}/local_audio_registry_v1.json` : '';
  }

  private async restoreRegistry(): Promise<void> {
    try {
      let raw: string | null = null;
      let migratedFromVault = false;
      const fp = this.registryFilePath();
      if (fp) {
        try {
          if (fs.accessSync(fp)) {
            raw = fs.readTextSync(fp);
          }
        } catch {
          raw = null;
        }
      }
      if (!raw && this.vault) {
        raw = await this.vault.get(REGISTRY_KEY);
        if (raw) migratedFromVault = true;
      }
      if (!raw) return;
      const list = JSON.parse(raw) as PickedAudioItem[];
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item || !item.id || !item.uri) continue;
        this.entries.set(item.id, item);
        const match = /^track_(\d+)$/.exec(item.id);
        if (match) {
          const n = parseInt(match[1], 10);
          if (!isNaN(n) && n > this.counter) this.counter = n;
        }
      }
      if (migratedFromVault) {
        await this.saveRegistry();
      }
      console.info(`[FoliaLocalAudio] restored ${this.entries.size} entries (migrated=${migratedFromVault})`);
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaLocalAudio] restoreRegistry failed: ${e?.message ?? ''}`);
    }
  }

  private async saveRegistry(): Promise<void> {
    const fp = this.registryFilePath();
    if (!fp) return;
    const tmpFp = `${fp}.tmp`;
    let f: fs.File | null = null;
    try {
      const list: PickedAudioItem[] = [];
      this.entries.forEach((v: PickedAudioItem) => {
        list.push(v);
      });
      const json = JSON.stringify(list);
      f = fs.openSync(tmpFp, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      fs.writeSync(f.fd, json);
      fs.closeSync(f);
      f = null;
      fs.renameSync(tmpFp, fp);
    } catch (err) {
      if (f) {
        try { fs.closeSync(f); } catch { /* ignore */ }
        f = null;
      }
      try { if (fs.accessSync(tmpFp)) fs.unlinkSync(tmpFp); } catch { /* ignore */ }
      const e = err as BusinessError;
      console.warn(`[FoliaLocalAudio] saveRegistry failed: ${e?.message ?? ''}`);
    }
  }

  private async tryPersistUriPermission(uris: string[]): Promise<void> {
    if (uris.length === 0) return;
    try {
      const policies: Array<fileShare.PolicyInfo> = [];
      for (let i = 0; i < uris.length; i++) {
        policies.push({
          uri: uris[i],
          operationMode: fileShare.OperationMode.READ_MODE,
        });
      }
      await fileShare.persistPermission(policies);
    } catch {
      // Optional ACL: gracefully degrade to session-scoped URI access
    }
  }

  async pickAudioFiles(maxSelect: number = 50): Promise<PickedAudioItem[]> {
    if (!this.context) return [];
    try {
      const audioPicker = new picker.DocumentViewPicker(this.context);
      const opts = new picker.DocumentSelectOptions();
      opts.maxSelectNumber = maxSelect;
      opts.fileSuffixFilters = AUDIO_EXTENSIONS.slice();
      const uris: string[] = await audioPicker.select(opts);
      await this.tryPersistUriPermission(uris);
      const existingUris = new Set<string>();
      this.entries.forEach((v: PickedAudioItem) => {
        existingUris.add(v.uri);
      });
      const result: PickedAudioItem[] = [];
      for (let i = 0; i < uris.length; i++) {
        const uri = uris[i];
        if (existingUris.has(uri)) continue;
        const name = fileNameFromUri(uri);
        let size = 0;
        let f: fs.File | null = null;
        try {
          f = fs.openSync(uri, fs.OpenMode.READ_ONLY);
          const stat = fs.statSync(f.fd);
          size = stat.size;
        } catch {
          size = 0;
        } finally {
          if (f) {
            try { fs.closeSync(f); } catch { /* ignore */ }
          }
        }
        const item = this.registerUriIfNew(uri, name, size, existingUris);
        if (item) result.push(item);
      }
      if (result.length > 0) {
        await this.saveRegistry();
      }
      return result;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaLocalAudio] pick failed: ${e?.code} ${e?.message}`);
      return [];
    }
  }

  async importExternalAudioUri(rawUri: string): Promise<PickedAudioItem | null> {
    const uri = rawUri.trim();
    if (uri.length === 0 || !uri.toLowerCase().startsWith('file://')) {
      return null;
    }
    await this.tryPersistUriPermission([uri]);
    let size = 0;
    let f: fs.File | null = null;
    try {
      f = fs.openSync(uri, fs.OpenMode.READ_ONLY);
      const stat = fs.statSync(f.fd);
      size = stat.size;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaLocalAudio] importExternalAudioUri open failed: ${e?.code} ${e?.message} uri=${uri}`);
      return null;
    } finally {
      if (f) {
        try { fs.closeSync(f); } catch { /* ignore */ }
      }
    }
    let existing: PickedAudioItem | null = null;
    this.entries.forEach((v: PickedAudioItem) => {
      if (!existing && v.uri === uri) {
        existing = v;
      }
    });
    if (existing !== null) {
      const found = existing as PickedAudioItem;
      if (size > 0 && found.size !== size) {
        found.size = size;
        await this.saveRegistry();
      }
      console.info(`[FoliaLocalAudio] reused external uri -> ${found.id} (${found.name}, ${found.size}B)`);
      return found;
    }
    const existingUris = new Set<string>();
    this.entries.forEach((v: PickedAudioItem) => {
      existingUris.add(v.uri);
    });
    const name = fileNameFromUri(uri);
    const item = this.registerUriIfNew(uri, name, size, existingUris);
    if (!item) return null;
    await this.saveRegistry();
    console.info(`[FoliaLocalAudio] imported external uri -> ${item.id} (${item.name}, ${item.size}B)`);
    return item;
  }

  private registerUriIfNew(uri: string, name: string, size: number, existingUris: Set<string>): PickedAudioItem | null {
    if (existingUris.has(uri)) return null;
    existingUris.add(uri);
    const mimeType = guessAudioMime(name);
    this.counter += 1;
    const id = `track_${this.counter}`;
    const item: PickedAudioItem = {
      id,
      name,
      uri,
      url: `https://folia.local/local-audio/${id}`,
      size,
      mimeType,
    };
    this.entries.set(id, item);
    return item;
  }

  private collectAudioFromDir(
    dirPath: string,
    depth: number,
    out: PickedAudioItem[],
    existingUris: Set<string>,
    limit: number,
    visitedDirs: Set<string>
  ): void {
    if (depth > 8 || out.length >= limit) return;
    const normDir = dirPath.replace(/\/+$/, '') || '/';
    if (visitedDirs.has(normDir)) return;
    visitedDirs.add(normDir);
    let names: string[] = [];
    try {
      names = fs.listFileSync(dirPath);
    } catch {
      return;
    }
    for (let i = 0; i < names.length && out.length < limit; i++) {
      const name = names[i];
      if (name.startsWith('.')) continue;
      const fullPath = dirPath.endsWith('/') ? `${dirPath}${name}` : `${dirPath}/${name}`;
      let st: fs.Stat | null = null;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!st) continue;
      let isDir = false;
      try {
        isDir = st.isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        this.collectAudioFromDir(fullPath, depth + 1, out, existingUris, limit, visitedDirs);
      } else if (isAudioFileName(name)) {
        try {
          const uri = fileUri.getUriFromPath(fullPath);
          const added = this.registerUriIfNew(uri, name, st.size, existingUris);
          if (added) out.push(added);
        } catch {
          // skip path that cannot convert to URI
        }
      }
    }
  }

  async pickAudioFolder(maxImport: number = 1000): Promise<PickedAudioItem[]> {
    if (!this.context) return [];
    try {
      const folderPicker = new picker.DocumentViewPicker(this.context);
      const opts = new picker.DocumentSelectOptions();
      opts.selectMode = picker.DocumentSelectMode.FOLDER;
      opts.maxSelectNumber = 1;
      const uris: string[] = await folderPicker.select(opts);
      if (!uris || uris.length === 0) return [];
      await this.tryPersistUriPermission(uris);

      const existingUris = new Set<string>();
      this.entries.forEach((v: PickedAudioItem) => {
        existingUris.add(v.uri);
      });

      let dirPath = '';
      try {
        dirPath = new fileUri.FileUri(uris[0]).path;
      } catch (uriErr) {
        const ue = uriErr as BusinessError;
        console.warn(`[FoliaLocalAudio] FileUri parse failed: ${ue?.message ?? ''}`);
        return [];
      }
      const result: PickedAudioItem[] = [];
      const visitedDirs = new Set<string>();
      this.collectAudioFromDir(dirPath, 0, result, existingUris, Math.max(1, maxImport), visitedDirs);
      if (result.length > 0) {
        await this.saveRegistry();
      }
      return result;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaLocalAudio] pickAudioFolder failed: ${e?.code} ${e?.message}`);
      return [];
    }
  }

  async pickTextFiles(maxSelect: number = 50, extensions?: string[]): Promise<PickedTextFileItem[]> {
    if (!this.context) return [];
    try {
      const docPicker = new picker.DocumentViewPicker(this.context);
      const opts = new picker.DocumentSelectOptions();
      opts.maxSelectNumber = Math.max(1, Math.min(100, maxSelect));
      opts.fileSuffixFilters = (extensions && extensions.length > 0) ? extensions : ['.js', '.json', '.txt'];
      const uris: string[] = await docPicker.select(opts);
      const out: PickedTextFileItem[] = [];
      const decoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
      for (let i = 0; i < uris.length; i++) {
        const uri = uris[i];
        const name = fileNameFromUri(uri);
        let f: fs.File | null = null;
        try {
          f = fs.openSync(uri, fs.OpenMode.READ_ONLY);
          const stat = fs.statSync(f.fd);
          if (stat.size <= 0 || stat.size > 2 * 1024 * 1024) continue;
          const buf = new ArrayBuffer(stat.size);
          fs.readSync(f.fd, buf, { offset: 0, length: stat.size });
          const content = decoder.decodeToString(new Uint8Array(buf));
          out.push({ name, content, size: stat.size });
        } catch {
          // skip unreadable file
        } finally {
          if (f) {
            try { fs.closeSync(f); } catch { /* ignore */ }
          }
        }
      }
      return out;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaLocalAudio] pickTextFiles failed: ${e?.code} ${e?.message}`);
      return [];
    }
  }

  listEntries(): PickedAudioItem[] {
    const out: PickedAudioItem[] = [];
    this.entries.forEach((v: PickedAudioItem) => {
      out.push(v);
    });
    return out;
  }

  getEntry(id: string): PickedAudioItem | undefined {
    return this.entries.get(id);
  }

  readSliceBase64(id: string, offset: number, length: number): string | null {
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLen = Math.max(1, Math.min(8 * 1024 * 1024, Math.floor(length)));
    const buf = this.readRange(id, safeOffset, safeOffset + safeLen - 1);
    if (!buf) return null;
    return this.base64Helper.encodeToStringSync(new Uint8Array(buf));
  }

  private pruneHifiLocalCache(keepFileName: string): void {
    if (!this.context) return;
    try {
      const dir = this.context.cacheDir;
      const names = fs.listFileSync(dir);
      let keepSize = 0;
      const others: CacheFileEntry[] = [];
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (!name.startsWith('hifi_local_')) continue;
        const fullPath = `${dir}/${name}`;
        try {
          const st = fs.statSync(fullPath);
          if (name === keepFileName) {
            keepSize = st.size;
          } else {
            others.push({ path: fullPath, size: st.size, mtime: st.mtime });
          }
        } catch {
          // ignore unreadable cache file
        }
      }
      others.sort((a: CacheFileEntry, b: CacheFileEntry) => b.mtime - a.mtime);
      let keptCount = 0;
      let totalBytes = keepSize;
      for (let i = 0; i < others.length; i++) {
        const entry = others[i];
        if (keptCount < MAX_HIFI_CACHE_OTHERS && totalBytes + entry.size <= MAX_HIFI_CACHE_TOTAL_BYTES) {
          keptCount += 1;
          totalBytes += entry.size;
        } else {
          try {
            fs.unlinkSync(entry.path);
          } catch {
            // ignore unlink error
          }
        }
      }
    } catch {
      // ignore cache scan error
    }
  }

  copyToPlayablePath(id: string): string | null {
    const item = this.entries.get(id);
    if (!item || !this.context) return null;
    const dot = item.name.lastIndexOf('.');
    const ext = dot >= 0 ? item.name.substring(dot).toLowerCase() : '.mp3';
    const fileName = `hifi_local_${id}${ext}`;
    const dest = `${this.context.cacheDir}/${fileName}`;
    try {
      if (fs.accessSync(dest)) {
        const st = fs.statSync(dest);
        if (st.size > 0 && (item.size <= 0 || st.size === item.size)) {
          this.pruneHifiLocalCache(fileName);
          return dest;
        }
      }
    } catch {
      // need copy
    }
    const partPath = `${dest}.part`;
    let src: fs.File | null = null;
    let dst: fs.File | null = null;
    try {
      src = fs.openSync(item.uri, fs.OpenMode.READ_ONLY);
      dst = fs.openSync(partPath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      const buf = new ArrayBuffer(256 * 1024);
      let readLen = fs.readSync(src.fd, buf);
      while (readLen > 0) {
        fs.writeSync(dst.fd, buf, { length: readLen });
        readLen = fs.readSync(src.fd, buf);
      }
      fs.closeSync(dst);
      dst = null;
      fs.renameSync(partPath, dest);
      this.pruneHifiLocalCache(fileName);
      return dest;
    } catch (err) {
      if (dst) {
        try { fs.closeSync(dst); } catch { /* ignore */ }
        dst = null;
      }
      try { if (fs.accessSync(partPath)) fs.unlinkSync(partPath); } catch { /* ignore */ }
      const e = err as BusinessError;
      console.warn(`[FoliaLocalAudio] copyToPlayablePath failed: ${e?.code} ${e?.message}`);
      return null;
    } finally {
      if (src) {
        try { fs.closeSync(src); } catch { /* ignore */ }
      }
      if (dst) {
        try { fs.closeSync(dst); } catch { /* ignore */ }
      }
    }
  }

  readRange(id: string, start: number, endInclusive: number): ArrayBuffer | null {
    const item = this.entries.get(id);
    if (!item) return null;
    let file: fs.File | null = null;
    try {
      file = fs.openSync(item.uri, fs.OpenMode.READ_ONLY);
      const stat = fs.statSync(file.fd);
      if (item.size <= 0 && stat.size > 0) {
        item.size = stat.size;
      }
      const safeStart = Math.max(0, Math.min(start, Math.max(0, stat.size - 1)));
      const safeEnd = endInclusive >= safeStart ? Math.min(endInclusive, stat.size - 1) : stat.size - 1;
      const length = Math.max(0, safeEnd - safeStart + 1);
      if (length <= 0) return new ArrayBuffer(0);
      const buf = new ArrayBuffer(length);
      const outBytes = new Uint8Array(buf);
      const chunk = new ArrayBuffer(Math.min(length, 262144));
      let totalRead = 0;
      while (totalRead < length) {
        const toRead = Math.min(length - totalRead, 262144);
        const n = fs.readSync(file.fd, chunk, { offset: safeStart + totalRead, length: toRead });
        if (n <= 0) break;
        outBytes.set(new Uint8Array(chunk, 0, n), totalRead);
        totalRead += n;
      }
      return totalRead < length ? buf.slice(0, totalRead) : buf;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaLocalAudio] readRange failed: ${e?.code} ${e?.message}`);
      return null;
    } finally {
      if (file) {
        try {
          fs.closeSync(file);
        } catch {
          // ignore
        }
      }
    }
  }
}
