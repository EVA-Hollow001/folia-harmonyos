import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';

export interface MobileMediaEntry {
  id: string;
  name: string;
  kind: 'image' | 'animated-image' | 'video' | 'audio' | 'file';
  mimeType: string;
  size: number;
  sandboxPath: string;
  url: string;
  createdAt: number;
}

const INDEX_FILE = 'media_index.json';
const MEDIA_URL_PREFIX = 'https://folia.local/mobile-media/';

function extOfName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return '';
  return name.substring(dot).toLowerCase();
}

function mimeForExt(ext: string): string {
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.flac') return 'audio/flac';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.m4a') return 'audio/mp4';
  if (ext === '.ogg') return 'audio/ogg';
  return 'application/octet-stream';
}

function kindForMime(mime: string, ext: string): 'image' | 'animated-image' | 'video' | 'audio' | 'file' {
  if (ext === '.gif') return 'animated-image';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

export class MobileMediaBridge {
  private context: common.UIAbilityContext | null = null;
  private mediaDir: string = '';
  private entries: Map<string, MobileMediaEntry> = new Map<string, MobileMediaEntry>();

  init(context: common.UIAbilityContext): void {
    this.context = context;
    this.mediaDir = `${context.filesDir}/mobile-media`;
    try {
      if (!fs.accessSync(this.mediaDir)) {
        fs.mkdirSync(this.mediaDir);
      }
    } catch {
      try { fs.mkdirSync(this.mediaDir); } catch { /* ignore */ }
    }
    this.loadIndex();
  }

  private indexPath(): string {
    return `${this.mediaDir}/${INDEX_FILE}`;
  }

  private loadIndex(): void {
    this.entries.clear();
    if (!this.mediaDir) return;
    try {
      const p = this.indexPath();
      if (!fs.accessSync(p)) return;
      const list = JSON.parse(fs.readTextSync(p)) as MobileMediaEntry[];
      if (Array.isArray(list)) {
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          if (item && item.id && item.sandboxPath) {
            this.entries.set(item.id, item);
          }
        }
      }
    } catch {
      // ignore corrupted index
    }
  }

  private saveIndex(): void {
    if (!this.mediaDir) return;
    const fp = this.indexPath();
    const tmp = `${fp}.tmp`;
    let f: fs.File | null = null;
    try {
      const list: MobileMediaEntry[] = [];
      this.entries.forEach((v: MobileMediaEntry) => list.push(v));
      f = fs.openSync(tmp, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      fs.writeSync(f.fd, JSON.stringify(list));
      fs.closeSync(f);
      f = null;
      fs.renameSync(tmp, fp);
    } catch {
      if (f) { try { fs.closeSync(f); } catch { /* ignore */ } }
      try { if (fs.accessSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  private extractNameFromUri(uri: string): string {
    try {
      const decoded = decodeURIComponent(uri);
      const slash = decoded.lastIndexOf('/');
      const raw = slash >= 0 ? decoded.substring(slash + 1) : decoded;
      return raw || `media_${Date.now()}`;
    } catch {
      return `media_${Date.now()}`;
    }
  }

  async pickLocalMedia(accept: string, maxSelect: number): Promise<MobileMediaEntry[]> {
    if (!this.context || !this.mediaDir) return [];
    try {
      const docPicker = new picker.DocumentViewPicker(this.context);
      const opts = new picker.DocumentSelectOptions();
      opts.maxSelectNumber = Math.max(1, Math.min(50, maxSelect || 10));
      if (accept === 'image') {
        opts.fileSuffixFilters = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
      } else if (accept === 'video') {
        opts.fileSuffixFilters = ['.mp4', '.webm', '.mov', '.m4v'];
      } else if (accept === 'audio') {
        opts.fileSuffixFilters = ['.mp3', '.flac', '.wav', '.m4a', '.ogg'];
      } else {
        opts.fileSuffixFilters = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.webm', '.mov', '.m4v'];
      }
      const uris = await docPicker.select(opts);
      if (!uris || uris.length === 0) return [];

      const added: MobileMediaEntry[] = [];
      for (let i = 0; i < uris.length; i++) {
        const uri = uris[i];
        const origName = this.extractNameFromUri(uri);
        const ext = extOfName(origName) || (accept === 'video' ? '.mp4' : '.jpg');
        const id = `mm_${Date.now()}_${i}_${Math.floor(Math.random() * 10000)}`;
        const destPath = `${this.mediaDir}/${id}${ext}`;
        let src: fs.File | null = null;
        let dst: fs.File | null = null;
        let total = 0;
        try {
          src = fs.openSync(uri, fs.OpenMode.READ_ONLY);
          dst = fs.openSync(destPath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
          const buf = new ArrayBuffer(128 * 1024);
          let n = fs.readSync(src.fd, buf);
          while (n > 0) {
            fs.writeSync(dst.fd, buf, { length: n });
            total += n;
            n = fs.readSync(src.fd, buf);
          }
        } catch (copyErr) {
          const ce = copyErr as BusinessError;
          console.warn(`[FoliaMedia] copy failed: ${ce?.message ?? ''}`);
          try { if (fs.accessSync(destPath)) fs.unlinkSync(destPath); } catch { /* ignore */ }
          continue;
        } finally {
          if (src) { try { fs.closeSync(src); } catch { /* ignore */ } }
          if (dst) { try { fs.closeSync(dst); } catch { /* ignore */ } }
        }
        const mime = mimeForExt(ext);
        const entry: MobileMediaEntry = {
          id,
          name: origName,
          kind: kindForMime(mime, ext),
          mimeType: mime,
          size: total,
          sandboxPath: destPath,
          url: `${MEDIA_URL_PREFIX}${id}`,
          createdAt: Date.now(),
        };
        this.entries.set(id, entry);
        added.push(entry);
      }
      if (added.length > 0) {
        this.saveIndex();
      }
      return added;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaMedia] pick failed: ${e?.message ?? ''}`);
      return [];
    }
  }

  listEntries(): MobileMediaEntry[] {
    const out: MobileMediaEntry[] = [];
    this.entries.forEach((v: MobileMediaEntry) => out.push(v));
    return out;
  }

  getEntry(id: string): MobileMediaEntry | null {
    return this.entries.get(id) ?? null;
  }

  deleteEntry(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    try {
      if (fs.accessSync(entry.sandboxPath)) {
        fs.unlinkSync(entry.sandboxPath);
      }
    } catch {
      // ignore
    }
    this.saveIndex();
    return true;
  }

  readRange(id: string, start: number, end: number): ArrayBuffer | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    let f: fs.File | null = null;
    try {
      const safeStart = Math.max(0, start);
      const safeEnd = Math.min(entry.size - 1, end);
      if (safeEnd < safeStart) return new ArrayBuffer(0);
      const len = safeEnd - safeStart + 1;
      const buf = new ArrayBuffer(len);
      const outBytes = new Uint8Array(buf);
      const chunk = new ArrayBuffer(Math.min(len, 262144));
      f = fs.openSync(entry.sandboxPath, fs.OpenMode.READ_ONLY);
      let totalRead = 0;
      while (totalRead < len) {
        const toRead = Math.min(len - totalRead, 262144);
        const n = fs.readSync(f.fd, chunk, { offset: safeStart + totalRead, length: toRead });
        if (n <= 0) break;
        outBytes.set(new Uint8Array(chunk, 0, n), totalRead);
        totalRead += n;
      }
      return totalRead < len ? buf.slice(0, totalRead) : buf;
    } catch {
      return null;
    } finally {
      if (f) { try { fs.closeSync(f); } catch { /* ignore */ } }
    }
  }
}
