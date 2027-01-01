import { http, socket } from '@kit.NetworkKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

interface ProxyStreamEntry {
  url: string;
  headers: Record<string, string>;
  createdAt: number;
}

interface ParsedProxyRequest {
  method: string;
  path: string;
  range: string;
}

interface ProxyConnState {
  closed: boolean;
}

const MAX_CONCURRENT_CONNS = 16;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;

/**
 * 本地 HTTPS -> HTTP 流式 Range 代理（127.0.0.1:18931..18945）。
 * 手机端 libmpv.so 编译时仅含 ff_http_protocol，无 ff_https_protocol/ff_tls_protocol，
 * 因此所有 https:// 音频流（如 Navidrome）都通过该本地代理透传给 libmpv。
 */
export class MobileHifiHttpProxy {
  private server: socket.TCPSocketServer | null = null;
  private port: number = 0;
  private started: boolean = false;
  private destroyed: boolean = false;
  private startingPromise: Promise<number> | null = null;
  private seq: number = 0;
  private entries: Map<string, ProxyStreamEntry> = new Map<string, ProxyStreamEntry>();
  private activeCleanups: Array<() => void> = [];
  private textEncoder: util.TextEncoder = new util.TextEncoder();
  private onDebugLog: ((line: string) => void) | null = null;

  constructor(onDebugLog?: (line: string) => void) {
    this.onDebugLog = onDebugLog ?? null;
  }

  private log(msg: string): void {
    console.info(msg);
    if (this.onDebugLog) {
      this.onDebugLog(msg);
    }
  }

  async ensureStarted(): Promise<number> {
    if (this.started && this.port > 0) {
      return this.port;
    }
    if (this.startingPromise) {
      return await this.startingPromise;
    }
    this.startingPromise = (async (): Promise<number> => {
      const candidatePorts: number[] = [18931, 18932, 18933, 18934, 18935, 18936, 18937, 18938, 18939, 18940];
      for (let i = 0; i < candidatePorts.length; i++) {
        const p = candidatePorts[i];
        const srv = socket.constructTCPSocketServerInstance();
        try {
          await srv.listen({ address: '127.0.0.1', port: p, family: 1 });
          if (this.destroyed) {
            try { await srv.close(); } catch { /* ignore */ }
            return 0;
          }
          srv.on('connect', (conn: socket.TCPSocketConnection) => {
            this.handleConnection(conn);
          });
          this.server = srv;
          this.port = p;
          this.started = true;
          this.log(`[FoliaHifiProxy] listening on 127.0.0.1:${p}`);
          return p;
        } catch {
          try {
            await srv.close();
          } catch {
            // ignore
          }
        }
      }
      this.log('[FoliaHifiProxy] failed to bind any local port');
      return 0;
    })().finally(() => {
      this.startingPromise = null;
    });
    return await this.startingPromise;
  }

  private generateRandomToken(): string {
    try {
      if (canIUse('SystemCapability.Security.CryptoFramework.Rand')) {
        // @SuppressWarnings syscap
        const rand = cryptoFramework.createRandom();
        // @SuppressWarnings syscap
        const blob = rand.generateRandomSync(16);
        const bytes = blob.data;
        let hex = '';
        for (let i = 0; i < bytes.length; i++) {
          hex += bytes[i].toString(16).padStart(2, '0');
        }
        if (hex.length === 32) return hex;
      }
    } catch {
      // fall through to pseudo-random fallback
    }
    const r1 = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
    const r2 = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
    return `${Date.now().toString(16)}_${this.seq}_${r1}${r2}`;
  }

