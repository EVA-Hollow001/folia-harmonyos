import { http, socket } from '@kit.NetworkKit';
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

const MAX_CONCURRENT_CONNS = 6;
const MAX_PENDING_BYTES = 2 * 1024 * 1024;

/**
 * 本地 HTTPS -> HTTP 流式 Range 代理（127.0.0.1:18931..18945）。
 * 手机端 libmpv.so 编译时仅含 ff_http_protocol，无 ff_https_protocol/ff_tls_protocol，
 * 因此所有 https:// 音频流（如 Navidrome）都通过该本地代理透传给 libmpv。
 */
export class MobileHifiHttpProxy {
  private server: socket.TCPSocketServer | null = null;
  private port: number = 0;
  private started: boolean = false;
  private seq: number = 0;
  private entries: Map<string, ProxyStreamEntry> = new Map<string, ProxyStreamEntry>();
  private activeCleanups: Array<() => void> = [];
  private textDecoder: util.TextDecoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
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
    const candidatePorts: number[] = [18931, 18932, 18933, 18934, 18935, 18936, 18937, 18938, 18939, 18940];
    for (let i = 0; i < candidatePorts.length; i++) {
      const p = candidatePorts[i];
      const srv = socket.constructTCPSocketServerInstance();
      try {
        await srv.listen({ address: '127.0.0.1', port: p, family: 1 });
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
  }

  registerStream(url: string, headers?: Record<string, string>): string {
    this.seq += 1;
    const token = `${Date.now().toString(36)}_${this.seq}`;
    const copiedHeaders: Record<string, string> = {};
    if (headers) {
      const keys = Object.keys(headers);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        copiedHeaders[k] = headers[k];
      }
    }
    // 清理过旧条目，保持内存精简
    if (this.entries.size > 32) {
      const firstKey = this.entries.keys().next().value as string | undefined;
      if (firstKey) {
        this.entries.delete(firstKey);
      }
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
    return conn.send({ data: buf }).then(() => undefined);
  }

  private sendText(conn: socket.TCPSocketConnection, text: string): Promise<void> {
    const encoded = this.textEncoder.encodeInto(text);
    const ab = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
    return this.sendBytes(conn, ab);
  }

  private registerConnCleanup(fn: () => void): void {
    this.activeCleanups.push(fn);
    while (this.activeCleanups.length > MAX_CONCURRENT_CONNS) {
      const oldest = this.activeCleanups.shift();
      if (oldest) {
        try {
          oldest();
        } catch {
          // ignore
        }
      }
    }
  }

  private removeConnCleanup(fn: () => void): void {
    const idx = this.activeCleanups.indexOf(fn);
    if (idx >= 0) {
      this.activeCleanups.splice(idx, 1);
    }
  }

  private handleConnection(conn: socket.TCPSocketConnection): void {
    let headerBuf = '';
    let handled = false;
    const state: ProxyConnState = { closed: false };
    let client: http.HttpRequest | null = null;

    const cleanup = (): void => {
      if (state.closed) return;
      state.closed = true;
      this.removeConnCleanup(cleanup);
      if (client) {
        try {
          client.destroy();
        } catch {
          // ignore
        }
        client = null;
      }
      try {
        void conn.close();
      } catch {
        // ignore
      }
    };

    this.registerConnCleanup(cleanup);

    conn.on('close', () => {
      cleanup();
    });

    conn.on('error', () => {
      cleanup();
    });

    conn.on('message', (msg: socket.SocketMessageInfo) => {
      if (handled || state.closed) return;
      const chunk = new Uint8Array(msg.message);
      headerBuf += this.textDecoder.decodeToString(chunk);
      const endIdx = headerBuf.indexOf('\r\n\r\n');
      if (endIdx < 0) {
        if (headerBuf.length > 16384) {
          cleanup();
        }
        return;
      }
      handled = true;
      const parsed = this.parseRequest(headerBuf.substring(0, endIdx));
      if (parsed.method === 'OPTIONS') {
        const preflight = 'HTTP/1.1 204 No Content\r\n'
          + 'Access-Control-Allow-Origin: *\r\n'
          + 'Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n'
          + 'Access-Control-Allow-Headers: Range, Content-Type\r\n'
          + 'Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n'
          + 'Connection: close\r\n\r\n';
        void this.sendText(conn, preflight).finally(cleanup);
        return;
      }
      if (!parsed.path.startsWith('/s/')) {
        void this.sendText(conn, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n').finally(cleanup);
        return;
      }
      const token = parsed.path.substring(3).split('?')[0];
      const entry = this.entries.get(token);
      if (!entry) {
        void this.sendText(conn, 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n').finally(cleanup);
        return;
      }
      client = http.createHttp();
      this.pumpUpstream(conn, client, entry, parsed, state, cleanup);
    });
  }

  private pumpUpstream(
    conn: socket.TCPSocketConnection,
    client: http.HttpRequest,
    entry: ProxyStreamEntry,
    parsed: ParsedProxyRequest,
    state: ProxyConnState,
    cleanup: () => void,
  ): void {
    const reqHeaders: Record<string, string> = {};
    const eKeys = Object.keys(entry.headers);
    for (let i = 0; i < eKeys.length; i++) {
      const k = eKeys[i];
      reqHeaders[k] = entry.headers[k];
    }
    if (parsed.range) {
      reqHeaders['Range'] = parsed.range;
    }

    let sendChain: Promise<void> = Promise.resolve();
    let headersSent = false;
    let pendingBytes = 0;

    client.on('headersReceive', (rawHeaders: Object) => {
      if (headersSent || state.closed) return;
      headersSent = true;
      const norm: Record<string, string> = {};
      const keys = Object.keys(rawHeaders);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = (rawHeaders as Record<string, Object>)[k];
        if (v !== undefined && v !== null) {
          norm[k.toLowerCase()] = String(v);
        }
      }
      const contentRange = norm['content-range'] ?? '';
      const contentType = norm['content-type'] ?? 'application/octet-stream';
      const contentLength = norm['content-length'] ?? '';
      const statusLine = contentRange ? 'HTTP/1.1 206 Partial Content' : 'HTTP/1.1 200 OK';
      let respHead = `${statusLine}\r\n`;
      respHead += 'Content-Type: ' + contentType + '\r\n';
      respHead += 'Accept-Ranges: bytes\r\n';
      respHead += 'Access-Control-Allow-Origin: *\r\n';
      respHead += 'Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n';
      if (contentRange) {
        respHead += `Content-Range: ${contentRange}\r\n`;
      }
      if (contentLength) {
        respHead += `Content-Length: ${contentLength}\r\n`;
      }
      respHead += 'Connection: close\r\n\r\n';
      sendChain = sendChain.then(() => {
        if (state.closed) return;
        return this.sendText(conn, respHead);
      }).catch(() => {
        cleanup();
      });
      if (parsed.method === 'HEAD') {
        sendChain = sendChain.finally(() => {
          cleanup();
        });
      }
    });

    client.on('dataReceive', (data: ArrayBuffer) => {
      if (state.closed || parsed.method === 'HEAD') return;
      const byteLen = data.byteLength;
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

    client.on('dataEnd', () => {
      sendChain = sendChain.finally(() => {
        cleanup();
      });
    });

    const methodEnum = parsed.method === 'HEAD' ? http.RequestMethod.HEAD : http.RequestMethod.GET;
    const opts: http.HttpRequestOptions = {
      method: methodEnum,
      header: reqHeaders,
      connectTimeout: 15000,
      readTimeout: 60000,
      remoteValidation: 'skip',
    };
    void client.requestInStream(entry.url, opts).then((code: number) => {
      if (code >= 400 && !headersSent && !state.closed) {
        this.log(`[FoliaHifiProxy] upstream HTTP ${code}`);
        void this.sendText(conn, `HTTP/1.1 ${code} Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`).finally(cleanup);
      }
    }).catch((err: BusinessError) => {
      const msg = err?.message ?? String(err);
      if (!state.closed && msg.indexOf('Failed to write the received data') < 0) {
        this.log(`[FoliaHifiProxy] stream err: ${msg}`);
      }
      if (!headersSent && !state.closed) {
        void this.sendText(conn, 'HTTP/1.1 502 Bad Gateway\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\nContent-Length: 0\r\n\r\n').finally(cleanup);
      } else {
        cleanup();
      }
    });
  }

  destroy(): void {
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
        void this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
    this.started = false;
    this.port = 0;
  }
}
