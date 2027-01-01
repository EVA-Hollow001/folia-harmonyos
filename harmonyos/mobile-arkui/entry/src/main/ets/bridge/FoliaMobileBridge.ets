import { common, Want } from '@kit.AbilityKit';
import { vibrator } from '@kit.SensorServiceKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { util } from '@kit.ArkTS';
import { fileIo as fs } from '@kit.CoreFileKit';
import { webview } from '@kit.ArkWeb';
import { window } from '@kit.ArkUI';
import { HttpProxyRequest, NetProxyService } from './NetProxyService';
import { AvSessionManager, AvSessionPayload } from './AvSessionManager';
import { BackgroundTaskManager } from './BackgroundTaskManager';
import { LocalAudioBridge, PickedAudioItem } from './LocalAudioBridge';
import { PreferencesVault } from './PreferencesVault';
import { MobileHifiConfig, MobileHifiLoadReq, MobileHifiService } from './MobileHifiService';
import { MobileHifiHttpProxy } from './MobileHifiHttpProxy';
import { MobileMnnService } from './MobileMnnService';
import { MobileModBundleItem, MobileModStore } from './MobileModStore';
import { MobileUsbDacService } from './MobileUsbDacService';
import { MobileMediaBridge } from './MobileMediaBridge';
import { MobileSocketBridge, WsCloseReq, WsConnectReq, WsSendReq } from './MobileSocketBridge';

export interface ExternalAudioOpenEvent {
  seq: string;
  item: PickedAudioItem;
}

interface AckExternalAudioPayload {
  seq?: string;
}

export interface CastAnchorRect {
  visible: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface BridgeResult {
  ok: boolean;
  data?: Object | null;
  error?: string;
}

interface VibratePayload {
  durationMs?: number;
}

interface ExternalPayload {
  url?: string;
}

interface BgPayload {
  playing?: boolean;
}

interface VaultPayload {
  key?: string;
  value?: string;
}

interface PickPayload {
  maxSelect?: number;
  extensions?: string[];
}

interface WebCookiePayload {
  url?: string;
  cookie?: string;
}

interface ImportModsBundlePayload {
  mods?: MobileModBundleItem[];
}

interface ReadSlicePayload {
  id?: string;
  offset?: number;
  length?: number;
}

interface RegisterHifiProxyPayload {
  url?: string;
  headers?: Record<string, string>;
}

interface UsbDacInvokePayload {
  action?: string;
  payload?: Record<string, Object | null>;
}

interface PickMediaPayload {
  accept?: string;
  maxSelect?: number;
}

interface DeleteMediaPayload {
  id?: string;
}

interface InstallModUrlPayload {
  url?: string;
}

interface BridgeHttpFetchReq extends HttpProxyRequest {
  bodyBlobId?: string;
}

interface StageUploadChunkPayload {
  uploadId?: string;
  chunkBase64?: string;
  append?: boolean;
}

interface SyncModStatesPayload {
  enabledMap?: Record<string, boolean>;
}

interface WindowGlassConfigPayload {
  mode?: string;
  immersiveLight?: boolean;
  themeBg?: string;
}

const WINDOW_GLASS_VAULT_KEY = '__folia_window_glass_v2';

function normalizeArgbHex(input: string | undefined, fallback: string): string {
  const s = (input ?? '').trim();
  if (/^#[0-9a-fA-F]{8}$/.test(s)) return s.toUpperCase();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return `#FF${s.substring(1).toUpperCase()}`;
  const shortHex = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(s);
  if (shortHex) {
    return `#FF${shortHex[1]}${shortHex[1]}${shortHex[2]}${shortHex[2]}${shortHex[3]}${shortHex[3]}`.toUpperCase();
  }
  return fallback;
}

interface HttpBlobEntry {
  path: string;
  createdAt: number;
}

interface HttpBlobResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  setCookies: string[];
  body: string;
  isBase64: boolean;
  blobUrl: string;
  byteLength: number;
  error?: string;
}

const HTTP_BLOB_TTL_MS = 10 * 60 * 1000;
const INLINE_BODY_LIMIT = 512 * 1024;

export class FoliaMobileBridge {
  private context: common.UIAbilityContext;
  private webController: webview.WebviewController;
  public netProxy: NetProxyService = new NetProxyService();
  private avSession: AvSessionManager = new AvSessionManager();
  private bgTask: BackgroundTaskManager = new BackgroundTaskManager();
  public localAudio: LocalAudioBridge = new LocalAudioBridge();
  public media: MobileMediaBridge = new MobileMediaBridge();
  public ws: MobileSocketBridge;
  public usbDac: MobileUsbDacService;
  private vault: PreferencesVault = new PreferencesVault();
  public hifi: MobileHifiService;
  private hifiProxy: MobileHifiHttpProxy;
  public mnn: MobileMnnService = new MobileMnnService();
  public mods: MobileModStore = new MobileModStore();
  private onCastAnchorChange: (rect: CastAnchorRect) => void;
  private onDebugLog: ((line: string) => void) | null = null;
  private onRequestWebFocus: (() => void) | null = null;
  private bgStopTimer: number = -1;
  private destroyed: boolean = false;
  private initPromise: Promise<void>;
  private httpBlobs: Map<string, HttpBlobEntry> = new Map<string, HttpBlobEntry>();
  private uploadBlobs: Map<string, HttpBlobEntry> = new Map<string, HttpBlobEntry>();
  private pendingExternalAudio: ExternalAudioOpenEvent | null = null;
  private inFlightExternalAudio: Promise<ExternalAudioOpenEvent | null> | null = null;

