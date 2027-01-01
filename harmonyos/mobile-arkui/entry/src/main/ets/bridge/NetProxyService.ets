import { http } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { fileIo as fs } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';

export interface HttpProxyRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  bodyBase64?: string;
  bodyFilePath?: string;
  responseType?: string;
  timeoutMs?: number;
  followRedirects?: boolean;
  allowSelfSigned?: boolean;
  streamToBlob?: boolean;
  preferBlobUrl?: boolean;
}

export interface HttpProxyResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  setCookies: string[];
  body: string;
  isBase64: boolean;
  byteLength?: number;
  error?: string;
}

function isCustomWebDavMethod(upper: string): boolean {
  return upper === 'MKCOL'
    || upper === 'PROPFIND'
    || upper === 'PROPPATCH'
    || upper === 'MOVE'
    || upper === 'COPY'
    || upper === 'LOCK'
    || upper === 'UNLOCK'
    || upper === 'PATCH';
}

function toHttpMethod(method: string): http.RequestMethod {
  const upper = method.toUpperCase();
  if (upper === 'POST') return http.RequestMethod.POST;
  if (upper === 'PUT') return http.RequestMethod.PUT;
  if (upper === 'DELETE') return http.RequestMethod.DELETE;
  if (upper === 'HEAD') return http.RequestMethod.HEAD;
  if (upper === 'OPTIONS') return http.RequestMethod.OPTIONS;
  return http.RequestMethod.GET;
}

function normalizeHeaders(raw: Object | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  const keys = Object.keys(raw);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = (raw as Record<string, Object>)[k];
    if (v !== undefined && v !== null) {
      out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

function splitCombinedSetCookie(raw: string): string[] {
  // 拆分 HTTP 响应头里以逗号合并的多条 Set-Cookie，避免把 Expires=Mon, 01 Jan... 切开
  const parts: string[] = [];
  let start = 0;
  let inExpires = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === ';') {
      inExpires = false;
      continue;
    }
    if (ch === 'e' || ch === 'E') {
      const seg = raw.slice(i, i + 8).toLowerCase();
      if (seg === 'expires=') inExpires = true;
    }
    if (ch === ',' && !inExpires) {
      // 只有逗号后紧跟 token= 才视作下一条 cookie 起始
      const rest = raw.slice(i + 1).trimStart();
      if (/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+=/.test(rest)) {
        const one = raw.slice(start, i).trim();
        if (one.length > 0) parts.push(one);
        start = i + 1;
      }
    }
  }
  const tail = raw.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function normalizeCookieLine(rawLine: string): string {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) return '';
  // HarmonyOS NetworkKit 的 res.cookies 可能是 Netscape 7 列制表符格式：
  // (#HttpOnly_)domain \t flag \t path \t secure \t expires \t name \t value
  if (trimmed.indexOf('\t') >= 0) {
    const cols = trimmed.split('\t');
    if (cols.length >= 7) {
      const rawDomain = cols[0].replace(/^#HttpOnly_/i, '').trim();
      const path = cols[2].trim() || '/';
      const name = cols[5].trim();
      const value = cols[6].trim();
      if (name.length > 0) {
        return `${name}=${value}; Domain=${rawDomain}; Path=${path}`;
      }
    }
    return '';
  }
  if (trimmed.startsWith('#')) return '';
  return trimmed;
}

function collectSetCookies(rawHeader: Object | undefined, rawCookies: string | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushLine = (line: string): void => {
    const normalized = normalizeCookieLine(line);
    if (normalized.length > 0 && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  };
  if (rawHeader) {
    const keys = Object.keys(rawHeader);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k.toLowerCase() === 'set-cookie') {
        const val = (rawHeader as Record<string, Object>)[k];
        if (Array.isArray(val)) {
          for (let j = 0; j < val.length; j++) {
            const sub = splitCombinedSetCookie(String(val[j]));
            for (let s = 0; s < sub.length; s++) pushLine(sub[s]);
          }
        } else if (val !== undefined && val !== null) {
          const sub = splitCombinedSetCookie(String(val));
          for (let s = 0; s < sub.length; s++) pushLine(sub[s]);
        }
      }
    }
  }
  if (rawCookies && rawCookies.length > 0) {
    const lines = rawCookies.split('\n');
    for (let i = 0; i < lines.length; i++) {
      pushLine(lines[i]);
    }
  }
  return out;
}

