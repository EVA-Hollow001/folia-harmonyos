import { common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { FoliaMobileBridge } from './FoliaMobileBridge';

export const APP_ORIGIN = 'https://folia.local';
export const LOCAL_AUDIO_PREFIX = 'https://folia.local/local-audio/';
export const MOBILE_MEDIA_PREFIX = 'https://folia.local/mobile-media/';
export const MOBILE_MODS_PREFIX = 'https://folia.local/mobile-mods/';
export const MOBILE_BLOB_PREFIX = 'https://folia.local/mobile-blob/';

const NON_RANGE_CLAMP_THRESHOLD_BYTES = 4 * 1024 * 1024;
const NON_RANGE_CLAMP_CHUNK_BYTES = 2 * 1024 * 1024;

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
  return (mime.startsWith('image/') && !mime.includes('svg'))
    || mime.startsWith('audio/')
    || mime.startsWith('video/')
    || mime.startsWith('font/')
    || mime === 'application/wasm'
    || mime === 'application/octet-stream';
}

interface ParsedByteRange {
  start: number;
  end: number;
  hasRange: boolean;
  invalidRange: boolean;
  partialStatus: boolean;
}

function parseByteRangeHeaders(headers: Array<Header>, totalSize: number): ParsedByteRange {
  let start = 0;
  let end = totalSize > 0 ? totalSize - 1 : 0;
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
      if (totalSize <= 0) {
        invalidRange = true;
        break;
      }
      if (startStr.length === 0 && endStr.length > 0) {
        const suffix = parseInt(endStr, 10);
        if (isNaN(suffix) || suffix <= 0) {
          invalidRange = true;
          break;
        }
        start = Math.max(0, totalSize - suffix);
        end = totalSize - 1;
      } else {
        const parsedStart = parseInt(startStr, 10);
        if (isNaN(parsedStart) || parsedStart < 0 || parsedStart >= totalSize) {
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
          end = Math.min(parsedEnd, totalSize - 1);
        } else {
          end = Math.min(start + NON_RANGE_CLAMP_CHUNK_BYTES - 1, totalSize - 1);
        }
      }
      break;
    }
  }
  let partialStatus = hasRange;
  // 防止无 Range 请求的大音频/视频文件一次性分配整块连续 ArrayBuffer 引发 OOM
  if (!hasRange && totalSize > NON_RANGE_CLAMP_THRESHOLD_BYTES) {
    start = 0;
    end = Math.min(totalSize - 1, NON_RANGE_CLAMP_CHUNK_BYTES - 1);
    partialStatus = true;
  }
  return { start, end, hasRange, invalidRange, partialStatus };
}