  constructor(
    context: common.UIAbilityContext,
    webController: webview.WebviewController,
    onCastAnchorChange: (rect: CastAnchorRect) => void,
    onDebugLog?: (line: string) => void,
    onRequestWebFocus?: () => void
  ) {
    this.context = context;
    this.webController = webController;
    this.onCastAnchorChange = onCastAnchorChange;
    this.onDebugLog = onDebugLog ?? null;
    this.onRequestWebFocus = onRequestWebFocus ?? null;
    const emitFn = (event: string, dataJson: string): void => {
      this.emitEvent(event, dataJson);
    };
    this.ws = new MobileSocketBridge(emitFn);
    this.usbDac = new MobileUsbDacService(emitFn, this.onDebugLog ?? undefined);
    this.usbDac.initPrefs(context.filesDir);
    this.usbDac.startAutoAttach();
    this.hifiProxy = new MobileHifiHttpProxy(this.onDebugLog ?? undefined);
    this.hifi = new MobileHifiService(emitFn, this.onDebugLog ?? undefined, this.usbDac);
    this.usbDac.setOnDirectModeChanged((enabled: boolean) => {
      if (enabled) {
        this.hifi.handleDirectModeEnabled();
      } else {
        this.hifi.handleDirectModeDisabled();
      }
    });
    this.hifi.setOnPlaybackIdle(() => {
      this.scheduleBgStopIfIdle();
    });
    this.mnn.init(context);
    this.mods.init(context);
    this.media.init(context);
    this.bgTask.init(context);
    this.initPromise = this.vault.init(context)
      .then(() => this.localAudio.init(context, this.vault))
      .catch(() => this.localAudio.init(context, this.vault));
    this.avSession.init(context, (event: string, dataJson: string) => {
      this.emitEvent(`avsession:${event}`, dataJson);
    }, this.onDebugLog ?? undefined);
  }

  async handleExternalAudioUri(uri: string, seq: string): Promise<ExternalAudioOpenEvent | null> {
    const task = (async (): Promise<ExternalAudioOpenEvent | null> => {
      await this.initPromise;
      const item = await this.localAudio.importExternalAudioUri(uri);
      if (!item) return null;
      const ev: ExternalAudioOpenEvent = { seq: seq, item: item };
      this.pendingExternalAudio = ev;
      return ev;
    })();
    this.inFlightExternalAudio = task;
    try {
      return await task;
    } finally {
      if (this.inFlightExternalAudio === task) {
        this.inFlightExternalAudio = null;
      }
    }
  }

  peekPendingExternalAudio(): ExternalAudioOpenEvent | null {
    return this.pendingExternalAudio;
  }

  consumePendingExternalAudio(): ExternalAudioOpenEvent | null {
    const current = this.pendingExternalAudio;
    this.pendingExternalAudio = null;
    return current;
  }

  ackExternalAudio(seq: string): void {
    if (this.pendingExternalAudio && this.pendingExternalAudio.seq === seq) {
      this.pendingExternalAudio = null;
    }
  }

  private sanitizeInlineJson(raw: string): string {
    if (!raw) return 'null';
    return raw.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  }

  emitEvent(eventName: string, dataJson: string): void {
    if (this.destroyed) return;
    const safeName = JSON.stringify(eventName);
    const safeData = this.sanitizeInlineJson(dataJson);
    const script = `if (window.__foliaNativeEvent) { window.__foliaNativeEvent(${safeName}, ${safeData}); }`;
    try {
      void this.webController.runJavaScript(script).catch(() => {});
    } catch {
      // ignore if page not ready
    }
  }

  private cancelBgStopTimer(): void {
    if (this.bgStopTimer >= 0) {
      clearTimeout(this.bgStopTimer);
      this.bgStopTimer = -1;
    }
  }

  private scheduleBgStopIfIdle(): void {
    if (this.destroyed) return;
    this.cancelBgStopTimer();
    this.bgStopTimer = setTimeout(() => {
      this.bgStopTimer = -1;
      if (!this.destroyed && !this.hifi.isPlaying()) {
        void this.bgTask.stopAudioPlayback();
      }
    }, 15000);
  }

  private resolveCall(callId: string, res: BridgeResult): void {
    if (this.destroyed) return;
    const safeId = JSON.stringify(callId);
    const safePayload = this.sanitizeInlineJson(JSON.stringify(res));
    const script = `if (window.__foliaNativeResolve) { window.__foliaNativeResolve(${safeId}, ${safePayload}); }`;
    try {
      void this.webController.runJavaScript(script).catch(() => {});
    } catch {
      // ignore
    }
  }