export class NetProxyService {
  private base64Helper: util.Base64Helper = new util.Base64Helper();

  private readAllFileBytes(fpath: string): ArrayBuffer | null {
    let f: fs.File | null = null;
    try {
      const st = fs.statSync(fpath);
      if (st.size <= 0) return new ArrayBuffer(0);
      f = fs.openSync(fpath, fs.OpenMode.READ_ONLY);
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

  private unlinkSafe(fpath: string | undefined): void {
    if (!fpath) return;
    try { fs.unlinkSync(fpath); } catch { /* ignore */ }
  }

  private formatError(err: Object | undefined): string {
    const e = err as BusinessError;
    if (e && e.code !== undefined && e.code !== 0) {
      return `[${e.code}] ${e.message ?? String(err)}`;
    }
    return e?.message ?? String(err);
  }

  private buildRequestOptions(req: HttpProxyRequest, forStream: boolean): http.HttpRequestOptions {
    const reqHeaders: Record<string, string> = {};
    if (req.headers) {
      const hKeys = Object.keys(req.headers);
      for (let i = 0; i < hKeys.length; i++) {
        const hk = hKeys[i];
        reqHeaders[hk] = req.headers[hk];
      }
    }
    const upperMethod = (req.method ?? 'GET').toUpperCase();
    const options: http.HttpRequestOptions = {
      method: toHttpMethod(upperMethod),
      header: reqHeaders,
      connectTimeout: 20000,
      readTimeout: req.timeoutMs ?? 60000,
    };
    if (!forStream) {
      // 统一按 ARRAY_BUFFER 读取，避免外部图片/二进制被 UTF-8 强行解码损坏
      options.expectDataType = http.HttpDataType.ARRAY_BUFFER;
      // API 23+ http.request 文档上限为 50 MB，超大数据请走 fetchToFile/requestInStream
      options.maxLimit = 50 * 1024 * 1024;
    }
    if (isCustomWebDavMethod(upperMethod)) {
      options.method = http.RequestMethod.GET;
      options.customMethod = upperMethod;
    }
    if (req.followRedirects === false) {
      options.maxRedirects = 0;
    }
    if (req.allowSelfSigned === true) {
      options.remoteValidation = 'skip';
    }
    if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
      if (req.bodyFilePath) {
        const fileBuf = this.readAllFileBytes(req.bodyFilePath);
        if (!fileBuf) {
          throw new Error('staged upload body unavailable');
        }
        options.extraData = fileBuf;
      } else if (req.bodyBase64 !== undefined && req.bodyBase64.length > 0) {
        const rawBytes = this.base64Helper.decodeSync(req.bodyBase64.replace(/\s+/g, ''));
        options.extraData = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
      } else if (req.body !== undefined && req.body.length > 0) {
        options.extraData = req.body;
      }
    }
    return options;
  }

  async fetch(req: HttpProxyRequest): Promise<HttpProxyResponse> {
    const rawUrl = typeof req.url === 'string' ? req.url.trim() : '';
    const lowerUrl = rawUrl.toLowerCase();
    if (!rawUrl || (!lowerUrl.startsWith('http://') && !lowerUrl.startsWith('https://'))) {
      this.unlinkSafe(req.bodyFilePath);
      return {
        ok: false,
        status: 0,
        headers: {},
        setCookies: [],
        body: '',
        isBase64: false,
        error: 'invalid url',
      };
    }
    const client = http.createHttp();
    const decoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
    try {
      const wantBinary = req.responseType === 'base64' || req.responseType === 'arraybuffer';
      const options = this.buildRequestOptions(req, false);

      const res = await client.request(rawUrl, options);
      const status = res.responseCode as number;
      const headers = normalizeHeaders(res.header);
      const setCookies = collectSetCookies(res.header, res.cookies);
      const ct = (headers['content-type'] ?? '').toLowerCase();
      const respIsBinary = wantBinary
        || ct.startsWith('image/')
        || ct.startsWith('audio/')
        || ct.startsWith('video/')
        || ct.startsWith('font/')
        || ct.startsWith('application/octet-stream')
        || ct.startsWith('application/gzip')
        || ct.startsWith('application/x-gzip')
        || ct.startsWith('application/zip');

      let bodyStr = '';
      let isBase64 = false;
      let byteLength = 0;
      if (res.result instanceof ArrayBuffer) {
        const bytes = new Uint8Array(res.result);
        byteLength = bytes.byteLength;
        if (respIsBinary) {
          bodyStr = this.base64Helper.encodeToStringSync(bytes);
          isBase64 = true;
        } else {
          bodyStr = decoder.decodeToString(bytes);
          isBase64 = false;
        }
      } else if (typeof res.result === 'string') {
        bodyStr = res.result;
        byteLength = bodyStr.length;
      } else if (res.result !== undefined && res.result !== null) {
        bodyStr = JSON.stringify(res.result);
        byteLength = bodyStr.length;
      }

      return {
        ok: status >= 200 && status < 300,
        status,
        headers,
        setCookies,
        body: bodyStr,
        isBase64,
        byteLength,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        headers: {},
        setCookies: [],
        body: '',
        isBase64: false,
        error: this.formatError(err as Object),
      };
    } finally {
      this.unlinkSafe(req.bodyFilePath);
      client.destroy();
    }
  }

  async fetchToFile(req: HttpProxyRequest, destPath: string): Promise<HttpProxyResponse> {
    const rawUrl = typeof req.url === 'string' ? req.url.trim() : '';
    const lowerUrl = rawUrl.toLowerCase();
    if (!rawUrl || (!lowerUrl.startsWith('http://') && !lowerUrl.startsWith('https://'))) {
      this.unlinkSafe(req.bodyFilePath);
      return {
        ok: false,
        status: 0,
        headers: {},
        setCookies: [],
        body: '',
        isBase64: true,
        byteLength: 0,
        error: 'invalid url',
      };
    }
    const client = http.createHttp();
    let outFile: fs.File | null = null;
    let totalBytes = 0;
    let rawHeader: Object | undefined = undefined;
    let writeErr: string = '';
    let shouldUnlink = false;
    try {
      outFile = fs.openSync(destPath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      const options = this.buildRequestOptions(req, true);
      client.on('headersReceive', (h: Object) => {
        if (totalBytes > 0 && outFile) {
          // Reset file on redirect hop so prior redirect HTML body never corrupts binary downloads
          try {
            fs.closeSync(outFile);
            outFile = fs.openSync(destPath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
            totalBytes = 0;
          } catch (err) {
            writeErr = this.formatError(err as Object);
          }
        }
        rawHeader = h;
      });
      client.on('dataReceive', (chunk: ArrayBuffer) => {
        if (!outFile || writeErr || !chunk || chunk.byteLength <= 0) return;
        try {
          fs.writeSync(outFile.fd, chunk);
          totalBytes += chunk.byteLength;
        } catch (err) {
          writeErr = this.formatError(err as Object);
          try { client.off('dataReceive'); } catch { /* ignore */ }
          try { client.destroy(); } catch { /* ignore */ }
        }
      });
      const status = await client.requestInStream(rawUrl, options);
      const headers = normalizeHeaders(rawHeader);
      const setCookies = collectSetCookies(rawHeader, undefined);
      const ok = status >= 200 && status < 300 && !writeErr;
      if (!ok) {
        shouldUnlink = true;
      }
      return {
        ok,
        status,
        headers,
        setCookies,
        body: '',
        isBase64: true,
        byteLength: totalBytes,
        error: writeErr || (!ok ? `HTTP ${status}` : undefined),
      };
    } catch (err) {
      shouldUnlink = true;
      return {
        ok: false,
        status: 0,
        headers: {},
        setCookies: [],
        body: '',
        isBase64: true,
        byteLength: 0,
        error: writeErr || this.formatError(err as Object),
      };
    } finally {
      try { client.off('headersReceive'); } catch { /* ignore */ }
      try { client.off('dataReceive'); } catch { /* ignore */ }
      if (outFile) {
        try { fs.closeSync(outFile); } catch { /* ignore */ }
      }
      if (shouldUnlink) {
        this.unlinkSafe(destPath);
      }
      this.unlinkSafe(req.bodyFilePath);
      try { client.destroy(); } catch { /* ignore */ }
    }
  }
}