export class WebResourceRouter {
  buildErrorResponse(code: number, reason: string, extraHeaders?: Array<Header>): WebResourceResponse {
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

  private buildRangeResponse(
    totalSize: number,
    mimeType: string,
    parsed: ParsedByteRange,
    buf: ArrayBuffer | null,
  ): WebResourceResponse {
    if (!buf) return this.buildErrorResponse(404, 'Not Found');
    if (buf.byteLength === 0 && parsed.hasRange) {
      return this.buildErrorResponse(416, 'Range Not Satisfiable', [
        { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
        { headerKey: 'Content-Range', headerValue: `bytes */${totalSize}` },
      ]);
    }
    const resp = new WebResourceResponse();
    resp.setResponseData(buf);
    resp.setResponseMimeType(mimeType);
    resp.setResponseCode(parsed.partialStatus ? 206 : 200);
    resp.setReasonMessage(parsed.partialStatus ? 'Partial Content' : 'OK');
    const respHeaders: Array<Header> = [
      { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
      { headerKey: 'Content-Length', headerValue: String(buf.byteLength) },
      { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
    ];
    if (parsed.partialStatus && buf.byteLength > 0) {
      const actualEnd = parsed.start + buf.byteLength - 1;
      respHeaders.push({ headerKey: 'Content-Range', headerValue: `bytes ${parsed.start}-${actualEnd}/${totalSize}` });
    }
    resp.setResponseHeader(respHeaders);
    return resp;
  }

  private handleLocalAudioRequest(
    url: string,
    headers: Array<Header>,
    bridge: FoliaMobileBridge | null,
  ): WebResourceResponse | null {
    if (!bridge) return this.buildErrorResponse(503, 'Service Unavailable');
    const rawId = url.substring(LOCAL_AUDIO_PREFIX.length).split('?')[0].split('#')[0];
    const entry = bridge.localAudio.getEntry(rawId);
    if (!entry) return this.buildErrorResponse(404, 'Not Found');
    if (entry.size <= 0) {
      bridge.localAudio.readRange(rawId, 0, 0);
    }
    const parsed = parseByteRangeHeaders(headers, entry.size);
    if (parsed.invalidRange) {
      return this.buildErrorResponse(416, 'Range Not Satisfiable', [
        { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
        { headerKey: 'Content-Range', headerValue: `bytes */${entry.size}` },
      ]);
    }
    const buf = bridge.localAudio.readRange(rawId, parsed.start, parsed.end);
    return this.buildRangeResponse(entry.size, entry.mimeType, parsed, buf);
  }

  private handleMobileMediaRequest(
    url: string,
    headers: Array<Header>,
    bridge: FoliaMobileBridge | null,
  ): WebResourceResponse | null {
    if (!bridge) return null;
    const rawId = url.substring(MOBILE_MEDIA_PREFIX.length).split('?')[0].split('#')[0];
    const entry = bridge.media.getEntry(rawId);
    if (!entry) return this.buildErrorResponse(404, 'Not Found');
    const parsed = parseByteRangeHeaders(headers, entry.size);
    if (parsed.invalidRange) {
      return this.buildErrorResponse(416, 'Range Not Satisfiable', [
        { headerKey: 'Accept-Ranges', headerValue: 'bytes' },
        { headerKey: 'Content-Range', headerValue: `bytes */${entry.size}` },
      ]);
    }
    const buf = bridge.media.readRange(rawId, parsed.start, parsed.end);
    return this.buildRangeResponse(entry.size, entry.mimeType, parsed, buf);
  }

  handleIntercept(
    url: string,
    headers: Array<Header>,
    bridge: FoliaMobileBridge | null,
    abilityContext: common.UIAbilityContext | null,
  ): WebResourceResponse | null {
    if (url.startsWith(LOCAL_AUDIO_PREFIX)) {
      return this.handleLocalAudioRequest(url, headers, bridge);
    }
    if (url.startsWith(MOBILE_MEDIA_PREFIX)) {
      return this.handleMobileMediaRequest(url, headers, bridge);
    }
    if (url.startsWith(MOBILE_BLOB_PREFIX) && bridge) {
      const token = url.substring(MOBILE_BLOB_PREFIX.length).split('?')[0].split('#')[0];
      const buf = bridge.readHttpBlob(token);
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
    if (url.startsWith(MOBILE_MODS_PREFIX) && bridge) {
      const rest = url.substring(MOBILE_MODS_PREFIX.length).split('?')[0].split('#')[0];
      const slash = rest.indexOf('/');
      if (slash > 0) {
        const modId = rest.substring(0, slash);
        let relPath = rest.substring(slash + 1);
        try { relPath = decodeURIComponent(relPath); } catch { /* keep raw */ }
        if (relPath.indexOf('..') >= 0 || relPath.indexOf('\\') >= 0) {
          return this.buildErrorResponse(403, 'Forbidden');
        }
        const buf = bridge.mods.readModFile(modId, relPath);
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

    if (!abilityContext) {
      return null;
    }
    try {
      const rawFilePath = `web/${relPath}`;
      const content: Uint8Array = abilityContext.resourceManager.getRawFileContentSync(rawFilePath);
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
          const fallback = abilityContext.resourceManager.getRawFileContentSync('web/index.html');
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
}
