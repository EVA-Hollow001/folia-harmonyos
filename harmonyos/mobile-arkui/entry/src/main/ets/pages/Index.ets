import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { CastAnchorRect, FoliaMobileBridge } from '../bridge/FoliaMobileBridge';
import { MobileModBundleItem } from '../bridge/MobileModStore';

interface LanSyncSnapshotPayload {
  pureMods?: MobileModBundleItem[];
}

interface LanSyncPullPayload {
  ok?: boolean;
  snapshot?: LanSyncSnapshotPayload;
}

interface PendingOpenAudioPayload {
  uri?: string;
  seq?: string;
}

const APP_ORIGIN = 'https://folia.local';
const LOCAL_AUDIO_PREFIX = 'https://folia.local/local-audio/';
const MOBILE_MEDIA_PREFIX = 'https://folia.local/mobile-media/';
const MOBILE_MODS_PREFIX = 'https://folia.local/mobile-mods/';
const MOBILE_BLOB_PREFIX = 'https://folia.local/mobile-blob/';

const MIME_MAP: Record<string, string> = {
  'html': 'text/html',
  'htm': 'text/html',
  'js': 'application/javascript',
  'mjs': 'application/javascript',
  'css': 'text/css',
  'json': 'application/json',
  'svg': 'image/svg+xml',
  'png': 'image/png',
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'webp': 'image/webp',
  'gif': 'image/gif',
  'ico': 'image/x-icon',
  'wasm': 'application/wasm',
  'woff': 'font/woff',
  'woff2': 'font/woff2',
  'ttf': 'font/ttf',
  'mp3': 'audio/mpeg',
  'flac': 'audio/flac',
  'wav': 'audio/wav',
  'm4a': 'audio/mp4',
  'ogg': 'audio/ogg',
  'mp4': 'video/mp4',
  'm4v': 'video/mp4',
  'webm': 'video/webm',
  'mov': 'video/quicktime',
  'webmanifest': 'application/manifest+json',
  'txt': 'text/plain',
};

function guessMime(path: string): string {
  const clean = path.split('?')[0].split('#')[0];
  const dot = clean.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = clean.substring(dot + 1).toLowerCase();
  return MIME_MAP[ext] ?? 'application/octet-stream';
}

function isBinaryMime(mime: string): boolean {
  return mime.startsWith('image/') && !mime.includes('svg')
    || mime.startsWith('audio/')
    || mime.startsWith('video/')
    || mime.startsWith('font/')
    || mime === 'application/wasm'
    || mime === 'application/octet-stream';
}