  registerStream(url: string, headers?: Record<string, string>): string {
    this.seq += 1;
    const token = this.generateRandomToken();
    const copiedHeaders: Record<string, string> = {};
    if (headers) {
      const keys = Object.keys(headers);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        copiedHeaders[k] = headers[k];
      }
    }
    // 清理过旧条目，保持内存精简（64 条上限配合命中刷新 LRU，避免长曲目 seek 时 404）
    while (this.entries.size >= 64) {
      const firstKey = this.entries.keys().next().value as string | undefined;
      if (!firstKey) break;
      this.entries.delete(firstKey);
    }
    this.entries.set(token, {
      url,
      headers: copiedHeaders,
      createdAt: Date.now(),
    });
    return `http://127.0.0.1:${this.port}/s/${token}`;
  }

  private parseRequest(rawHeader: string): ParsedProxyRequest {
    const lines = rawHeader.split('\r\n');
    const first = (lines[0] ?? '').trim().split(' ');
    const method = (first[0] ?? 'GET').toUpperCase();
    const path = first[1] ?? '/';
    let range = '';
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const colon = line.indexOf(':');
      if (colon > 0) {
        const key = line.substring(0, colon).trim().toLowerCase();
        if (key === 'range') {
          range = line.substring(colon + 1).trim();
        }
      }
    }
    return { method, path, range };
  }

  private sendBytes(conn: socket.TCPSocketConnection, buf: ArrayBuffer): Promise<void> {
    try {
      return conn.send({ data: buf }).then(() => undefined);
    } catch {
      return Promise.resolve();
    }
  }

  private sendText(conn: socket.TCPSocketConnection, text: string): Promise<void> {
    try {
      const encoded = this.textEncoder.encodeInto(text);
      const ab = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
      return this.sendBytes(conn, ab);
    } catch {
      return Promise.resolve();
    }
  }

  private registerConnCleanup(fn: () => void): boolean {
    if (this.activeCleanups.length >= MAX_CONCURRENT_CONNS) {
      return false;
    }
    this.activeCleanups.push(fn);
    return true;
  }

  private removeConnCleanup(fn: () => void): void {
    const idx = this.activeCleanups.indexOf(fn);
    if (idx >= 0) {
      this.activeCleanups.splice(idx, 1);
    }
  }

  private detachAndDestroyClient(target: http.HttpRequest | null): void {
    if (!target) return;
    try { target.off('headersReceive'); } catch { /* ignore */ }
    try { target.off('dataReceive'); } catch { /* ignore */ }
    try { target.off('dataEnd'); } catch { /* ignore */ }
    try { target.destroy(); } catch { /* ignore */ }
  }

  private handleConnection(conn: socket.TCPSocketConnection): void {
    let headerBuf = '';
    let handled = false;
    const reqDecoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
    const state: ProxyConnState = { closed: false };
    let client: http.HttpRequest | null = null;
    let headerTimer: number = -1;

    const clearHeaderTimer = (): void => {
      if (headerTimer >= 0) {
        clearTimeout(headerTimer);
        headerTimer = -1;
      }
    };

    const cleanup = (): void => {
      if (state.closed) return;
      state.closed = true;
      clearHeaderTimer();
      this.removeConnCleanup(cleanup);
      try { conn.off('close'); } catch { /* ignore */ }
      try { conn.off('error'); } catch { /* ignore */ }
      try { conn.off('message'); } catch { /* ignore */ }
      if (client) {
        this.detachAndDestroyClient(client);
        client = null;
      }
      try {
        void conn.close();
      } catch {
        // ignore
      }
    };

    if (!this.registerConnCleanup(cleanup)) {
      this.log(`[FoliaHifiProxy] max concurrent connections (${MAX_CONCURRENT_CONNS}) reached, rejecting excess socket`);
      void this.sendText(conn, 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n').finally(() => {
        try { void conn.close(); } catch { /* ignore */ }
      });
      return;
    }
    headerTimer = setTimeout(() => {
      if (!handled && !state.closed) {
        cleanup();
      }
    }, 10000);

    conn.on('close', () => {
      cleanup();
    });

    conn.on('error', () => {
      cleanup();
    });

    conn.on('message', (msg: socket.SocketMessageInfo) => {
      if (handled || state.closed) return;
      const chunk = new Uint8Array(msg.message);
      headerBuf += reqDecoder.decodeToString(chunk, { stream: true });
      const endIdx = headerBuf.indexOf('\r\n\r\n');
      if (endIdx < 0) {
        if (headerBuf.length > 16384) {
          cleanup();
        }
        return;
      }
      handled = true;
      clearHeaderTimer();
      const parsed = this.parseRequest(headerBuf.substring(0, endIdx));
      if (parsed.method === 'OPTIONS') {
        const preflight = 'HTTP/1.1 204 No Content\r\n'
          + 'Access-Control-Allow-Origin: *\r\n'
          + 'Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n'
          + 'Access-Control-Allow-Headers: Range, Content-Type\r\n'
          + 'Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n'
          + 'Connection: close\r\n\r\n';
        void this.sendText(conn, preflight).catch(() => { /* ignore */ }).finally(cleanup);
        return;
      }
      if (!parsed.path.startsWith('/s/')) {
        void this.sendText(conn, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n').catch(() => { /* ignore */ }).finally(cleanup);
        return;
      }
      const token = parsed.path.substring(3).split('?')[0];
      const entry = this.entries.get(token);
      if (!entry) {
        void this.sendText(conn, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n').catch(() => { /* ignore */ }).finally(cleanup);
        return;
      }
      // 刷新 LRU 热度，保护当前正在播放或频繁 seek 的流 token
      this.entries.delete(token);
      this.entries.set(token, entry);
      client = http.createHttp();
      const setActiveClient = (next: http.HttpRequest | null): void => {
        client = next;
      };
      this.pumpUpstream(conn, client, entry, parsed, state, cleanup, setActiveClient);
    });
  }

  private pumpUpstream(
    conn: socket.TCPSocketConnection,
    initialClient: http.HttpRequest,
    entry: ProxyStreamEntry,
    parsed: ParsedProxyRequest,
    state: ProxyConnState,
    cleanup: () => void,
    setActiveClient: (next: http.HttpRequest | null) => void,
  ): void {
    let activeClient: http.HttpRequest | null = initialClient;
    const reqHeaders: Record<string, string> = {};
    const eKeys = Object.keys(entry.headers);
    for (let i = 0; i < eKeys.length; i++) {
      const k = eKeys[i];
      reqHeaders[k] = entry.headers[k];
    }
    const isHead = parsed.method === 'HEAD';
    if (parsed.range) {
      const openRangeMatch = /^bytes=(\d+)-\s*$/i.exec(parsed.range.trim());
      if (openRangeMatch) {
        const rangeStart = parseInt(openRangeMatch[1], 10);
        if (Number.isFinite(rangeStart) && rangeStart >= 0) {
          reqHeaders['Range'] = `bytes=${rangeStart}-${rangeStart + (4 * 1024 * 1024) - 1}`;
        } else {
          reqHeaders['Range'] = parsed.range;
        }
      } else {
        reqHeaders['Range'] = parsed.range;
      }
    } else if (isHead) {
      // 兼容禁 HEAD 的 CDN（如 B 站音频节点）：内部改用 GET + Range: bytes=0-0 探测真实长度与类型
      reqHeaders['Range'] = 'bytes=0-0';
    }

    let sendChain: Promise<void> = Promise.resolve();
    let headersSent = false;
    let headersDeferred = false;
    let pendingRespHead = '';
    let bufferedBytes = 0;
    const bufferedChunks: Array<ArrayBuffer> = [];
    let pendingBytes = 0;
    let upstreamStatus: number = 0;
    let upstreamDone = false;
    const MAX_SUSPECT_BUFFER = 64 * 1024;

    const buildHeadText = (norm: Record<string, string>): string => {
      const contentRange = norm['content-range'] ?? '';
      const hasValidPartialRange = contentRange.length > 0 && !/^bytes\s+\*\//i.test(contentRange.trim());
      const contentType = norm['content-type'] ?? 'application/octet-stream';
      let contentLength = norm['content-length'] ?? '';
      if (isHead && hasValidPartialRange) {
        const slashIdx = contentRange.lastIndexOf('/');
        if (slashIdx >= 0) {
          const total = contentRange.substring(slashIdx + 1).trim();
          if (total && total !== '*') {
            contentLength = total;
          }
        }
      }
      const statusLine = (!isHead && hasValidPartialRange) ? 'HTTP/1.1 206 Partial Content' : 'HTTP/1.1 200 OK';
      let respHead = `${statusLine}\r\n`;
      respHead += 'Content-Type: ' + contentType + '\r\n';
      respHead += 'Accept-Ranges: bytes\r\n';
      respHead += 'Access-Control-Allow-Origin: *\r\n';
      respHead += 'Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n';
      if (!isHead && hasValidPartialRange) {
        respHead += `Content-Range: ${contentRange}\r\n`;
      }
      if (contentLength) {
        respHead += `Content-Length: ${contentLength}\r\n`;
      }
      respHead += 'Connection: close\r\n\r\n';
      return respHead;
    };

    const isSuspectMime = (norm: Record<string, string>): boolean => {
      const ct = (norm['content-type'] ?? '').toLowerCase();
      const cr = (norm['content-range'] ?? '').trim();
      if (/^bytes\s+\*\//i.test(cr)) return true;
      if (cr) return false;
      return ct.indexOf('text/html') >= 0
        || ct.indexOf('application/json') >= 0
        || ct.indexOf('text/plain') >= 0
        || ct.indexOf('application/xml') >= 0
        || ct.indexOf('text/xml') >= 0;
    };

    const flushDeferredAsOk = (finishAfter: boolean): void => {
      if (headersSent || state.closed) return;
      headersSent = true;
      headersDeferred = false;
      const head = pendingRespHead || 'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n';
      const chunksToFlush = bufferedChunks.splice(0, bufferedChunks.length);
      bufferedBytes = 0;
      sendChain = sendChain.then(() => {
        if (state.closed) return;
        return this.sendText(conn, head);
      }).catch(() => {
        cleanup();
      });
      if (!isHead) {
        for (let i = 0; i < chunksToFlush.length; i++) {
          const buf = chunksToFlush[i];
          const byteLen = buf.byteLength;
          pendingBytes += byteLen;
          sendChain = sendChain.then(() => {
            if (state.closed) return;
            return this.sendBytes(conn, buf);
          }).catch(() => {
            cleanup();
          }).finally(() => {
            pendingBytes = Math.max(0, pendingBytes - byteLen);
          });
        }
      }
      if (finishAfter || isHead) {
        sendChain = sendChain.finally(() => {
          cleanup();
        });
      }
    };

    const sendErrorStatus = (code: number): void => {
      if (headersSent || state.closed) return;
      headersSent = true;
      headersDeferred = false;
      bufferedChunks.length = 0;
      bufferedBytes = 0;
      this.log(`[FoliaHifiProxy] upstream HTTP ${code}`);
      sendChain = sendChain.then(() => {
        if (state.closed) return;
        return this.sendText(conn, `HTTP/1.1 ${code} Error\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      }).catch(() => {
        // ignore
      }).finally(() => {
        cleanup();
      });
    };

    let redirectLocation = '';
    const opts: http.HttpRequestOptions = {
      method: http.RequestMethod.GET,
      header: reqHeaders,
      connectTimeout: 15000,
      readTimeout: 60000,
      maxRedirects: 0,
      remoteValidation: 'skip',
    };
    const runAttempt = (targetUrl: string, headersMap: Record<string, string>, hop: number): void => {
      const attemptClient = hop === 0 && activeClient ? activeClient : http.createHttp();
      if (hop > 0) {
        if (activeClient && activeClient !== attemptClient) {
          this.detachAndDestroyClient(activeClient);
        }
        activeClient = attemptClient;
        setActiveClient(attemptClient);
      }
      redirectLocation = '';
      let hopStatus = 0;
      let hopIsRedirect = false;
      const attemptOpts: http.HttpRequestOptions = {
        method: http.RequestMethod.GET,
        header: headersMap,
        connectTimeout: 15000,
        readTimeout: 60000,
        maxRedirects: 0,
        remoteValidation: 'skip',
      };
      attemptClient.on('headersReceive', (rawHeaders: Object) => {
        if (state.closed) return;
        const norm: Record<string, string> = {};
        const keys = Object.keys(rawHeaders);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const v = (rawHeaders as Record<string, Object>)[k];
          if (v !== undefined && v !== null) {
            norm[k.toLowerCase()] = String(v);
          }
        }
        const loc = norm['location'] ?? '';
        if (loc && hop < 5) {
          redirectLocation = loc;
          hopIsRedirect = true;
          pendingRespHead = buildHeadText(norm);
          headersDeferred = true;
          return;
        }
        if (headersSent || headersDeferred) return;
        pendingRespHead = buildHeadText(norm);
        if (isSuspectMime(norm)) {
          if (upstreamDone && upstreamStatus >= 400) {
            sendErrorStatus(upstreamStatus);
            return;
          }
          if (upstreamDone && upstreamStatus > 0 && upstreamStatus < 400) {
            flushDeferredAsOk(true);
            return;
          }
          headersDeferred = true;
          return;
        }
        headersSent = true;
        sendChain = sendChain.then(() => {
          if (state.closed) return;
          return this.sendText(conn, pendingRespHead);
        }).catch(() => {
          cleanup();
        });
        if (isHead) {
          sendChain = sendChain.finally(() => {
            cleanup();
          });
        }
      });
      attemptClient.on('dataReceive', (data: ArrayBuffer) => {
        if (state.closed || isHead || hopIsRedirect) return;
        const byteLen = data.byteLength;
        if (headersDeferred) {
          if (bufferedBytes + byteLen <= MAX_SUSPECT_BUFFER) {
            bufferedChunks.push(data.slice(0));
            bufferedBytes += byteLen;
            return;
          }
          flushDeferredAsOk(false);
        }
        if (pendingBytes + byteLen > MAX_PENDING_BYTES) {
          this.log(`[FoliaHifiProxy] backpressure abort pending=${pendingBytes} add=${byteLen}`);
          cleanup();
          return;
        }
        const copy = data.slice(0);
        if (!headersSent) {
          headersSent = true;
          const fallbackHead = 'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nConnection: close\r\n\r\n';
          sendChain = sendChain.then(() => {
            if (state.closed) return;
            return this.sendText(conn, fallbackHead);
          }).catch(() => {
            cleanup();
          });
        }
        pendingBytes += byteLen;
        sendChain = sendChain.then(() => {
          if (state.closed) return;
          return this.sendBytes(conn, copy);
        }).catch(() => {
          cleanup();
        }).finally(() => {
          pendingBytes = Math.max(0, pendingBytes - byteLen);
        });
      });
      attemptClient.on('dataEnd', () => {
        if (hopIsRedirect) return;
        if (headersDeferred) {
          if (upstreamDone && upstreamStatus >= 400) {
            sendErrorStatus(upstreamStatus);
          } else if (upstreamDone) {
            flushDeferredAsOk(true);
          }
          return;
        }
        sendChain = sendChain.finally(() => {
          cleanup();
        });
      });
      void attemptClient.requestInStream(targetUrl, attemptOpts).then((code: number) => {
        hopStatus = code;
        if ((code === 301 || code === 302 || code === 303 || code === 307 || code === 308) && redirectLocation && hop < 5 && !state.closed) {
          let nextUrl = redirectLocation.trim();
          const lowerNext = nextUrl.toLowerCase();
          if (!lowerNext.startsWith('http://') && !lowerNext.startsWith('https://')) {
            const originMatch = /^(https?:\/\/[^/?#]+)/i.exec(targetUrl);
            if (originMatch && originMatch[1]) {
              if (nextUrl.startsWith('//')) {
                const schemeMatch = /^(https?:)/i.exec(targetUrl);
                nextUrl = `${schemeMatch ? schemeMatch[1] : 'https:'}${nextUrl}`;
              } else if (nextUrl.startsWith('/')) {
                nextUrl = `${originMatch[1]}${nextUrl}`;
              } else {
                const baseDir = targetUrl.split('?')[0].split('#')[0].replace(/\/[^/]*$/, '/');
                nextUrl = `${baseDir}${nextUrl}`;
              }
            }
          }
          if (nextUrl.toLowerCase().startsWith('http://') || nextUrl.toLowerCase().startsWith('https://')) {
            const origOrigin = targetUrl.replace(/^(https?:\/\/[^/?#]+).*$/i, '$1').toLowerCase();
            const nextOrigin = nextUrl.replace(/^(https?:\/\/[^/?#]+).*$/i, '$1').toLowerCase();
            const nextHeaders: Record<string, string> = {};
            const hk = Object.keys(headersMap);
            for (let i = 0; i < hk.length; i++) {
              const k = hk[i];
              if (origOrigin !== nextOrigin && (k.toLowerCase() === 'authorization' || k.toLowerCase() === 'cookie')) continue;
              nextHeaders[k] = headersMap[k];
            }
            if (activeClient === attemptClient) {
              activeClient = null;
              setActiveClient(null);
            }
            this.detachAndDestroyClient(attemptClient);
            runAttempt(nextUrl, nextHeaders, hop + 1);
            return;
          }
        }
        if (hopIsRedirect) {
          hopIsRedirect = false;
        }
        upstreamStatus = code;
        upstreamDone = true;
        if (code >= 400 && !headersSent && !state.closed) {
          sendErrorStatus(code);
          return;
        }
        if ((headersDeferred || (!headersSent && code >= 200 && code < 400)) && !state.closed) {
          flushDeferredAsOk(true);
          return;
        }
        if (!headersDeferred && headersSent && !state.closed) {
          sendChain = sendChain.finally(() => {
            cleanup();
          });
        }
      }).catch((err: BusinessError) => {
        upstreamDone = true;
        const msg = err?.message ?? String(err);
        if (!state.closed && msg.indexOf('Failed to write the received data') < 0) {
          this.log(`[FoliaHifiProxy] stream err: ${msg}`);
        }
        if (!headersSent && !state.closed) {
          void this.sendText(conn, 'HTTP/1.1 502 Bad Gateway\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\nContent-Length: 0\r\n\r\n').catch(() => { /* ignore */ }).finally(cleanup);
        } else {
          sendChain = sendChain.finally(() => {
            cleanup();
          });
        }
      });
    };
    void opts;
    runAttempt(entry.url, reqHeaders, 0);
  }

  destroy(): void {
    this.destroyed = true;
    const copy = this.activeCleanups.slice();
    this.activeCleanups = [];
    for (let i = 0; i < copy.length; i++) {
      try {
        copy[i]();
      } catch {
        // ignore
      }
    }
    this.entries.clear();
    if (this.server) {
      try {
        void this.server.close().catch(() => { /* ignore */ });
      } catch {
        // ignore
      }
      this.server = null;
    }
    this.started = false;
    this.port = 0;
  }
}