  // Called synchronously by JS via javaScriptProxy; async work resolves via __foliaNativeResolve
  callAsync(callId: string, action: string, payloadJson: string): void {
    void this.dispatch(callId, action, payloadJson);
  }

  getSafeAreaJson(): string {
    const top = AppStorage.get<number>('safeAreaTop') ?? 0;
    const bottom = AppStorage.get<number>('safeAreaBottom') ?? 0;
    const left = AppStorage.get<number>('safeAreaLeft') ?? 0;
    const right = AppStorage.get<number>('safeAreaRight') ?? 0;
    return JSON.stringify({ top, bottom, left, right });
  }

  private pruneExpiredHttpBlobs(): void {
    const now = Date.now();
    const expired: string[] = [];
    const aliveHttp: Array<[string, HttpBlobEntry, number]> = [];
    let totalHttpBytes = 0;
    this.httpBlobs.forEach((entry: HttpBlobEntry, key: string) => {
      if (now - entry.createdAt > HTTP_BLOB_TTL_MS) {
        expired.push(key);
      } else {
        let sz = 0;
        try { sz = fs.statSync(entry.path).size; } catch { expired.push(key); return; }
        totalHttpBytes += sz;
        aliveHttp.push([key, entry, sz]);
      }
    });
    for (let i = 0; i < expired.length; i++) {
      const k = expired[i];
      const entry = this.httpBlobs.get(k);
      if (entry) {
        try { fs.unlinkSync(entry.path); } catch { /* ignore */ }
      }
      this.httpBlobs.delete(k);
    }
    const maxHttpBlobBytes = 128 * 1024 * 1024;
    if (totalHttpBytes > maxHttpBlobBytes) {
      aliveHttp.sort((a: [string, HttpBlobEntry, number], b: [string, HttpBlobEntry, number]) => a[1].createdAt - b[1].createdAt);
      for (let i = 0; i < aliveHttp.length && totalHttpBytes > maxHttpBlobBytes; i++) {
        const rec = aliveHttp[i];
        try { fs.unlinkSync(rec[1].path); } catch { /* ignore */ }
        this.httpBlobs.delete(rec[0]);
        totalHttpBytes -= rec[2];
      }
    }
    const expiredUploads: string[] = [];
    this.uploadBlobs.forEach((entry: HttpBlobEntry, key: string) => {
      if (now - entry.createdAt > HTTP_BLOB_TTL_MS) {
        expiredUploads.push(key);
      }
    });
    for (let i = 0; i < expiredUploads.length; i++) {
      const k = expiredUploads[i];
      const entry = this.uploadBlobs.get(k);
      if (entry) {
        try { fs.unlinkSync(entry.path); } catch { /* ignore */ }
      }
      this.uploadBlobs.delete(k);
    }
  }

  readHttpBlob(token: string): ArrayBuffer | null {
    if (!token || !/^[a-zA-Z0-9_-]+$/.test(token)) return null;
    this.pruneExpiredHttpBlobs();
    const entry = this.httpBlobs.get(token);
    if (!entry) return null;
    let f: fs.File | null = null;
    try {
      const st = fs.statSync(entry.path);
      if (st.size <= 0) return new ArrayBuffer(0);
      f = fs.openSync(entry.path, fs.OpenMode.READ_ONLY);
      const buf = new ArrayBuffer(st.size);
      const outBytes = new Uint8Array(buf);
      const chunkBuf = new ArrayBuffer(Math.min(st.size, 262144));
      let totalRead = 0;
      while (totalRead < st.size) {
        const toRead = Math.min(st.size - totalRead, 262144);
        const n = fs.readSync(f.fd, chunkBuf, { offset: totalRead, length: toRead });
        if (n <= 0) break;
        outBytes.set(new Uint8Array(chunkBuf, 0, n), totalRead);
        totalRead += n;
      }
      return totalRead < st.size ? buf.slice(0, totalRead) : buf;
    } catch {
      return null;
    } finally {
      if (f) {
        try { fs.closeSync(f); } catch { /* ignore */ }
      }
    }
  }