function isTrustedLanSyncUrl(raw: string): boolean {
  const trimmed = raw.trim();
  const m = /^https?:\/\/([^\/\s@?#]+)(?:[\/?#]|$)/i.exec(trimmed);
  if (!m || !m[1]) return false;
  const authority = m[1];
  if (authority.startsWith('[')) return false;
  const colonIdx = authority.lastIndexOf(':');
  let host = authority;
  if (colonIdx >= 0) {
    host = authority.substring(0, colonIdx);
    const portStr = authority.substring(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portStr)) return false;
    const port = Number(portStr);
    if (port < 1 || port > 65535) return false;
  }
  const lowerHost = host.toLowerCase();
  if (lowerHost === 'localhost' || lowerHost === '127.0.0.1') return true;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lowerHost);
  if (!octets) return false;
  const a = Number(octets[1]);
  const b = Number(octets[2]);
  const c = Number(octets[3]);
  const d = Number(octets[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

@Entry
@Component
struct Index {
  private webController: webview.WebviewController = new webview.WebviewController();
  private bridge: FoliaMobileBridge | null = null;
  private abilityContext: common.UIAbilityContext | null = null;
  private debugLogPath: string = '';
  private debugLogBytes: number = 0;
  @StorageProp('safeAreaTop') @Watch('onSafeAreaChanged') safeAreaTop: number = 0;
  @StorageProp('safeAreaBottom') @Watch('onSafeAreaChanged') safeAreaBottom: number = 0;
  @StorageProp('safeAreaLeft') @Watch('onSafeAreaChanged') safeAreaLeft: number = 0;
  @StorageProp('safeAreaRight') @Watch('onSafeAreaChanged') safeAreaRight: number = 0;
  @StorageProp('keyboardHeight') @Watch('onKeyboardHeightChanged') keyboardHeight: number = 0;
  @StorageProp('mobileGlassMode') mobileGlassMode: string = 'off';
  @StorageProp('mobileImmersiveLight') mobileImmersiveLight: boolean = false;
  @StorageProp('mobileThemeBg') mobileThemeBg: string = '#FF09090B';
  @StorageProp('systemColorMode') @Watch('onSystemColorModeChanged') systemColorMode: string = '';
  @StorageProp('foliaPendingContinuation') @Watch('onPendingContinuationChanged') pendingContinuation: string = '';
  @StorageProp('foliaPendingLanSyncUrl') @Watch('onPendingLanSyncChanged') pendingLanSyncUrl: string = '';
  @StorageProp('foliaPendingOpenAudioPayload') @Watch('onPendingOpenAudioChanged') pendingOpenAudioPayload: string = '';
  private lanSyncRunning: boolean = false;
  private externalAudioInFlight: boolean = false;
  @State webReady: boolean = false;

  private appendDebugLog(line: string): void {
    if (!this.debugLogPath || this.debugLogBytes > 256 * 1024) return;
    let f: fs.File | null = null;
    try {
      const ts = new Date().toISOString().substring(11, 23);
      const entry = `[${ts}] ${line}\n`;
      f = fs.openSync(this.debugLogPath, fs.OpenMode.CREATE | fs.OpenMode.APPEND | fs.OpenMode.WRITE_ONLY);
      fs.writeSync(f.fd, entry);
      this.debugLogBytes += entry.length;
    } catch {
      // ignore logging error
    } finally {
      if (f) {
        try { fs.closeSync(f); } catch { /* ignore */ }
      }
    }
  }

  aboutToAppear(): void {
    this.abilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.debugLogPath = `${this.abilityContext.filesDir}/folia_mobile_debug.log`;
    this.debugLogBytes = 0;
    try {
      const f = fs.openSync(this.debugLogPath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      fs.closeSync(f);
    } catch {
      // ignore
    }
    try {
      webview.WebviewController.setWebDebuggingAccess(true);
    } catch {
      // ignore
    }
    this.appendDebugLog('[FoliaMobile] Index aboutToAppear');
    try {
      const legacyWebDir = `${this.abilityContext.filesDir}/web`;
      if (fs.accessSync(legacyWebDir)) {
        fs.rmdirSync(legacyWebDir);
        this.appendDebugLog('[FoliaMobile] cleaned legacy files/web cache');
      }
    } catch {
      // ignore if absent or unable to remove
    }
    this.bridge = new FoliaMobileBridge(
      this.abilityContext,
      this.webController,
      (_rect: CastAnchorRect) => {},
      (line: string) => {
        this.appendDebugLog(line);
      },
      () => {
        this.focusWebComponent();
      }
    );
  }

  aboutToDisappear(): void {
    if (this.bridge) {
      void this.bridge.destroy();
      this.bridge = null;
    }
  }

  onSafeAreaChanged(): void {
    if (this.bridge && this.webReady) {
      this.bridge.emitEvent('safeArea', JSON.stringify({
        top: this.safeAreaTop,
        bottom: this.safeAreaBottom,
        left: this.safeAreaLeft,
        right: this.safeAreaRight,
      }));
    }
  }

  onKeyboardHeightChanged(): void {
    if (this.bridge && this.webReady) {
      this.bridge.emitEvent('keyboardHeight', JSON.stringify({
        height: this.keyboardHeight > 0 ? this.keyboardHeight : 0,
      }));
    }
  }

  private focusWebComponent(): void {
    try {
      this.getUIContext().getFocusController().requestFocus('foliaWeb');
    } catch {
      // ignore
    }
    try {
      this.webController.requestFocus();
    } catch {
      // ignore
    }
  }

  onSystemColorModeChanged(): void {
    if (this.bridge && this.webReady && this.systemColorMode) {
      this.bridge.emitEvent('systemColorMode', JSON.stringify({ mode: this.systemColorMode }));
    }
  }

  onPendingContinuationChanged(): void {
    if (this.pendingContinuation && this.bridge && this.webReady) {
      const payload = this.pendingContinuation;
      AppStorage.setOrCreate<string>('foliaPendingContinuation', '');
      this.bridge.emitEvent('continuation:restore', payload);
    }
  }

  onPendingOpenAudioChanged(): void {
    if (this.pendingOpenAudioPayload && this.bridge) {
      void this.flushPendingExternalAudio();
    }
  }

  private async flushPendingExternalAudio(): Promise<void> {
    if (this.externalAudioInFlight || !this.bridge || !this.pendingOpenAudioPayload) return;
    const raw = this.pendingOpenAudioPayload;
    AppStorage.setOrCreate<string>('foliaPendingOpenAudioPayload', '');
    this.externalAudioInFlight = true;
    try {
      const parsed = JSON.parse(raw) as PendingOpenAudioPayload;
      const uri = typeof parsed?.uri === 'string' ? parsed.uri.trim() : '';
      const seq = typeof parsed?.seq === 'string' ? parsed.seq : `${Date.now()}`;
      if (!uri) return;
      const ev = await this.bridge.handleExternalAudioUri(uri, seq);
      if (ev) {
        const line = `[FoliaMobile] externalAudio ready id=${ev.item.id} name=${ev.item.name} size=${ev.item.size}`;
        console.info(line);
        this.appendDebugLog(line);
        if (this.webReady) {
          this.bridge.emitEvent('externalAudio:open', JSON.stringify(ev));
        }
      } else {
        const line = `[FoliaMobile] externalAudio import failed uri=${uri}`;
        console.warn(line);
        this.appendDebugLog(line);
      }
    } catch (err) {
      this.appendDebugLog(`[FoliaMobile] flushPendingExternalAudio error: ${String(err)}`);
    } finally {
      this.externalAudioInFlight = false;
      if (this.pendingOpenAudioPayload && this.bridge) {
        void this.flushPendingExternalAudio();
      }
    }
  }

  onPendingLanSyncChanged(): void {
    if (this.pendingLanSyncUrl && this.webReady) {
      void this.triggerPendingLanSync();
    }
  }

  private async triggerPendingLanSync(): Promise<void> {
    if (this.lanSyncRunning || !this.bridge || !this.pendingLanSyncUrl) return;
    const targetBase = this.pendingLanSyncUrl.trim().replace(/\/+$/, '');
    AppStorage.setOrCreate<string>('foliaPendingLanSyncUrl', '');
    if (!isTrustedLanSyncUrl(targetBase)) {
      this.appendDebugLog('[FoliaLanSync] rejected untrusted LAN sync url');
      return;
    }
    this.lanSyncRunning = true;
    try {
      this.appendDebugLog(`[FoliaLanSync] pulling from ${targetBase}/folia-sync/pull?scope=mobile`);
      const res = await this.bridge.netProxy.fetch({
        url: `${targetBase}/folia-sync/pull?scope=mobile`,
        method: 'GET',
        headers: { 'X-Folia-Sync-Pin': 'folia' },
        timeoutMs: 90000,
        allowSelfSigned: true,
      });
      if (!res.ok || !res.body) {
        this.appendDebugLog(`[FoliaLanSync] pull failed status=${res.status} err=${res.error ?? ''}`);
        return;
      }
      let bodyText = res.body;
      if (res.isBase64) {
        try {
          const b64Helper = new util.Base64Helper();
          const rawBytes = b64Helper.decodeSync(res.body.replace(/\s+/g, ''));
          bodyText = util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(rawBytes);
        } catch (decodeErr) {
          this.appendDebugLog(`[FoliaLanSync] base64 decode failed: ${String(decodeErr)}`);
          return;
        }
      }
      const parsed = JSON.parse(bodyText) as LanSyncPullPayload;
      const mods: MobileModBundleItem[] = parsed?.snapshot?.pureMods ?? [];
      const importRes = this.bridge.mods.importModsBundle(mods);
      const hasThree = this.bridge.mods.readModFile('album-wall-folia', 'vendor/three.module.js') !== null;
      const hasRhineLab = this.bridge.mods.readModFile('folia-rhinelab', 'terminal-d4e82f222962.mjs') !== null;
      this.appendDebugLog(`[FoliaLanSync] pull status=${res.status} ok=${importRes.ok} imported=${importRes.imported} hasThree=${hasThree} hasRhineLab=${hasRhineLab}`);
      if (importRes.imported > 0) {
        this.webController.refresh();
      }
    } catch (err) {
      this.appendDebugLog(`[FoliaLanSync] error: ${String(err)}`);
    } finally {
      this.lanSyncRunning = false;
      if (this.pendingLanSyncUrl && this.webReady) {
        void this.triggerPendingLanSync();
      }
    }
  }

  onBackPress(): boolean {
    if (this.bridge && this.webReady) {
      this.bridge.emitEvent('backPress', '{}');
      return true;
    }
    return false;
  }

  private handleLocalAudioRequest(url: string, headers: Array<Header>): WebResourceResponse | null {
    if (!this.bridge) return this.buildErrorResponse(503, 'Service Unavailable');
    const rawId = url.substring(LOCAL_AUDIO_PREFIX.length).split('?')[0].split('#')[0];
    const entry = this.bridge.localAudio.getEntry(rawId);
    if (!entry) return this.buildErrorResponse(404, 'Not Found');
    if (entry.size <= 0) {
      // Lazily stat via a 1-byte probe so Range headers can validate against real file size
      this.bridge.localAudio.readRange(rawId, 0, 0);
    }

    let start = 0;
    let end = entry.size > 0 ? entry.size - 1 : 0;
    let hasRange = false;
    let invalidRange = false;
    for (let i = 0; i < headers.length; i++) {
      const h: Header = headers[i];
      if (h.headerKey.toLowerCase() === 'range' && h.headerValue.startsWith('bytes=')) {
        const rangePart = h.headerValue.substring(6).split(',')[0].trim();
        const segs = rangePart.split('-');
        const startStr = (segs[0] ?? '').trim();
        const endStr = segs.length > 1 ? segs[1].trim() : '';
        hasRange = true;
        if (entry.size <= 0) {
          invalidRange = true;
          break;
        }
        if (startStr.length === 0 && endStr.length > 0) {
          // 后缀范围 bytes=-suffix
          const suffix = parseInt(endStr, 10);
          if (isNaN(suffix) || suffix <= 0) {
            invalidRange = true;
            break;
          }
          start = Math.max(0, entry.size - suffix);
          end = entry.size - 1;
        } else {
          const parsedStart = parseInt(startStr, 10);
          if (isNaN(parsedStart) || parsedStart < 0 || parsedStart >= entry.size) {
            invalidRange = true;
            break;
          }
          start = parsedStart;
          if (endStr.length > 0) {
            const parsedEnd = parseInt(endStr, 10);
            if (isNaN(parsedEnd) || parsedEnd < start) {
              invalidRange = true;
              break;
            }
            end = Math.min(parsedEnd, entry.size - 1);
          } else {
            end = Math.min(start + 2 * 1024 * 1024 - 1, entry.size - 1);
          }
        }
        break;
      }
    }

    if (invalidRange) {
      const errResp = new WebResourceResponse();
      errResp.setResponseData('');
      errResp.setResponseMimeType('text/plain');
      errResp.setResponseEncoding('utf-8');
      errResp.setResponseCode(416);
      errResp.setReasonMessage('Range Not Satisfiable');
      errResp.setResponseHeader([
        { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
        { headerKey: 'Content-Range', headerValue: `bytes */${entry.size}` },
        { headerKey: 'Content-Length', headerValue: '0' },
        { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
      ]);
      return errResp;
    }

    const buf = this.bridge.localAudio.readRange(rawId, start, end);
    if (!buf) return this.buildErrorResponse(404, 'Not Found');
    if (buf.byteLength === 0 && hasRange) {
      return this.buildErrorResponse(416, 'Range Not Satisfiable', [
        { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
        { headerKey: 'Content-Range', headerValue: `bytes */${entry.size}` },
      ]);
    }
    const resp = new WebResourceResponse();
    resp.setResponseData(buf);
    resp.setResponseMimeType(entry.mimeType);
    resp.setResponseCode(hasRange ? 206 : 200);
    resp.setReasonMessage(hasRange ? 'Partial Content' : 'OK');
    const respHeaders: Array<Header> = [
      { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
      { headerKey: 'Content-Length', headerValue: String(buf.byteLength) },
      { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
    ];
    if (hasRange && buf.byteLength > 0) {
      const actualEnd = start + buf.byteLength - 1;
      respHeaders.push({ headerKey: 'Content-Range', headerValue: `bytes ${start}-${actualEnd}/${entry.size}` });
    }
    resp.setResponseHeader(respHeaders);
    return resp;
  }

  private buildErrorResponse(code: number, reason: string, extraHeaders?: Array<Header>): WebResourceResponse {
    const errResp = new WebResourceResponse();
    errResp.setResponseData('');
    errResp.setResponseMimeType('text/plain');
    errResp.setResponseEncoding('utf-8');
    errResp.setResponseCode(code);
    errResp.setReasonMessage(reason);
    const hdrs: Array<Header> = [
      { headerKey: 'Content-Length', headerValue: '0' },
      { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
    ];
    if (extraHeaders) {
      for (let i = 0; i < extraHeaders.length; i++) hdrs.push(extraHeaders[i]);
    }
    errResp.setResponseHeader(hdrs);
    return errResp;
  }

  private handleMobileMediaRequest(url: string, headers: Array<Header>): WebResourceResponse | null {
    if (!this.bridge) return null;
    const rawId = url.substring(MOBILE_MEDIA_PREFIX.length).split('?')[0].split('#')[0];
    const entry = this.bridge.media.getEntry(rawId);
    if (!entry) return this.buildErrorResponse(404, 'Not Found');

    let start = 0;
    let end = entry.size > 0 ? entry.size - 1 : 0;
    let hasRange = false;
    let invalidRange = false;
    for (let i = 0; i < headers.length; i++) {
      const h: Header = headers[i];
      if (h.headerKey.toLowerCase() === 'range' && h.headerValue.startsWith('bytes=')) {
        const rangePart = h.headerValue.substring(6).split(',')[0].trim();
        const segs = rangePart.split('-');
        const startStr = (segs[0] ?? '').trim();
        const endStr = segs.length > 1 ? segs[1].trim() : '';
        hasRange = true;
        if (entry.size <= 0) {
          invalidRange = true;
          break;
        }
        if (startStr.length === 0 && endStr.length > 0) {
          const suffix = parseInt(endStr, 10);
          if (isNaN(suffix) || suffix <= 0) {
            invalidRange = true;
            break;
          }
          start = Math.max(0, entry.size - suffix);
          end = entry.size - 1;
        } else {
          const parsedStart = parseInt(startStr, 10);
          if (isNaN(parsedStart) || parsedStart < 0 || parsedStart >= entry.size) {
            invalidRange = true;
            break;
          }
          start = parsedStart;
          if (endStr.length > 0) {
            const parsedEnd = parseInt(endStr, 10);
            if (isNaN(parsedEnd) || parsedEnd < start) {
              invalidRange = true;
              break;
            }
            end = Math.min(parsedEnd, entry.size - 1);
          } else {
            end = Math.min(start + 2 * 1024 * 1024 - 1, entry.size - 1);
          }
        }
        break;
      }
    }

    if (invalidRange) {
      return this.buildErrorResponse(416, 'Range Not Satisfiable', [
        { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
        { headerKey: 'Content-Range', headerValue: `bytes */${entry.size}` },
      ]);
    }

    const buf = this.bridge.media.readRange(rawId, start, end);
    if (!buf) return this.buildErrorResponse(404, 'Not Found');
    if (buf.byteLength === 0 && hasRange) {
      return this.buildErrorResponse(416, 'Range Not Satisfiable', [
        { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
        { headerKey: 'Content-Range', headerValue: `bytes */${entry.size}` },
      ]);
    }
    const resp = new WebResourceResponse();
    resp.setResponseData(buf);
    resp.setResponseMimeType(entry.mimeType);
    resp.setResponseCode(hasRange ? 206 : 200);
    resp.setReasonMessage(hasRange ? 'Partial Content' : 'OK');
    const respHeaders: Array<Header> = [
      { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
      { headerKey: 'Content-Length', headerValue: String(buf.byteLength) },
      { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
    ];
    if (hasRange && buf.byteLength > 0) {
      respHeaders.push({ headerKey: 'Content-Range', headerValue: `bytes ${start}-${start + buf.byteLength - 1}/${entry.size}` });
    }
    resp.setResponseHeader(respHeaders);
    return resp;
  }

  private handleIntercept(url: string, headers: Array<Header>): WebResourceResponse | null {
    if (url.startsWith(LOCAL_AUDIO_PREFIX)) {
      return this.handleLocalAudioRequest(url, headers);
    }
    if (url.startsWith(MOBILE_MEDIA_PREFIX)) {
      return this.handleMobileMediaRequest(url, headers);
    }
    if (url.startsWith(MOBILE_BLOB_PREFIX) && this.bridge) {
      const token = url.substring(MOBILE_BLOB_PREFIX.length).split('?')[0].split('#')[0];
      const buf = this.bridge.readHttpBlob(token);
      if (buf) {
        const resp = new WebResourceResponse();
        resp.setResponseData(buf);
        resp.setResponseMimeType('application/octet-stream');
        resp.setResponseCode(200);
        resp.setReasonMessage('OK');
        resp.setResponseHeader([
          { headerKey: 'Content-Length', headerValue: String(buf.byteLength) },
          { headerKey: 'Cache-Control', headerValue: 'no-store' },
          { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
        ]);
        return resp;
      }
      return this.buildErrorResponse(404, 'Not Found');
    }
    if (url.startsWith(MOBILE_MODS_PREFIX) && this.bridge) {
      const rest = url.substring(MOBILE_MODS_PREFIX.length).split('?')[0].split('#')[0];
      const slash = rest.indexOf('/');
      if (slash > 0) {
        const modId = rest.substring(0, slash);
        let relPath = rest.substring(slash + 1);
        try { relPath = decodeURIComponent(relPath); } catch { /* keep raw */ }
        if (relPath.indexOf('..') >= 0 || relPath.indexOf('\\') >= 0) return this.buildErrorResponse(403, 'Forbidden');
        const buf = this.bridge.mods.readModFile(modId, relPath);
        if (buf) {
          const mime = guessMime(relPath);
          const resp = new WebResourceResponse();
          resp.setResponseData(buf);
          resp.setResponseMimeType(mime);
          if (!isBinaryMime(mime)) resp.setResponseEncoding('utf-8');
          resp.setResponseCode(200);
          resp.setReasonMessage('OK');
          resp.setResponseHeader([
            { headerKey: 'Cache-Control', headerValue: 'no-store, no-cache, must-revalidate' },
            { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
          ]);
          return resp;
        }
      }
      return this.buildErrorResponse(404, 'Not Found');
    }
    if (!url.startsWith(APP_ORIGIN)) {
      return null;
    }

    let relPath = url.substring(APP_ORIGIN.length).split('?')[0].split('#')[0];
    try { relPath = decodeURIComponent(relPath); } catch { /* keep raw */ }
    if (relPath.indexOf('..') >= 0 || relPath.indexOf('\\') >= 0) {
      return this.buildErrorResponse(403, 'Forbidden');
    }
    if (relPath === '' || relPath === '/') {
      relPath = '/index.html';
    }
    if (relPath.startsWith('/')) {
      relPath = relPath.substring(1);
    }

    if (!this.abilityContext) {
      return null;
    }
    try {
      const rawFilePath = `web/${relPath}`;
      const content: Uint8Array = this.abilityContext.resourceManager.getRawFileContentSync(rawFilePath);
      const mime = guessMime(relPath);
      const resp = new WebResourceResponse();
      const copyBuf = content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength);
      resp.setResponseData(copyBuf);
      resp.setResponseMimeType(mime);
      if (!isBinaryMime(mime)) {
        resp.setResponseEncoding('utf-8');
      }
      resp.setResponseCode(200);
      resp.setReasonMessage('OK');
      resp.setResponseHeader([
        { headerKey: 'Cache-Control', headerValue: relPath === 'index.html' ? 'no-cache' : 'public, max-age=3600' },
        { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
      ]);
      return resp;
    } catch (err) {
      const e = err as BusinessError;
      if (relPath.indexOf('.') < 0) {
        try {
          const fallback = this.abilityContext.resourceManager.getRawFileContentSync('web/index.html');
          const resp = new WebResourceResponse();
          resp.setResponseData(fallback.buffer.slice(fallback.byteOffset, fallback.byteOffset + fallback.byteLength));
          resp.setResponseMimeType('text/html');
          resp.setResponseEncoding('utf-8');
          resp.setResponseCode(200);
          resp.setReasonMessage('OK');
          return resp;
        } catch {
          // ignore
        }
      }
      console.warn(`[FoliaWeb] rawfile miss ${relPath}: ${e?.message ?? ''}`);
      return null;
    }
  }

  private isTrustedLocalOrPrivateHost(rawUrl: string): boolean {
    if (!rawUrl) return false;
    const m = /^https?:\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(rawUrl.trim());
    if (!m) return false;
    const host = m[1].toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1' || host === 'folia.local') return true;
    if (host === 'eva-01.cn' || host.endsWith('.eva-01.cn')) return true;
    if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home')) return true;
    const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!ip) return false;
    const a = parseInt(ip[1], 10);
    const b = parseInt(ip[2], 10);
    const c = parseInt(ip[3], 10);
    const d = parseInt(ip[4], 10);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Web({ src: `${APP_ORIGIN}/index.html`, controller: this.webController })
        .id('foliaWeb')
        .width('100%')
        .height('100%')
        .focusable(true)
        .defaultFocus(true)
        .focusOnTouch(true)
        .keyboardAvoidMode(WebKeyboardAvoidMode.RESIZE_CONTENT)
        .blurOnKeyboardHideMode(BlurOnKeyboardHideMode.SILENT)
        .onInterceptKeyboardAttach((info: WebKeyboardCallbackInfo): WebKeyboardOptions => {
          this.appendDebugLog(`[FoliaIME] attach attrs=${JSON.stringify(info?.attributes ?? {})}`);
          return { useSystemKeyboard: true };
        })
        .backgroundColor(this.mobileGlassMode === 'desktop' ? Color.Transparent : this.mobileThemeBg)
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .databaseAccess(true)
        .fileAccess(true)
        .imageAccess(true)
        .onlineImageAccess(true)
        .mediaPlayGestureAccess(false)
        .mixedMode(MixedMode.All)
        .overviewModeAccess(true)
        .zoomAccess(false)
        .javaScriptProxy({
          object: this.bridge,
          name: '__foliaMobileProxy',
          methodList: ['callAsync', 'getSafeAreaJson'],
          controller: this.webController,
        })
        .javaScriptOnDocumentStart([
          {
            script: `
              (function() {
                if (window.__foliaMobileBooted) return;
                window.__foliaMobileBooted = true;
                var pending = new Map();
                var listeners = new Map();
                var seq = 0;

                window.__foliaNativeResolve = function(callId, res) {
                  var entry = pending.get(callId);
                  if (!entry) return;
                  pending.delete(callId);
                  if (entry.timer) clearTimeout(entry.timer);
                  if (res && res.ok) entry.resolve(res.data);
                  else entry.reject(new Error((res && res.error) || 'native bridge error'));
                };

                function isElementVisible(el) {
                  if (!el) return false;
                  var r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                }

                window.__foliaNativeEvent = function(name, data) {
                  var arr = listeners.get(name);
                  if (name === 'safeArea' && data) {
                    document.documentElement.style.setProperty('--safe-area-top', (data.top || 0) + 'px');
                    document.documentElement.style.setProperty('--safe-area-bottom', (data.bottom || 0) + 'px');
                    document.documentElement.style.setProperty('--safe-area-left', (data.left || 0) + 'px');
                    document.documentElement.style.setProperty('--safe-area-right', (data.right || 0) + 'px');
                  }
                  if (name === 'keyboardHeight' && data) {
                    document.documentElement.style.setProperty('--keyboard-height', (data.height || 0) + 'px');
                  }
                  if (name === 'backPress') {
                    if (arr && arr.length > 0) {
                      var handled = false;
                      arr.forEach(function(fn) {
                        try {
                          var ret = fn(data);
                          if (ret !== false) handled = true;
                        } catch (e) {}
                      });
                      if (handled) return;
                    }
                    window.foliaMobile.moveToBackground();
                    return;
                  }
                  if (arr) {
                    arr.forEach(function(fn) {
                      try { fn(data); } catch (e) {}
                    });
                  }
                };

                var LONG_TIMEOUT_ACTIONS = {
                  pickLocalAudio: 1,
                  pickLocalAudioFolder: 1,
                  pickTextFiles: 1,
                  pickLocalMedia: 1,
                  installMobileModZip: 1,
                  installMobileModFromUrl: 1,
                  usbDacInvoke: 1,
                  saveCloudSyncFile: 1,
                  httpFetch: 1,
                  importMobileModsBundle: 1,
                  exportMobileModsBundle: 1,
                  syncMobileModStates: 1,
                  stageUploadChunk: 1
                };

                function call(action, payload) {
                  return new Promise(function(resolve, reject) {
                    var id = 'm_' + (++seq);
                    var timeoutMs = LONG_TIMEOUT_ACTIONS[action] ? 600000 : 65000;
                    var timer = setTimeout(function() {
                      var entry = pending.get(id);
                      if (!entry) return;
                      pending.delete(id);
                      entry.reject(new Error('bridge timeout: ' + action));
                    }, timeoutMs);
                    pending.set(id, { resolve: resolve, reject: reject, timer: timer });
                    try {
                      window.__foliaMobileProxy.callAsync(id, action, JSON.stringify(payload || {}));
                    } catch (err) {
                      clearTimeout(timer);
                      pending.delete(id);
                      reject(err);
                    }
                  });
                }

                var __foliaOrigFetch = (typeof window.fetch === 'function') ? window.fetch.bind(window) : null;

                function __foliaBytesToBase64(bytes) {
                  var parts = [];
                  var chunk = 0x8000;
                  for (var i = 0; i < bytes.length; i += chunk) {
                    var sub = bytes.subarray(i, Math.min(i + chunk, bytes.length));
                    parts.push(String.fromCharCode.apply(null, sub));
                  }
                  return btoa(parts.join(''));
                }

                function mobileHttpFetch(req) {
                  var payload = Object.assign({}, req || {});
                  var bodyB64 = (typeof payload.bodyBase64 === 'string') ? payload.bodyBase64.replace(/\\s+/g, '') : '';
                  payload.bodyBase64 = bodyB64;
                  var stagePromise = Promise.resolve();
                  if (bodyB64.length > 512 * 1024) {
                    var uploadId = 'up_' + Date.now() + '_' + (++seq);
                    var CHUNK = 262144;
                    var offset = 0;
                    var first = true;
                    payload.bodyBase64 = '';
                    payload.bodyBlobId = uploadId;
                    stagePromise = (function sendNext() {
                      if (offset >= bodyB64.length) return Promise.resolve();
                      var slice = bodyB64.slice(offset, offset + CHUNK);
                      var append = !first;
                      first = false;
                      offset += CHUNK;
                      return call('stageUploadChunk', { uploadId: uploadId, chunkBase64: slice, append: append }).then(sendNext);
                    })();
                  }
                  return stagePromise.then(function() {
                    return call('httpFetch', payload);
                  }).then(function(res) {
                    if (res && res.blobUrl && !payload.preferBlobUrl) {
                      var f = __foliaOrigFetch || window.fetch;
                      return f(res.blobUrl).then(function(r) {
                        if (!r.ok) throw new Error('blob fetch HTTP ' + r.status);
                        return r.arrayBuffer();
                      }).then(function(ab) {
                        var bytes = new Uint8Array(ab);
                        res.body = res.isBase64 ? __foliaBytesToBase64(bytes) : new TextDecoder('utf-8').decode(bytes);
                        return res;
                      });
                    }
                    return res;
                  });
                }

                window.foliaMobile = {
                  platform: 'openharmony-mobile',
                  httpFetch: mobileHttpFetch,
                  syncAvSession: function(meta) { return call('syncAvSession', meta); },
                  setBackgroundPlaying: function(playing) { return call('setBackgroundPlaying', { playing: !!playing }); },
                  pickLocalAudio: function(maxSelect) { return call('pickLocalAudio', { maxSelect: maxSelect || 50 }); },
                  pickLocalAudioFolder: function(maxSelect) { return call('pickLocalAudioFolder', { maxSelect: maxSelect || 1000 }); },
                  pickTextFiles: function(maxSelect, extensions) { return call('pickTextFiles', { maxSelect: maxSelect || 50, extensions: extensions || ['.js', '.json', '.txt'] }); },
                  setWebCookie: function(url, cookie) { return call('setWebCookie', { url: url, cookie: cookie }); },
                  listLocalAudio: function() { return call('listLocalAudio', {}); },
                  consumePendingExternalAudio: function() { return call('consumePendingExternalAudio', {}); },
                  ackExternalAudio: function(seq) { return call('ackExternalAudio', { seq: seq || '' }); },
                  readLocalAudioSlice: function(id, offset, length) { return call('readLocalAudioSlice', { id: id, offset: offset || 0, length: length || 262144 }); },
                  vaultGet: function(key) { return call('vaultGet', { key: key }); },
                  vaultSet: function(key, value) { return call('vaultSet', { key: key, value: value }); },
                  vaultRemove: function(key) { return call('vaultRemove', { key: key }); },
                  vaultGetAll: function() { return call('vaultGetAll', {}); },
                  vibrate: function(durationMs) { return call('vibrate', { durationMs: durationMs || 15 }); },
                  openExternal: function(url) { return call('openExternal', { url: url }); },
                  openCastPicker: function() { return call('openCastPicker', {}); },
                  setCastAnchor: function(rect) { return call('setCastAnchor', rect); },
                  getSafeArea: function() { return call('getSafeArea', {}); },
                  requestWebFocus: function() { return call('requestWebFocus', {}); },
                  getNativeCapabilities: function() { return call('getNativeCapabilities', {}); },
                  mnnStatus: function() { return call('mnnStatus', {}); },
                  hifiConfigure: function(cfg) { return call('hifiConfigure', cfg); },
                  registerHifiProxy: function(url, headers) { return call('registerHifiProxy', { url: url, headers: headers || {} }); },
                  hifiLoad: function(req) { return call('hifiLoad', req); },
                  hifiPlay: function() { return call('hifiPlay', {}); },
                  hifiPause: function() { return call('hifiPause', {}); },
                  hifiSeek: function(positionSec) { return call('hifiSeek', { positionSec: positionSec }); },
                  hifiStop: function() { return call('hifiStop', {}); },
                  hifiSetLoopFile: function(loop) { return call('hifiSetLoopFile', { loop: !!loop }); },
                  hifiSnapshot: function() { return call('hifiSnapshot', {}); },
                  hifiListDevices: function() { return call('hifiListDevices', {}); },
                  listMobileMods: function() { return call('listMobileMods', {}); },
                  setMobileModEnabled: function(modId, enabled) { return call('setMobileModEnabled', { modId: modId, enabled: !!enabled }); },
                  installMobileModZip: function() { return call('installMobileModZip', {}); },
                  installMobileModFromUrl: function(url) { return call('installMobileModFromUrl', { url: url }); },
                  uninstallMobileMod: function(modId) { return call('uninstallMobileMod', { modId: modId }); },
                  restoreMobileBuiltinMods: function() { return call('restoreMobileBuiltinMods', {}); },
                  getWindowGlassConfig: function() { return call('getWindowGlassConfig', {}); },
                  setWindowGlassConfig: function(cfg) { return call('setWindowGlassConfig', cfg || {}); },
                  exportMobileModsBundle: function() { return call('exportMobileModsBundle', {}); },
                  importMobileModsBundle: function(mods) { return call('importMobileModsBundle', { mods: mods || [] }); },
                  syncMobileModStates: function(enabledMap) { return call('syncMobileModStates', { enabledMap: enabledMap || {} }); },
                  usbDacInvoke: function(action, payload) { return call('usbDacInvoke', { action: action, payload: payload || {} }); },
                  pickLocalMedia: function(accept, maxSelect) { return call('pickLocalMedia', { accept: accept || 'any', maxSelect: maxSelect || 10 }); },
                  listLocalMedia: function() { return call('listLocalMedia', {}); },
                  deleteLocalMedia: function(id) { return call('deleteLocalMedia', { id: id }); },
                  wsConnect: function(req) { return call('wsConnect', req); },
                  wsSend: function(id, data) { return call('wsSend', { id: id, data: data }); },
                  wsClose: function(id, code, reason) { return call('wsClose', { id: id, code: code, reason: reason }); },
                  setContinuationState: function(state) { return call('setContinuationState', state); },
                  moveToBackground: function() { return call('moveToBackground', {}); },
                  on: function(name, fn) {
                    if (!listeners.has(name)) listeners.set(name, []);
                    listeners.get(name).push(fn);
                    return function() {
                      var arr = listeners.get(name) || [];
                      listeners.set(name, arr.filter(function(x) { return x !== fn; }));
                    };
                  }
                };

                // Hook navigator.mediaSession -> HarmonyOS native AVSession + background keep-alive
                (function() {
                  var ms = navigator.mediaSession;
                  if (!ms) return;
                  var handlers = new Map();
                  var lastMeta = { title: '', artist: '', album: '', coverUrl: '' };
                  var lastPlaying = false;
                  var lastPos = { durationMs: 0, positionMs: 0 };
                  var proto = Object.getPrototypeOf(ms);

                  var origSetAction = ms.setActionHandler ? ms.setActionHandler.bind(ms) : null;
                  if (origSetAction) {
                    ms.setActionHandler = function(action, handler) {
                      if (typeof handler === 'function') handlers.set(action, handler);
                      else handlers.delete(action);
                      try { return origSetAction(action, handler); } catch (e) {}
                    };
                  }

                  var lastSyncPosAt = 0;
                  var syncState = function() {
                    if (window.__foliaRichAvSessionActive) return;
                    try {
                      var p = window.foliaMobile.syncAvSession({
                        title: lastMeta.title,
                        artist: lastMeta.artist,
                        album: lastMeta.album,
                        coverUrl: lastMeta.coverUrl,
                        playing: lastPlaying,
                        durationMs: lastPos.durationMs,
                        positionMs: lastPos.positionMs
                      });
                      if (p && typeof p.catch === 'function') p.catch(function() {});
                    } catch (e) {}
                  };

                  var origSetPos = ms.setPositionState ? ms.setPositionState.bind(ms) : null;
                  if (origSetPos) {
                    ms.setPositionState = function(state) {
                      if (state && typeof state === 'object') {
                        lastPos = {
                          durationMs: Number.isFinite(state.duration) ? Math.round(state.duration * 1000) : lastPos.durationMs,
                          positionMs: Number.isFinite(state.position) ? Math.round(state.position * 1000) : lastPos.positionMs
                        };
                        var nowMs = Date.now();
                        if (!window.__foliaRichAvSessionActive && nowMs - lastSyncPosAt >= 1000) {
                          lastSyncPosAt = nowMs;
                          syncState();
                        }
                      }
                      try { return origSetPos(state); } catch (e) {}
                    };
                  }

                  var metaDesc = proto ? Object.getOwnPropertyDescriptor(proto, 'metadata') : null;
                  if (metaDesc && metaDesc.set) {
                    Object.defineProperty(ms, 'metadata', {
                      configurable: true,
                      get: function() { return metaDesc.get.call(ms); },
                      set: function(val) {
                        metaDesc.set.call(ms, val);
                        if (val) {
                          var art = (val.artwork && val.artwork.length > 0 && val.artwork[0].src) ? val.artwork[0].src : '';
                          lastMeta = {
                            title: val.title || '',
                            artist: val.artist || '',
                            album: val.album || '',
                            coverUrl: art
                          };
                          syncState();
                        }
                      }
                    });
                  }

                  var playDesc = proto ? Object.getOwnPropertyDescriptor(proto, 'playbackState') : null;
                  if (playDesc && playDesc.set) {
                    Object.defineProperty(ms, 'playbackState', {
                      configurable: true,
                      get: function() { return playDesc.get.call(ms); },
                      set: function(val) {
                        playDesc.set.call(ms, val);
                        var isPlay = val === 'playing';
                        if (isPlay !== lastPlaying) {
                          lastPlaying = isPlay;
                          syncState();
                          try {
                            var bp = window.foliaMobile.setBackgroundPlaying(isPlay);
                            if (bp && typeof bp.catch === 'function') bp.catch(function() {});
                          } catch (e) {}
                        }
                      }
                    });
                  }

                  // Fallback background keep-alive directly from HTMLMediaElement play/pause events
                  document.addEventListener('play', function(ev) {
                    if (ev.target && ev.target.tagName === 'AUDIO') {
                      if (ev.target.dataset && ev.target.dataset.ohosSpectrumTap === '1') return;
                      lastPlaying = true;
                      try { var bpPlay = window.foliaMobile.setBackgroundPlaying(true); if (bpPlay && bpPlay.catch) bpPlay.catch(function(){}); } catch (e) {}
                    }
                  }, true);
                  document.addEventListener('pause', function(ev) {
                    if (ev.target && ev.target.tagName === 'AUDIO') {
                      if (ev.target.dataset && ev.target.dataset.ohosSpectrumTap === '1') return;
                      var anyPlaying = Array.from(document.querySelectorAll('audio')).some(function(a) {
                        return !(a.dataset && a.dataset.ohosSpectrumTap === '1') && !a.paused && !a.ended;
                      });
                      if (!anyPlaying) {
                        lastPlaying = false;
                        try { var bpPause = window.foliaMobile.setBackgroundPlaying(false); if (bpPause && bpPause.catch) bpPause.catch(function(){}); } catch (e) {}
                      }
                    }
                  }, true);

                  var runAction = function(name, details) {
                    var fn = handlers.get(name);
                    if (typeof fn === 'function') {
                      try { fn(details || { action: name }); return; } catch (e) {}
                    }
                    if (window.__foliaNativeHidBridge && typeof window.__foliaNativeHidBridge.dispatch === 'function') {
                      var map = { play: 'play', pause: 'pause', nexttrack: 'next', previoustrack: 'previous' };
                      if (map[name]) {
                        try { window.__foliaNativeHidBridge.dispatch(map[name], { source: 'avsession' }); } catch (e) {}
                      }
                    }
                  };
                  window.foliaMobile.on('usb:acChanged', function(ev) {
                    if (!ev || !ev.acClaimed) return;
                    if (!window.__foliaNativeHidBridge || typeof window.__foliaNativeHidBridge.getVolume !== 'function') return;
                    try {
                      var v = window.__foliaNativeHidBridge.getVolume();
                      if (v && typeof v.volume === 'number' && isFinite(v.volume)) {
                        window.foliaMobile.usbDacInvoke('usbDacSetHardwareVolume', {
                          percent: Math.max(0, Math.min(100, Math.round(v.volume * 100))),
                          muted: !!v.muted
                        }).catch(function() {});
                      }
                    } catch (e) {}
                  });
                  window.foliaMobile.on('usb:sysVol', function(ev) {
                    if (!ev || typeof ev.percent !== 'number' || !isFinite(ev.percent)) return;
                    if (!window.__foliaNativeHidBridge || typeof window.__foliaNativeHidBridge.dispatch !== 'function') return;
                    try {
                      var pct = Math.max(0, Math.min(100, Math.round(ev.percent)));
                      window.__foliaNativeHidBridge.dispatch('sys-volume', {
                        percent: pct,
                        volume: pct / 100,
                        muted: !!ev.muted
                      });
                    } catch (e) {}
                  });
                  window.foliaMobile.on('usb:hid', function(ev) {
                    if (!ev || !ev.action) return;
                    if (!window.__foliaNativeHidBridge || typeof window.__foliaNativeHidBridge.dispatch !== 'function') return;
                    try {
                      var res = window.__foliaNativeHidBridge.dispatch(ev.action, ev);
                      if (res && res.ok && typeof res.volume === 'number' && (ev.action === 'volume-up' || ev.action === 'volume-down' || ev.action === 'toggle-mute')) {
                        var volPct = Math.round(res.volume * 100);
                        var isMuted = !!res.muted;
                        window.foliaMobile.usbDacInvoke('usbDacSetHardwareVolume', {
                          percent: volPct,
                          muted: isMuted
                        }).then(function(hwRes) {
                          if (!hwRes || !hwRes.ok) {
                            if (window.foliaMobile && typeof window.foliaMobile.hifiConfigure === 'function') {
                              window.foliaMobile.hifiConfigure({ volume: volPct, muted: isMuted, forceLiveVolume: true }).catch(function() {});
                            }
                          }
                        }).catch(function() {
                          if (window.foliaMobile && typeof window.foliaMobile.hifiConfigure === 'function') {
                            window.foliaMobile.hifiConfigure({ volume: volPct, muted: isMuted, forceLiveVolume: true }).catch(function() {});
                          }
                        });
                      }
                    } catch (e) {}
                  });
                  window.foliaMobile.on('avsession:play', function() { runAction('play'); });
                  window.foliaMobile.on('avsession:pause', function() { runAction('pause'); });
                  window.foliaMobile.on('avsession:next', function() { runAction('nexttrack'); });
                  window.foliaMobile.on('avsession:previous', function() { runAction('previoustrack'); });
                  window.foliaMobile.on('avsession:seek', function(d) {
                    if (d && typeof d.positionMs === 'number') {
                      runAction('seekto', { action: 'seekto', seekTime: d.positionMs / 1000 });
                    }
                  });
                })();

                // Silence ServiceWorker registration errors on virtual https://folia.local origin
                (function() {
                  if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
                    navigator.serviceWorker.register = function() {
                      return Promise.resolve({
                        scope: 'https://folia.local/',
                        active: null,
                        installing: null,
                        waiting: null,
                        update: function() { return Promise.resolve(); },
                        unregister: function() { return Promise.resolve(true); },
                        addEventListener: function() {},
                        removeEventListener: function() {}
                      });
                    };
                  }
                })();

                // Transparent fetch CORS fallback + built-in /api/lyric-proxy relay via HarmonyOS native NetProxyService
                (function() {
                  if (typeof window.fetch !== 'function') return;
                  var origFetch = window.fetch.bind(window);
                  function decodeBase64ToBytes(b64) {
                    var clean = String(b64 || '').replace(/\\s+/g, '');
                    var bin = atob(clean);
                    var len = bin.length;
                    var out = new Uint8Array(len);
                    for (var i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
                    return out;
                  }
                  function bytesToBase64(bytes) {
                    var parts = [];
                    var chunk = 0x8000;
                    for (var i = 0; i < bytes.length; i += chunk) {
                      var sub = bytes.subarray(i, Math.min(i + chunk, bytes.length));
                      parts.push(String.fromCharCode.apply(null, sub));
                    }
                    return btoa(parts.join(''));
                  }
                  function collectHeadersObj(input, init) {
                    var headersObj = {};
                    try {
                      if (input && typeof input === 'object' && input.headers) {
                        new Headers(input.headers).forEach(function(v, k) { headersObj[k] = v; });
                      }
                    } catch (e) {}
                    try {
                      if (init && init.headers) {
                        new Headers(init.headers).forEach(function(v, k) { headersObj[k] = v; });
                      }
                    } catch (e) {}
                    return headersObj;
                  }
                  function serializeFetchBody(init) {
                    if (!init || init.body === undefined || init.body === null) return { body: '', bodyBase64: '' };
                    if (typeof init.body === 'string') return { body: init.body, bodyBase64: '' };
                    if (typeof URLSearchParams !== 'undefined' && init.body instanceof URLSearchParams) return { body: init.body.toString(), bodyBase64: '' };
                    if (typeof ArrayBuffer !== 'undefined' && init.body instanceof ArrayBuffer) {
                      return { body: '', bodyBase64: bytesToBase64(new Uint8Array(init.body)) };
                    }
                    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(init.body)) {
                      return { body: '', bodyBase64: bytesToBase64(new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength)) };
                    }
                    return { body: '', bodyBase64: '' };
                  }
                  function cleanResponseHeaders(raw) {
                    var out = {};
                    if (raw && typeof raw === 'object') {
                      Object.keys(raw).forEach(function(k) {
                        var lk = k.toLowerCase();
                        if (lk === 'content-encoding' || lk === 'transfer-encoding' || lk === 'content-length') return;
                        out[k] = raw[k];
                      });
                    }
                    return out;
                  }
                  function relayProxyRequest(fullUrl, input, init) {
                    try {
                      var parsed = new URL(fullUrl, 'https://folia.local');
                      var target = parsed.searchParams.get('url');
                      if (!target) return Promise.resolve(new Response('Missing url', { status: 400 }));
                      var targetObj = new URL(target);
                      if (targetObj.protocol !== 'http:' && targetObj.protocol !== 'https:') {
                        return Promise.resolve(new Response('Unsupported protocol', { status: 400 }));
                      }
                      var headersObj = collectHeadersObj(input, init);
                      var host = targetObj.hostname.toLowerCase();
                      if (!headersObj['referer'] && !headersObj['Referer']) {
                        if (host.indexOf('qq.com') >= 0) headersObj['Referer'] = 'https://y.qq.com/';
                        else if (host.indexOf('kugou.com') >= 0) headersObj['Referer'] = 'https://www.kugou.com/';
                      }
                      if (!headersObj['user-agent'] && !headersObj['User-Agent']) {
                        headersObj['User-Agent'] = 'Mozilla/5.0 (Linux; HarmonyOS) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
                      }
                      var method = (init && init.method)
                        ? String(init.method).toUpperCase()
                        : ((input && typeof input === 'object' && input.method) ? String(input.method).toUpperCase() : 'GET');
                      var signal = (init && init.signal) || (input && typeof input === 'object' ? input.signal : null);
                      if (signal && signal.aborted) {
                        var abortErr = new Error('The operation was aborted.');
                        abortErr.name = 'AbortError';
                        return Promise.reject(abortErr);
                      }
                      var serialized = serializeFetchBody(init);
                      var reqObj = {
                        url: target,
                        method: method,
                        headers: headersObj,
                        body: serialized.body,
                        responseType: 'text'
                      };
                      if (serialized.bodyBase64) reqObj.bodyBase64 = serialized.bodyBase64;
                      return window.foliaMobile.httpFetch(reqObj).then(function(res) {
                        if (!res || res.status < 200 || res.status > 599) return new Response('Relay network error', { status: 502 });
                        var status = res.status;
                        var body = (status === 204 || status === 205 || status === 304)
                          ? null
                          : (res.isBase64 ? decodeBase64ToBytes(res.body || '') : (res.body || ''));
                        return new Response(body, {
                          status: status,
                          headers: cleanResponseHeaders(res.headers)
                        });
                      });
                    } catch (e) {
                      return Promise.resolve(new Response(String(e), { status: 500 }));
                    }
                  }
                  window.fetch = function(input, init) {
                    var url = (typeof input === 'string') ? input : (input && input.url ? input.url : '');
                    if (url.indexOf('/api/lyric-proxy') === 0 || url.indexOf('https://folia.local/api/lyric-proxy') === 0) {
                      return relayProxyRequest(url, input, init);
                    }
                    var isExternal = url.indexOf('http://') === 0 || url.indexOf('https://') === 0;
                    var isLocalOrigin = url.indexOf('https://folia.local') === 0;
                    if (!isExternal || isLocalOrigin) {
                      return origFetch(input, init);
                    }
                    return origFetch(input, init).catch(function(err) {
                      var signal = (init && init.signal) || (input && typeof input === 'object' ? input.signal : null);
                      if (signal && signal.aborted) throw err;
                      var method = (init && init.method)
                        ? String(init.method).toUpperCase()
                        : ((input && typeof input === 'object' && input.method) ? String(input.method).toUpperCase() : 'GET');
                      var headersObj = collectHeadersObj(input, init);
                      var serialized = serializeFetchBody(init);
                      var isBinaryStream = url.indexOf('/rest/stream') >= 0
                        || (headersObj && (String(headersObj['Range'] || headersObj['range'] || '').length > 0 || String(headersObj['Accept'] || headersObj['accept'] || '').indexOf('audio/') >= 0));
                      var reqObj = {
                        url: url,
                        method: method,
                        headers: headersObj,
                        body: serialized.body,
                        responseType: isBinaryStream ? 'base64' : 'text',
                        streamToBlob: isBinaryStream,
                        preferBlobUrl: isBinaryStream,
                        allowSelfSigned: isBinaryStream
                      };
                      if (serialized.bodyBase64) reqObj.bodyBase64 = serialized.bodyBase64;
                      return window.foliaMobile.httpFetch(reqObj).then(function(res) {
                        if (!res || res.status < 200 || res.status > 599) throw err;
                        var status = res.status;
                        if (res.blobUrl && status !== 204 && status !== 205 && status !== 304) {
                          return origFetch(res.blobUrl).then(function(br) {
                            return new Response(br.body, {
                              status: status,
                              headers: cleanResponseHeaders(res.headers)
                            });
                          });
                        }
                        var body = (status === 204 || status === 205 || status === 304)
                          ? null
                          : (res.isBase64 ? decodeBase64ToBytes(res.body || '') : (res.body || ''));
                        return new Response(body, {
                          status: status,
                          headers: cleanResponseHeaders(res.headers)
                        });
                      });
                    });
                  };
                })();

                // Route external links to HarmonyOS system browser
                (function() {
                  var origOpen = window.open ? window.open.bind(window) : null;
                  window.open = function(url, target, features) {
                    if (typeof url === 'string' && (url.indexOf('http://') === 0 || url.indexOf('https://') === 0)) {
                      try { window.foliaMobile.openExternal(url); } catch (e) {}
                      return null;
                    }
                    return origOpen ? origOpen(url, target, features) : null;
                  };
                })();

                // Edge-to-edge layout + safe area + ArkUI glass mode (default off, zero top black bar)
                document.addEventListener('DOMContentLoaded', function() {
                  function applySafeArea(area) {
                    if (!area || typeof area !== 'object') return;
                    document.documentElement.style.setProperty('--safe-area-top', (area.top || 0) + 'px');
                    document.documentElement.style.setProperty('--safe-area-bottom', (area.bottom || 0) + 'px');
                    document.documentElement.style.setProperty('--safe-area-left', (area.left || 0) + 'px');
                    document.documentElement.style.setProperty('--safe-area-right', (area.right || 0) + 'px');
                    try { console.info('[FoliaMobile] safeArea=' + JSON.stringify(area)); } catch (e) {}
                  }
                  function applyGlassDataset(cfg) {
                    if (!cfg || typeof cfg !== 'object') return;
                    var mode = (cfg.mode === 'off' || cfg.mode === 'ambient' || cfg.mode === 'desktop') ? cfg.mode : 'off';
                    document.documentElement.dataset.ohosGlass = mode;
                    try { localStorage.setItem('folia_mobile_glass_mode_v2', mode); } catch (e) {}
                    try {
                      var desiredBlur = (mode === 'ambient') ? 'true' : 'false';
                      var prevBlur = localStorage.getItem('enable_player_page_native_blur');
                      if (prevBlur !== desiredBlur) {
                        localStorage.setItem('enable_player_page_native_blur', desiredBlur);
                        window.dispatchEvent(new Event('ohos-blur-changed'));
                      }
                    } catch (e) {}
                  }
                  try {
                    var initMode = localStorage.getItem('folia_mobile_glass_mode_v2') || 'off';
                    if (initMode !== 'off' && initMode !== 'ambient' && initMode !== 'desktop') initMode = 'off';
                    document.documentElement.dataset.ohosGlass = initMode;
                    if (localStorage.getItem('enable_player_page_native_blur') !== (initMode === 'ambient' ? 'true' : 'false')) {
                      localStorage.setItem('enable_player_page_native_blur', initMode === 'ambient' ? 'true' : 'false');
                      window.dispatchEvent(new Event('ohos-blur-changed'));
                    }
                    if (window.foliaMobile && typeof window.foliaMobile.getWindowGlassConfig === 'function') {
                      window.foliaMobile.getWindowGlassConfig().then(applyGlassDataset).catch(function() {});
                    }
                  } catch (e) {}
                  window.__foliaApplyGlassConfig = function(cfg) {
                    applyGlassDataset(cfg);
                    if (window.foliaMobile && typeof window.foliaMobile.setWindowGlassConfig === 'function') {
                      return window.foliaMobile.setWindowGlassConfig(cfg).catch(function() { return cfg; });
                    }
                    return Promise.resolve(cfg);
                  };
                  // Mirror active app shell background color into ArkUI window so cutout/edges always match theme
                  var lastSyncedBg = '';
                  var syncRootBg = function() {
                    try {
                      var modPage = document.querySelector('[data-folium-home-page]');
                      var shell = modPage || document.querySelector('#root > .fixed.inset-0');
                      if (!shell) return;
                      var bg = (modPage ? getComputedStyle(modPage).backgroundColor : '') || getComputedStyle(shell).getPropertyValue('--bg-color').trim() || getComputedStyle(shell).backgroundColor;
                      if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' && bg !== lastSyncedBg) {
                        var toHex = function(n) { var h = Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16); return h.length === 1 ? '0' + h : h; };
                        var hexBg = bg;
                        var mRgb = /^rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*[, ]\\s*(\\d+(?:\\.\\d+)?)\\s*[, ]\\s*(\\d+(?:\\.\\d+)?)(?:\\s*[,/]\\s*([0-9.]+%?))?\\s*\\)$/i.exec(bg);
                        var mSrgb = /^color\\(\\s*srgb\\s+([0-9.]+)\\s+([0-9.]+)\\s+([0-9.]+)(?:\\s*\\/\\s*([0-9.]+%?))?\\s*\\)$/i.exec(bg);
                        if (mRgb) {
                          if (mRgb[4] !== undefined) {
                            var aRgb = mRgb[4].endsWith('%') ? (parseFloat(mRgb[4]) / 100) : parseFloat(mRgb[4]);
                            if (!isNaN(aRgb) && aRgb < 0.85) return;
                          }
                          hexBg = '#' + toHex(mRgb[1]) + toHex(mRgb[2]) + toHex(mRgb[3]);
                        } else if (mSrgb) {
                          if (mSrgb[4] !== undefined) {
                            var aSrgb = mSrgb[4].endsWith('%') ? (parseFloat(mSrgb[4]) / 100) : parseFloat(mSrgb[4]);
                            if (!isNaN(aSrgb) && aSrgb < 0.85) return;
                          }
                          hexBg = '#' + toHex(parseFloat(mSrgb[1]) * 255) + toHex(parseFloat(mSrgb[2]) * 255) + toHex(parseFloat(mSrgb[3]) * 255);
                        }
                        if (/^#[0-9a-fA-F]{3,8}$/.test(hexBg)) {
                          lastSyncedBg = bg;
                          document.documentElement.style.setProperty('--folia-root-bg', bg);
                          if (window.foliaMobile && typeof window.foliaMobile.setWindowGlassConfig === 'function') {
                            window.foliaMobile.setWindowGlassConfig({ themeBg: hexBg }).catch(function() {});
                          }
                        }
                      }
                    } catch (e) {}
                  };
                  setTimeout(syncRootBg, 600);
                  setInterval(syncRootBg, 2500);
                  try {
                    var area = JSON.parse(window.__foliaMobileProxy.getSafeAreaJson() || '{}');
                    applySafeArea(area);
                  } catch (e) {}
                  try {
                    if (window.foliaMobile && typeof window.foliaMobile.on === 'function') {
                      window.foliaMobile.on('safeArea', applySafeArea);
                    }
                  } catch (e) {}
                  var style = document.createElement('style');
                  style.textContent = [
                    ':root { --safe-area-top: 0px; --safe-area-bottom: 0px; --safe-area-left: 0px; --safe-area-right: 0px; --keyboard-height: 0px; --folia-root-bg: #09090B; }',
                    'html, body { background: var(--folia-root-bg, transparent); overscroll-behavior: none; -webkit-tap-highlight-color: transparent; overflow: hidden; height: 100%; margin: 0; }',
                    '#root { position: fixed; inset: 0 !important; width: 100% !important; height: 100% !important; min-height: 100% !important; }',
                    '#root > .fixed.inset-0 { inset: 0 !important; width: 100% !important; height: 100% !important; }',
                    'html[data-ohos-glass="desktop"], html[data-ohos-glass="desktop"] body, html[data-ohos-glass="desktop"] #root { background: transparent !important; }',
                    'html[data-ohos-glass="desktop"] #root > .fixed.inset-0 { background-color: color-mix(in srgb, var(--bg-color, #10121c) 56%, transparent) !important; }',
                    'html[data-ohos-glass="desktop"] [data-folium-home-page] { background-color: color-mix(in srgb, var(--bg-color, #10121c) 54%, transparent) !important; }',
                    '.scratchpad-edge.is-strip { display: none !important; }'
                  ].join('\\n');
                  document.head.appendChild(style);
                  var lastWebFocusReqAt = 0;
                  var nonTextInputTypes = { checkbox: 1, radio: 1, range: 1, button: 1, submit: 1, reset: 1, file: 1, color: 1, image: 1, hidden: 1 };
                  var getDeepActive = function() {
                    var active = document.activeElement;
                    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
                      active = active.shadowRoot.activeElement;
                    }
                    return active;
                  };
                  document.addEventListener('focusin', function(ev) {
                    try {
                      var el = (ev.composedPath && ev.composedPath()[0]) || ev.target;
                      if (!el || !el.tagName) return;
                      var tag = String(el.tagName).toUpperCase();
                      var isEditable = tag === 'TEXTAREA' || el.isContentEditable === true || (tag === 'INPUT' && !nonTextInputTypes[String(el.type || 'text').toLowerCase()]);
                      if (!isEditable) return;
                      var now = Date.now();
                      if (now - lastWebFocusReqAt >= 150) {
                        lastWebFocusReqAt = now;
                        if (window.foliaMobile && typeof window.foliaMobile.requestWebFocus === 'function') {
                          window.foliaMobile.requestWebFocus().catch(function() {});
                        }
                      }
                      setTimeout(function() {
                        try {
                          if (getDeepActive() === el && typeof el.scrollIntoView === 'function') {
                            el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                          }
                        } catch (e) {}
                      }, 280);
                    } catch (e) {}
                  }, { passive: true, capture: true });
                });
              })();
            `,
            scriptRules: ['*']
          }
        ])
        .onInterceptRequest((event) => {
          if (!event || !event.request) return null;
          return this.handleIntercept(event.request.getRequestUrl(), event.request.getRequestHeader());
        })
        .onConsole((event) => {
          if (event && event.message) {
            const lv = event.message.getMessageLevel();
            const msg = event.message.getMessage();
            const src = event.message.getSourceId();
            const ln = event.message.getLineNumber();
            console.info(`[FoliaJS:${lv}] ${msg} (${src}:${ln})`);
            if (lv >= 3 || msg.indexOf('[FoliaHifi') >= 0 || msg.indexOf('[FoliaMobile]') >= 0 || msg.indexOf('[FoliaWebErr]') >= 0) {
              this.appendDebugLog(`[FoliaJS:${lv}] ${msg} (${src}:${ln})`);
            }
          }
          return false;
        })
        .onErrorReceive((event) => {
          if (event && event.request && event.error) {
            const line = `[FoliaWebErr] ${event.request.getRequestUrl()} -> ${event.error.getErrorCode()} ${event.error.getErrorInfo()}`;
            console.error(line);
            this.appendDebugLog(line);
          }
        })
        .onSslErrorEvent((event) => {
          if (event && event.handler) {
            if (this.isTrustedLocalOrPrivateHost(event.url ?? '')) {
              event.handler.handleConfirm();
            } else {
              console.warn(`[FoliaSSL] rejected untrusted cert on external host: ${event.url ?? ''}`);
              event.handler.handleCancel();
            }
          }
        })
        .onPageBegin(() => {
          this.webReady = false;
        })
        .onPageEnd(() => {
          this.webReady = true;
          this.focusWebComponent();
          this.onSafeAreaChanged();
          this.onKeyboardHeightChanged();
          this.onSystemColorModeChanged();
          if (this.bridge) {
            const caps = this.bridge.hifi.getCapabilities();
            const line = `[FoliaNativeCheck] ${JSON.stringify(caps)}`;
            console.info(line);
            this.appendDebugLog(line);
            this.onPendingContinuationChanged();
            void this.flushPendingExternalAudio().then(() => {
              if (this.bridge && this.webReady) {
                const pending = this.bridge.peekPendingExternalAudio();
                if (pending) {
                  this.bridge.emitEvent('externalAudio:open', JSON.stringify(pending));
                }
              }
            });
          }
          console.info('[FoliaWeb] onPageEnd');
          this.appendDebugLog('[FoliaWeb] onPageEnd');
          void this.triggerPendingLanSync();
        })
        .onKeyEvent((event: KeyEvent): boolean => {
          if (!event || event.type !== KeyType.Down || !this.bridge || !this.webReady) {
            return false;
          }
          const code = event.keyCode;
          // OpenHarmony KeyCode: MEDIA_PLAY_PAUSE=10, MEDIA_STOP=11, MEDIA_NEXT=12, MEDIA_PREVIOUS=13,
          // VOLUME_UP=16, VOLUME_DOWN=17, VOLUME_MUTE=22, MEDIA_PLAY=2085, MEDIA_PAUSE=2086
          if (code === 10) {
            this.bridge.usbDac.emitExternalKey('toggle-play', 'arkui-key', code);
            return true;
          }
          if (code === 2085) {
            this.bridge.usbDac.emitExternalKey('play', 'arkui-key', code);
            return true;
          }
          if (code === 2086 || code === 11) {
            this.bridge.usbDac.emitExternalKey('pause', 'arkui-key', code);
            return true;
          }
          if (code === 12) {
            this.bridge.usbDac.emitExternalKey('next', 'arkui-key', code);
            return true;
          }
          if (code === 13) {
            this.bridge.usbDac.emitExternalKey('previous', 'arkui-key', code);
            return true;
          }
          if (code === 22) {
            if (this.bridge.usbDac.isSysVolActive()) {
              return false;
            }
            if (this.bridge.usbDac.isDirectAudioActive()) {
              this.bridge.usbDac.emitExternalKey('toggle-mute', 'arkui-key', code);
              return true;
            }
            return false;
          }
          if (code === 16) {
            if (this.bridge.usbDac.isSysVolActive()) {
              return false;
            }
            if (this.bridge.usbDac.isDirectAudioActive()) {
              this.bridge.usbDac.emitExternalKey('volume-up', 'arkui-key', code);
              return true;
            }
            return false;
          }
          if (code === 17) {
            if (this.bridge.usbDac.isSysVolActive()) {
              return false;
            }
            if (this.bridge.usbDac.isDirectAudioActive()) {
              this.bridge.usbDac.emitExternalKey('volume-down', 'arkui-key', code);
              return true;
            }
            return false;
          }
          return false;
        })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.mobileGlassMode === 'desktop' ? Color.Transparent : this.mobileThemeBg)
    .backgroundBlurStyle(
      this.mobileGlassMode === 'desktop' ? BlurStyle.BACKGROUND_THIN : BlurStyle.NONE,
      {
        colorMode: ThemeColorMode.SYSTEM,
        adaptiveColor: AdaptiveColor.DEFAULT,
        policy: BlurStyleActivePolicy.ALWAYS_ACTIVE,
      }
    )
  }
}
