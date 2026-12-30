import { http } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

export interface HttpProxyRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  bodyBase64?: string;
  responseType?: string;
  timeoutMs?: number;
  followRedirects?: boolean;
  allowSelfSigned?: boolean;
}

export interface HttpProxyResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  setCookies: string[];
  body: string;
  isBase64: boolean;
  error?: string;
}

function toHttpMethod(method: string): http.RequestMethod {
  const upper = method.toUpperCase();
  if (upper === 'POST' || upper === 'PATCH') return http.RequestMethod.POST;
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

function collectSetCookies(rawHeader: Object | undefined, rawCookies: string | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushLine = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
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
            pushLine(String(val[j]));
          }
        } else if (val !== undefined && val !== null) {
          pushLine(String(val));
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
  private textDecoder: util.TextDecoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });

  async fetch(req: HttpProxyRequest): Promise<HttpProxyResponse> {
    const client = http.createHttp();
    try {
      const wantBinary = req.responseType === 'base64' || req.responseType === 'arraybuffer';
      const reqHeaders: Record<string, string> = {};
      if (req.headers) {
        const hKeys = Object.keys(req.headers);
        for (let i = 0; i < hKeys.length; i++) {
          const hk = hKeys[i];
          reqHeaders[hk] = req.headers[hk];
        }
      }
      if ((req.method ?? '').toUpperCase() === 'PATCH' && !reqHeaders['X-HTTP-Method-Override']) {
        reqHeaders['X-HTTP-Method-Override'] = 'PATCH';
      }
      const options: http.HttpRequestOptions = {
        method: toHttpMethod(req.method ?? 'GET'),
        header: reqHeaders,
        expectDataType: wantBinary ? http.HttpDataType.ARRAY_BUFFER : http.HttpDataType.STRING,
        connectTimeout: 20000,
        readTimeout: req.timeoutMs ?? 60000,
      };
      if (req.followRedirects === false) {
        options.maxRedirects = 0;
      }
      if (req.allowSelfSigned === true) {
        options.remoteValidation = 'skip';
      }
      const upperMethod = (req.method ?? 'GET').toUpperCase();
      if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
        if (req.bodyBase64 !== undefined && req.bodyBase64.length > 0) {
          const rawBytes = this.base64Helper.decodeSync(req.bodyBase64);
          options.extraData = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
        } else if (req.body !== undefined && req.body.length > 0) {
          options.extraData = req.body;
        }
      }

      const res = await client.request(req.url, options);
      const status = res.responseCode as number;
      const headers = normalizeHeaders(res.header);
      const setCookies = collectSetCookies(res.header, res.cookies);
      const ct = (headers['content-type'] ?? '').toLowerCase();
      const respIsBinary = wantBinary
        || ct.startsWith('image/')
        || ct.startsWith('audio/')
        || ct.startsWith('video/')
        || ct.startsWith('application/octet-stream');

      let bodyStr = '';
      let isBase64 = false;
      if (respIsBinary && res.result instanceof ArrayBuffer) {
        const bytes = new Uint8Array(res.result);
        bodyStr = this.base64Helper.encodeToStringSync(bytes);
        isBase64 = true;
      } else if (typeof res.result === 'string') {
        bodyStr = res.result;
      } else if (res.result instanceof ArrayBuffer) {
        bodyStr = this.textDecoder.decodeToString(new Uint8Array(res.result));
      } else if (res.result !== undefined && res.result !== null) {
        bodyStr = JSON.stringify(res.result);
      }

      return {
        ok: status >= 200 && status < 300,
        status,
        headers,
        setCookies,
        body: bodyStr,
        isBase64,
      };
    } catch (err) {
      const e = err as BusinessError;
      return {
        ok: false,
        status: 0,
        headers: {},
        setCookies: [],
        body: '',
        isBase64: false,
        error: e?.message ?? String(err),
      };
    } finally {
      client.destroy();
    }
  }
}