  private writeHttpBlobFile(bytes: Uint8Array): string {
    const token = `hb_${Date.now()}_${Math.floor(Math.random() * 1000000)}`;
    const destPath = `${this.context.cacheDir}/${token}.bin`;
    let f: fs.File | null = null;
    try {
      f = fs.openSync(destPath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      if (bytes.byteLength > 0) {
        fs.writeSync(f.fd, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      }
      this.httpBlobs.set(token, { path: destPath, createdAt: Date.now() });
      return `https://folia.local/mobile-blob/${token}`;
    } catch {
      return '';
    } finally {
      if (f) {
        try { fs.closeSync(f); } catch { /* ignore */ }
      }
    }
  }

  private async dispatch(callId: string, action: string, payloadJson: string): Promise<void> {
    try {
      if (action === 'stageUploadChunk') {
        this.pruneExpiredHttpBlobs();
        const p = JSON.parse(payloadJson) as StageUploadChunkPayload;
        const safeId = typeof p.uploadId === 'string' && /^[a-zA-Z0-9_-]+$/.test(p.uploadId) ? p.uploadId : '';
        if (!safeId) {
          this.resolveCall(callId, { ok: false, error: 'invalid uploadId' });
          return;
        }
        const destPath = `${this.context.cacheDir}/up_blob_${safeId}.bin`;
        const b64 = new util.Base64Helper();
        const bytes = p.chunkBase64 ? b64.decodeSync(p.chunkBase64.replace(/\s+/g, '')) : new Uint8Array(0);
        const mode = p.append
          ? (fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.APPEND)
          : (fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
        let f: fs.File | null = null;
        try {
          f = fs.openSync(destPath, mode);
          if (bytes.byteLength > 0) {
            fs.writeSync(f.fd, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
          }
          this.uploadBlobs.set(safeId, { path: destPath, createdAt: Date.now() });
          const okRes: Record<string, Object> = { 'ok': true, 'uploadId': safeId };
          this.resolveCall(callId, { ok: true, data: okRes as Object });
        } finally {
          if (f) {
            try { fs.closeSync(f); } catch { /* ignore */ }
          }
        }
        return;
      }
      if (action === 'httpFetch') {
        this.pruneExpiredHttpBlobs();
        const req = JSON.parse(payloadJson) as BridgeHttpFetchReq;
        req.bodyFilePath = undefined;
        if (req.bodyBlobId && this.uploadBlobs.has(req.bodyBlobId)) {
          const upEntry = this.uploadBlobs.get(req.bodyBlobId);
          req.bodyFilePath = upEntry ? upEntry.path : undefined;
          this.uploadBlobs.delete(req.bodyBlobId);
        }
        if (req.streamToBlob === true || req.responseType === 'base64') {
          const token = `hb_${Date.now()}_${Math.floor(Math.random() * 1000000)}`;
          const destPath = `${this.context.cacheDir}/${token}.bin`;
          const resp = await this.netProxy.fetchToFile(req, destPath);
          if (resp.ok) {
            this.httpBlobs.set(token, { path: destPath, createdAt: Date.now() });
            const blobResp: HttpBlobResponse = {
              ok: true,
              status: resp.status,
              headers: resp.headers,
              setCookies: resp.setCookies,
              body: '',
              isBase64: true,
              blobUrl: `https://folia.local/mobile-blob/${token}`,
              byteLength: resp.byteLength ?? 0,
            };
            this.resolveCall(callId, { ok: true, data: blobResp as Object });
          } else {
            this.resolveCall(callId, { ok: true, data: resp as Object });
          }
          return;
        }
        const resp = await this.netProxy.fetch(req);
        if (resp.body && resp.body.length > INLINE_BODY_LIMIT) {
          let bytes: Uint8Array;
          if (resp.isBase64) {
            bytes = new util.Base64Helper().decodeSync(resp.body.replace(/\s+/g, ''));
          } else {
            bytes = util.TextEncoder.create('utf-8').encodeInto(resp.body);
          }
          const blobUrl = this.writeHttpBlobFile(bytes);
          if (blobUrl) {
            const blobResp: HttpBlobResponse = {
              ok: resp.ok,
              status: resp.status,
              headers: resp.headers,
              setCookies: resp.setCookies,
              body: '',
              isBase64: resp.isBase64,
              blobUrl,
              byteLength: bytes.byteLength,
              error: resp.error,
            };
            this.resolveCall(callId, { ok: true, data: blobResp as Object });
            return;
          }
        }
        this.resolveCall(callId, { ok: true, data: resp as Object });
        return;
      }
      if (action === 'syncAvSession') {
        const payload = JSON.parse(payloadJson) as AvSessionPayload;
        const ok = await this.avSession.sync(payload);
        if (payload.playing === true) {
          this.cancelBgStopTimer();
          await this.bgTask.startAudioPlayback();
        } else if (payload.playing === false && !this.hifi.isPlaying()) {
          this.scheduleBgStopIfIdle();
        }
        this.resolveCall(callId, { ok, data: null });
        return;
      }
      if (action === 'setBackgroundPlaying') {
        const p = JSON.parse(payloadJson) as BgPayload;
        if (p.playing) {
          this.cancelBgStopTimer();
          const ok = await this.bgTask.startAudioPlayback();
          this.resolveCall(callId, { ok, data: null });
        } else {
          if (this.hifi.isPlaying()) {
            this.cancelBgStopTimer();
            this.resolveCall(callId, { ok: true, data: null });
          } else {
            this.scheduleBgStopIfIdle();
            this.resolveCall(callId, { ok: true, data: null });
          }
        }
        return;
      }
      if (action === 'pickLocalAudio') {
        await this.initPromise;
        const p: PickPayload = payloadJson ? (JSON.parse(payloadJson) as PickPayload) : { maxSelect: 50 };
        const items = await this.localAudio.pickAudioFiles(p.maxSelect ?? 50);
        this.resolveCall(callId, { ok: true, data: items as Object });
        return;
      }
      if (action === 'pickLocalAudioFolder') {
        await this.initPromise;
        const p: PickPayload = payloadJson ? (JSON.parse(payloadJson) as PickPayload) : { maxSelect: 1000 };
        const items = await this.localAudio.pickAudioFolder(p.maxSelect ?? 1000);
        this.resolveCall(callId, { ok: true, data: items as Object });
        return;
      }
      if (action === 'pickTextFiles') {
        await this.initPromise;
        const p: PickPayload = payloadJson ? (JSON.parse(payloadJson) as PickPayload) : { maxSelect: 50 };
        const items = await this.localAudio.pickTextFiles(p.maxSelect ?? 50, p.extensions);
        this.resolveCall(callId, { ok: true, data: items as Object });
        return;
      }
      if (action === 'setWebCookie') {
        const p = JSON.parse(payloadJson) as WebCookiePayload;
        if (p.url && p.cookie) {
          webview.WebCookieManager.configCookieSync(p.url, p.cookie);
        }
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'listLocalAudio') {
        await this.initPromise;
        const items = this.localAudio.listEntries();
        this.resolveCall(callId, { ok: true, data: items as Object });
        return;
      }
      if (action === 'consumePendingExternalAudio') {
        await this.initPromise;
        if (this.inFlightExternalAudio) {
          try { await this.inFlightExternalAudio; } catch { /* ignore */ }
        }
        const ev = this.consumePendingExternalAudio();
        this.resolveCall(callId, { ok: true, data: ev ? (ev as Object) : null });
        return;
      }
      if (action === 'ackExternalAudio') {
        const p: AckExternalAudioPayload = payloadJson ? (JSON.parse(payloadJson) as AckExternalAudioPayload) : {};
        this.ackExternalAudio(p.seq ?? '');
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'readLocalAudioSlice') {
        await this.initPromise;
        const p = JSON.parse(payloadJson) as ReadSlicePayload;
        const b64 = this.localAudio.readSliceBase64(p.id ?? '', p.offset ?? 0, p.length ?? 262144);
        this.resolveCall(callId, { ok: b64 !== null, data: b64, error: b64 === null ? 'read failed' : undefined });
        return;
      }
      if (action === 'vaultGet') {
        await this.initPromise;
        const p = JSON.parse(payloadJson) as VaultPayload;
        const v = await this.vault.get(p.key ?? '');
        this.resolveCall(callId, { ok: true, data: v });
        return;
      }
      if (action === 'vaultSet') {
        await this.initPromise;
        const p = JSON.parse(payloadJson) as VaultPayload;
        const ok = await this.vault.set(p.key ?? '', p.value ?? '');
        this.resolveCall(callId, { ok, data: null });
        return;
      }
      if (action === 'vaultRemove') {
        await this.initPromise;
        const p = JSON.parse(payloadJson) as VaultPayload;
        const ok = await this.vault.remove(p.key ?? '');
        this.resolveCall(callId, { ok, data: null });
        return;
      }
      if (action === 'vaultGetAll') {
        await this.initPromise;
        const all = await this.vault.getAll();
        this.resolveCall(callId, { ok: true, data: all as Object });
        return;
      }
      if (action === 'vibrate') {
        const p: VibratePayload = payloadJson ? (JSON.parse(payloadJson) as VibratePayload) : { durationMs: 15 };
        await this.triggerVibrate(p.durationMs ?? 15);
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'openExternal') {
        const p = JSON.parse(payloadJson) as ExternalPayload;
        const ok = await this.openExternalUrl(p.url ?? '');
        this.resolveCall(callId, { ok, data: null });
        return;
      }
      if (action === 'setCastAnchor') {
        const rect = JSON.parse(payloadJson) as CastAnchorRect;
        this.onCastAnchorChange({
          visible: rect.visible === true,
          x: Number.isFinite(rect.x) ? rect.x : 0,
          y: Number.isFinite(rect.y) ? rect.y : 0,
          width: Number.isFinite(rect.width) ? rect.width : 0,
          height: Number.isFinite(rect.height) ? rect.height : 0,
        });
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'openCastPicker') {
        const res = await this.avSession.openCastPicker();
        if (res.ok) {
          const info: Record<string, boolean> = { 'opened': true };
          this.resolveCall(callId, { ok: true, data: info as Object });
        } else {
          this.resolveCall(callId, { ok: false, error: res.error ?? 'openCastPicker failed' });
        }
        return;
      }
      if (action === 'requestWebFocus') {
        if (this.onRequestWebFocus) {
          this.onRequestWebFocus();
        }
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'getSafeArea') {
        const top = AppStorage.get<number>('safeAreaTop') ?? 0;
        const bottom = AppStorage.get<number>('safeAreaBottom') ?? 0;
        const left = AppStorage.get<number>('safeAreaLeft') ?? 0;
        const right = AppStorage.get<number>('safeAreaRight') ?? 0;
        const info: Record<string, number> = { 'top': top, 'bottom': bottom, 'left': left, 'right': right };
        this.resolveCall(callId, { ok: true, data: info as Object });
        return;
      }
      if (action === 'getNativeCapabilities') {
        const caps = this.hifi.getCapabilities();
        this.resolveCall(callId, { ok: true, data: caps as Object });
        return;
      }
      if (action === 'mnnStatus') {
        const status = this.mnn.getStatus();
        this.resolveCall(callId, { ok: true, data: status as Object });
        return;
      }
      if (action === 'hifiConfigure') {
        const cfg = JSON.parse(payloadJson) as MobileHifiConfig;
        this.hifi.configure(cfg);
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'registerHifiProxy') {
        const p = JSON.parse(payloadJson) as RegisterHifiProxyPayload;
        const rawUrl = typeof p.url === 'string' ? p.url.trim() : '';
        const lowerRaw = rawUrl.toLowerCase();
        if (!rawUrl || (!lowerRaw.startsWith('http://') && !lowerRaw.startsWith('https://'))) {
          this.resolveCall(callId, { ok: false, error: 'invalid url' });
          return;
        }
        const proxyPort = await this.hifiProxy.ensureStarted();
        if (proxyPort <= 0) {
          this.resolveCall(callId, { ok: false, error: 'proxy unavailable' });
          return;
        }
        const proxyUrl = this.hifiProxy.registerStream(rawUrl, p.headers);
        const info: Record<string, string> = { 'proxyUrl': proxyUrl };
        this.resolveCall(callId, { ok: true, data: info as Object });
        return;
      }
      if (action === 'hifiLoad') {
        const req = JSON.parse(payloadJson) as MobileHifiLoadReq;
        if (req.localAudioId) {
          await this.initPromise;
          const localPath = this.localAudio.copyToPlayablePath(req.localAudioId);
          if (!localPath) {
            this.resolveCall(callId, { ok: false, error: 'local audio copy failed' });
            return;
          }
          req.url = localPath;
          req.sourceKind = 'local';
        } else if (req.url && req.url.toLowerCase().startsWith('https://')) {
          const proxyPort = await this.hifiProxy.ensureStarted();
          if (proxyPort > 0) {
            const mapped = this.hifiProxy.registerStream(req.url, req.headers);
            if (this.onDebugLog) {
              this.onDebugLog(`[FoliaHifiProxy] mapped https -> ${mapped}`);
            }
            req.url = mapped;
            req.headers = undefined;
          }
        }
        const ok = this.hifi.load(req);
        if (ok && req.paused !== true) {
          this.cancelBgStopTimer();
          await this.bgTask.startAudioPlayback();
        }
        this.resolveCall(callId, { ok, data: this.hifi.getSnapshot() as Object });
        return;
      }
      if (action === 'hifiPlay') {
        this.hifi.play();
        this.cancelBgStopTimer();
        await this.bgTask.startAudioPlayback();
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'hifiPause') {
        this.hifi.pause();
        this.scheduleBgStopIfIdle();
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'hifiSeek') {
        const p = JSON.parse(payloadJson) as Record<string, number>;
        this.hifi.seek(Number(p['positionSec'] ?? 0));
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'hifiStop') {
        this.hifi.stop();
        this.scheduleBgStopIfIdle();
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'hifiPreloadNext') {
        const req = JSON.parse(payloadJson) as MobileHifiLoadReq;
        if (req.localAudioId) {
          await this.initPromise;
          const localPath = this.localAudio.copyToPlayablePath(req.localAudioId);
          if (!localPath) {
            this.resolveCall(callId, { ok: false, data: false });
            return;
          }
          req.url = localPath;
          req.sourceKind = 'local';
        } else if (req.url && req.url.toLowerCase().startsWith('https://')) {
          const proxyPort = await this.hifiProxy.ensureStarted();
          if (proxyPort > 0) {
            req.url = this.hifiProxy.registerStream(req.url, req.headers);
            req.headers = undefined;
          }
        }
        const ok = this.hifi.preloadNext(req);
        this.resolveCall(callId, { ok: true, data: ok });
        return;
      }
      if (action === 'hifiClearNext') {
        this.hifi.clearNext();
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'hifiSetLoopFile') {
        const p = JSON.parse(payloadJson) as Record<string, Object>;
        this.hifi.setLoopFile(p['loop'] === true);
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'hifiSnapshot') {
        this.resolveCall(callId, { ok: true, data: this.hifi.getSnapshot() as Object });
        return;
      }
      if (action === 'hifiListDevices') {
        const devs = this.usbDac.listOutputDevices();
        this.resolveCall(callId, { ok: true, data: devs as Object });
        return;
      }
      if (action === 'listMobileMods') {
        this.resolveCall(callId, { ok: true, data: this.mods.listMods() as Object });
        return;
      }
      if (action === 'setMobileModEnabled') {
        const p = JSON.parse(payloadJson) as Record<string, Object>;
        const list = this.mods.setModEnabled(String(p['modId'] ?? ''), p['enabled'] === true);
        this.resolveCall(callId, { ok: true, data: list as Object });
        return;
      }
      if (action === 'installMobileModZip') {
        const res = await this.mods.installFromPickedZip();
        this.resolveCall(callId, { ok: res.ok, data: res as Object, error: res.error });
        return;
      }
      if (action === 'installMobileModFromUrl') {
        const p = JSON.parse(payloadJson) as InstallModUrlPayload;
        const url = typeof p.url === 'string' ? p.url.trim() : '';
        if (!url || (!url.startsWith('https://') && !url.startsWith('http://'))) {
          this.resolveCall(callId, { ok: false, error: 'invalid url' });
          return;
        }
        const dl = await this.netProxy.fetch({
          url,
          method: 'GET',
          responseType: 'base64',
          timeoutMs: 90000,
        });
        if (!dl.ok || !dl.body) {
          this.resolveCall(callId, { ok: false, error: dl.error ?? `download failed (${dl.status})` });
          return;
        }
        const b64 = new util.Base64Helper();
        const bytes = b64.decodeSync(dl.body.replace(/\s+/g, ''));
        const res = await this.mods.installFromZipBytes(bytes);
        this.resolveCall(callId, { ok: res.ok, data: res as Object, error: res.error });
        return;
      }
      if (action === 'usbDacInvoke') {
        const p = JSON.parse(payloadJson) as UsbDacInvokePayload;
        const usbAct = typeof p.action === 'string' ? p.action : '';
        const usbPayload = p.payload ?? {};
        const data = await this.usbDac.invoke(usbAct, usbPayload);
        this.resolveCall(callId, { ok: true, data });
        return;
      }
      if (action === 'pickLocalMedia') {
        const p: PickMediaPayload = payloadJson ? (JSON.parse(payloadJson) as PickMediaPayload) : {};
        const items = await this.media.pickLocalMedia(p.accept ?? 'any', p.maxSelect ?? 10);
        this.resolveCall(callId, { ok: true, data: items as Object });
        return;
      }
      if (action === 'listLocalMedia') {
        const items = this.media.listEntries();
        this.resolveCall(callId, { ok: true, data: items as Object });
        return;
      }
      if (action === 'deleteLocalMedia') {
        const p = JSON.parse(payloadJson) as DeleteMediaPayload;
        const ok = this.media.deleteEntry(p.id ?? '');
        const res: Record<string, Object> = { 'ok': ok };
        this.resolveCall(callId, { ok: true, data: res as Object });
        return;
      }
      if (action === 'wsConnect') {
        const req = JSON.parse(payloadJson) as WsConnectReq;
        const ok = await this.ws.connect(req);
        const res: Record<string, Object> = { 'ok': ok };
        this.resolveCall(callId, { ok, data: res as Object, error: ok ? undefined : 'ws connect failed' });
        return;
      }
      if (action === 'wsSend') {
        const req = JSON.parse(payloadJson) as WsSendReq;
        const ok = await this.ws.send(req);
        const res: Record<string, Object> = { 'ok': ok };
        this.resolveCall(callId, { ok, data: res as Object });
        return;
      }
      if (action === 'wsClose') {
        const req = JSON.parse(payloadJson) as WsCloseReq;
        const ok = await this.ws.close(req);
        const res: Record<string, Object> = { 'ok': ok };
        this.resolveCall(callId, { ok, data: res as Object });
        return;
      }
      if (action === 'restoreMobileBuiltinMods') {
        const list = this.mods.restoreBuiltinMods();
        this.resolveCall(callId, { ok: true, data: list as Object });
        return;
      }
      if (action === 'getWindowGlassConfig') {
        await this.initPromise;
        let mode = AppStorage.get<string>('mobileGlassMode') ?? 'off';
        let immersiveLight = AppStorage.get<boolean>('mobileImmersiveLight') ?? false;
        let themeBg = AppStorage.get<string>('mobileThemeBg') ?? '#FF09090B';
        try {
          const raw = await this.vault.get(WINDOW_GLASS_VAULT_KEY);
          if (raw) {
            const parsed = JSON.parse(raw) as WindowGlassConfigPayload;
            if (parsed.mode === 'off' || parsed.mode === 'ambient' || parsed.mode === 'desktop') mode = parsed.mode;
            if (typeof parsed.immersiveLight === 'boolean') immersiveLight = parsed.immersiveLight;
            if (typeof parsed.themeBg === 'string' && parsed.themeBg) themeBg = normalizeArgbHex(parsed.themeBg, themeBg);
          }
        } catch {
          // keep current AppStorage defaults
        }
        AppStorage.setOrCreate<string>('mobileGlassMode', mode);
        AppStorage.setOrCreate<boolean>('mobileImmersiveLight', immersiveLight);
        AppStorage.setOrCreate<string>('mobileThemeBg', themeBg);
        this.applyWindowGlassBg(mode, themeBg);
        const info: Record<string, Object> = {
          'mode': mode,
          'immersiveLight': immersiveLight,
          'themeBg': themeBg,
        };
        this.resolveCall(callId, { ok: true, data: info as Object });
        return;
      }
      if (action === 'setWindowGlassConfig') {
        await this.initPromise;
        const p = JSON.parse(payloadJson) as WindowGlassConfigPayload;
        const prevMode = AppStorage.get<string>('mobileGlassMode') ?? 'off';
        const mode = (p.mode === 'off' || p.mode === 'ambient' || p.mode === 'desktop') ? p.mode : prevMode;
        const immersiveLight = typeof p.immersiveLight === 'boolean'
          ? p.immersiveLight
          : (AppStorage.get<boolean>('mobileImmersiveLight') ?? false);
        const themeBg = p.themeBg
          ? normalizeArgbHex(p.themeBg, AppStorage.get<string>('mobileThemeBg') ?? '#FF09090B')
          : (AppStorage.get<string>('mobileThemeBg') ?? '#FF09090B');
        AppStorage.setOrCreate<string>('mobileGlassMode', mode);
        AppStorage.setOrCreate<boolean>('mobileImmersiveLight', immersiveLight);
        AppStorage.setOrCreate<string>('mobileThemeBg', themeBg);
        this.applyWindowGlassBg(mode, themeBg);
        const persisted: WindowGlassConfigPayload = { mode, immersiveLight, themeBg };
        await this.vault.set(WINDOW_GLASS_VAULT_KEY, JSON.stringify(persisted));
        const info: Record<string, Object> = {
          'mode': mode,
          'immersiveLight': immersiveLight,
          'themeBg': themeBg,
        };
        this.resolveCall(callId, { ok: true, data: info as Object });
        return;
      }
      if (action === 'uninstallMobileMod') {
        const p = JSON.parse(payloadJson) as Record<string, Object>;
        const list = this.mods.uninstallMod(String(p['modId'] ?? ''));
        this.resolveCall(callId, { ok: true, data: list as Object });
        return;
      }
      if (action === 'exportMobileModsBundle') {
        const bundle = this.mods.exportModsBundle();
        this.resolveCall(callId, { ok: true, data: bundle as Object });
        return;
      }
      if (action === 'importMobileModsBundle') {
        const p = JSON.parse(payloadJson) as ImportModsBundlePayload;
        const res = this.mods.importModsBundle(Array.isArray(p.mods) ? p.mods : []);
        this.resolveCall(callId, { ok: res.ok, data: res as Object });
        return;
      }
      if (action === 'syncMobileModStates') {
        const p = JSON.parse(payloadJson) as SyncModStatesPayload;
        const list = this.mods.syncModStates(p.enabledMap ?? {});
        this.resolveCall(callId, { ok: true, data: list as Object });
        return;
      }
      if (action === 'setContinuationState') {
        AppStorage.setOrCreate<string>('foliaContinuationState', payloadJson || '{}');
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      if (action === 'moveToBackground') {
        await this.context.moveAbilityToBackground();
        this.resolveCall(callId, { ok: true, data: null });
        return;
      }
      this.resolveCall(callId, { ok: false, error: `Unknown action: ${action}` });
    } catch (err) {
      const e = err as BusinessError;
      const errMsg = e?.message ?? String(err);
      if (this.onDebugLog) {
        this.onDebugLog(`[FoliaBridgeErr] action=${action} err=${errMsg}`);
      }
      this.resolveCall(callId, { ok: false, error: errMsg });
    }
  }

  private async triggerVibrate(durationMs: number): Promise<void> {
    try {
      await vibrator.startVibration(
        { type: 'time', duration: Math.max(5, Math.min(200, durationMs)) },
        { id: 0, usage: 'touch' }
      );
    } catch {
      // ignore on devices without vibrator
    }
  }

  private async openExternalUrl(url: string): Promise<boolean> {
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
      return false;
    }
    try {
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: url,
      };
      await this.context.startAbility(want);
      return true;
    } catch (err) {
      const e = err as BusinessError;
      console.warn(`[FoliaExternal] open failed: ${e?.code} ${e?.message}`);
      return false;
    }
  }

  private applyWindowGlassBg(mode: string, themeBg: string): void {
    try {
      const mainWin = AppStorage.get<window.Window>('foliaMainWindow');
      if (mainWin) {
        mainWin.setWindowBackgroundColor(mode === 'desktop' ? '#00000000' : themeBg);
      }
    } catch {
      // ignore if window not yet ready
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.cancelBgStopTimer();
    this.httpBlobs.forEach((entry: HttpBlobEntry) => {
      try { fs.unlinkSync(entry.path); } catch { /* ignore */ }
    });
    this.httpBlobs.clear();
    this.uploadBlobs.forEach((entry: HttpBlobEntry) => {
      try { fs.unlinkSync(entry.path); } catch { /* ignore */ }
    });
    this.uploadBlobs.clear();
    this.ws.destroy();
    this.hifiProxy.destroy();
    this.hifi.destroy();
    this.usbDac.destroy();
    await this.avSession.destroy();
    await this.bgTask.stopAudioPlayback();
  }
}
