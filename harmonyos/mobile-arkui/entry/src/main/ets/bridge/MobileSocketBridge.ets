import { webSocket } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

export interface WsConnectReq {
  id: string;
  url: string;
  headers?: Record<string, string>;
}

export interface WsSendReq {
  id: string;
  data: string;
  isBase64?: boolean;
}

export interface WsCloseReq {
  id: string;
  code?: number;
  reason?: string;
}

export class MobileSocketBridge {
  private sockets: Map<string, webSocket.WebSocket> = new Map<string, webSocket.WebSocket>();
  private base64Helper: util.Base64Helper = new util.Base64Helper();
  private emit: (event: string, dataJson: string) => void;

  constructor(emit: (event: string, dataJson: string) => void) {
    this.emit = emit;
  }

  private detachSocket(ws: webSocket.WebSocket): void {
    try { ws.off('open'); } catch { /* ignore */ }
    try { ws.off('message'); } catch { /* ignore */ }
    try { ws.off('close'); } catch { /* ignore */ }
    try { ws.off('error'); } catch { /* ignore */ }
  }

  async connect(req: WsConnectReq): Promise<boolean> {
    if (!req.id || !req.url) return false;
    await this.close({ id: req.id });
    const existing = this.sockets.get(req.id);
    if (existing) {
      this.sockets.delete(req.id);
      this.detachSocket(existing);
      try { void existing.close({ code: 1000, reason: 'replaced' }); } catch { /* ignore */ }
    }

    const ws = webSocket.createWebSocket();
    this.sockets.set(req.id, ws);
    const id = req.id;

    ws.on('open', (err: BusinessError, value: Object) => {
      if (this.sockets.get(id) !== ws) return;
      if (err) {
        this.emit('ws:error', JSON.stringify({ id, message: err.message ?? String(err.code) }));
        return;
      }
      this.emit('ws:open', JSON.stringify({ id, info: value }));
    });
    ws.on('message', (err: BusinessError, value: string | ArrayBuffer) => {
      if (this.sockets.get(id) !== ws) return;
      if (err) {
        this.emit('ws:error', JSON.stringify({ id, message: err.message ?? String(err.code) }));
        return;
      }
      if (typeof value === 'string') {
        this.emit('ws:message', JSON.stringify({ id, data: value }));
      } else if (value instanceof ArrayBuffer) {
        try {
          const b64 = this.base64Helper.encodeToStringSync(new Uint8Array(value));
          this.emit('ws:message', JSON.stringify({ id, data: b64, isBinary: true }));
        } catch (encErr) {
          this.emit('ws:error', JSON.stringify({ id, message: String(encErr) }));
        }
      }
    });
    ws.on('close', (err: BusinessError, value: webSocket.CloseResult) => {
      if (this.sockets.get(id) !== ws) return;
      this.sockets.delete(id);
      this.detachSocket(ws);
      const code = value ? value.code : 1006;
      const reason = value ? value.reason : (err?.message ?? '');
      this.emit('ws:close', JSON.stringify({ id, code, reason }));
    });
    ws.on('error', (err: BusinessError) => {
      if (this.sockets.get(id) !== ws) return;
      this.emit('ws:error', JSON.stringify({ id, message: err?.message ?? String(err?.code ?? 'ws error') }));
    });

    try {
      const options: webSocket.WebSocketRequestOptions = {};
      if (req.headers) {
        options.header = req.headers as Object;
      }
      const ok = await ws.connect(req.url, options);
      if (!ok && this.sockets.get(id) === ws) {
        this.sockets.delete(id);
        this.detachSocket(ws);
        try { void ws.close({ code: 1006, reason: 'connect failed' }); } catch { /* ignore */ }
      }
      return ok;
    } catch (err) {
      const e = err as BusinessError;
      if (this.sockets.get(id) === ws) {
        this.sockets.delete(id);
        this.detachSocket(ws);
        try { void ws.close({ code: 1006, reason: 'connect error' }); } catch { /* ignore */ }
        this.emit('ws:error', JSON.stringify({ id, message: e?.message ?? String(err) }));
      }
      return false;
    }
  }

  async send(req: WsSendReq): Promise<boolean> {
    const ws = this.sockets.get(req.id);
    if (!ws) return false;
    try {
      if (req.isBase64) {
        const bytes = this.base64Helper.decodeSync(req.data.replace(/\s+/g, ''));
        const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        return await ws.send(ab);
      }
      return await ws.send(req.data);
    } catch (err) {
      const e = err as BusinessError;
      this.emit('ws:error', JSON.stringify({ id: req.id, message: e?.message ?? String(err) }));
      return false;
    }
  }

  async close(req: WsCloseReq): Promise<boolean> {
    const ws = this.sockets.get(req.id);
    if (!ws) return true;
    this.sockets.delete(req.id);
    this.detachSocket(ws);
    try {
      const closeOpts: webSocket.WebSocketCloseOptions = {
        code: req.code ?? 1000,
        reason: req.reason ?? 'client close',
      };
      await ws.close(closeOpts);
      return true;
    } catch {
      return false;
    }
  }

  destroy(): void {
    const ids: string[] = [];
    this.sockets.forEach((_v: webSocket.WebSocket, k: string) => ids.push(k));
    for (let i = 0; i < ids.length; i++) {
      void this.close({ id: ids[i] });
    }
  }
}
