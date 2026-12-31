'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { WebSocketServer } = require('../vendor/ws/index.js');
const { PROTOCOL, OPEN, TcpFrameSocket } = require('./tcp-transport.cjs');
const { AuthoritativeRoom } = require('./authoritative-room.cjs');
const {
  TYPES,
  id,
  boundedText,
  sanitizeAvatar,
  sanitizeIdentity,
  validateEnvelope,
} = require('./protocol.cjs');
const { MAX_ROOM_BROADCAST_BYTES, inspectJsonPayload } = require('./payload-budget.cjs');

const MAX_ROOMS = 20;
const STALE_MEMBER_GRACE_MS = 10000;
const PENDING_ADMISSION_TIMEOUT_MS = 5000;

function normalizeIp(address) {
  const raw = String(address || '').trim();
  if (!raw) return 'unknown';
  if (raw.startsWith('::ffff:')) return raw.slice(7);
  return raw;
}

function isPrivateAddress(address) {
  const ip = normalizeIp(address).toLowerCase();
  if (!ip || ip === 'unknown') return false;
  if (ip === '::1' || ip === 'localhost') return true;
  if (/^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip) || /^169\.254\./.test(ip)) return true;
  const ipv4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return /^(?:fc|fd|fe8|fe9|fea|feb)/i.test(ip);
}

function generateSixDigitCode(existingCodes) {
  for (let i = 0; i < 100; i += 1) {
    const candidate = String(crypto.randomInt(100000, 1000000));
    if (!existingCodes.has(candidate)) return candidate;
  }
  throw new Error('FAILED_TO_ALLOCATE_CODE');
}

function parseAuthCodesSpec(spec, defaultNamePrefix = '房间') {
  const entries = [];
  const seen = new Set();
  const rawParts = String(spec || '').split(',').map((item) => item.trim()).filter(Boolean);
  for (const part of rawParts) {
    const colon = part.indexOf(':');
    const code = (colon >= 0 ? part.slice(0, colon) : part).trim();
    const label = (colon >= 0 ? part.slice(colon + 1) : '').trim();
    if (!/^\d{6}$/.test(code)) throw new Error(`INVALID_AUTH_CODE:${code}`);
    if (seen.has(code)) continue;
    seen.add(code);
    entries.push({
      code,
      name: boundedText(label || `${defaultNamePrefix} ${entries.length + 1}`, 64),
    });
  }
  return entries;
}

class MultiRoomService {
  constructor(options = {}) {
    this.host = String(options.host || '0.0.0.0');
    this.port = options.port == null ? 17861 : Number(options.port);
    this.baseName = boundedText(options.baseName || 'Folia 一起听', 64) || 'Folia 一起听';
    this.dataDir = options.dataDir ? path.resolve(options.dataDir) : '';
    this.stateFile = this.dataDir ? path.join(this.dataDir, 'state.json') : '';
    this.trustProxy = options.trustProxy === true;
    this.heartbeatTimeoutMs = Math.max(5000, Number(options.heartbeatTimeoutMs) || 40000);
    this.pendingAdmissionTimeoutMs = Math.max(1000, Number(options.pendingAdmissionTimeoutMs) || PENDING_ADMISSION_TIMEOUT_MS);
    this.staleMemberGraceMs = Math.max(500, Number(options.staleMemberGraceMs) || STALE_MEMBER_GRACE_MS);
    this.sweepIntervalMs = Math.max(500, Number(options.sweepIntervalMs) || 10000);
    this.wsPaths = new Set(
      (Array.isArray(options.wsPaths) ? options.wsPaths : String(options.wsPaths || '/together,/together-listen').split(','))
        .map((item) => {
          let p = String(item || '').trim();
          if (!p) return '';
          if (!p.startsWith('/')) p = `/${p}`;
          return p.length > 1 ? p.replace(/\/+$/, '') : p;
        })
        .filter(Boolean)
    );
    if (!this.wsPaths.size) this.wsPaths.add('/together');
    this.onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
    this.startedAt = Date.now();
    this.rooms = new Map();
    this.failedAuthorizations = new Map();
    this.server = null;
    this.httpServer = null;
    this.wss = null;
    this.sweepTimer = null;
    this.progressTimer = null;
    this.initRooms(options.authCodesSpec);
  }

  log(level, message, extra = null) {
    this.onLog(level, message, extra);
  }

  initRooms(authCodesSpec) {
    let persisted = null;
    if (this.stateFile && fs.existsSync(this.stateFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        if (parsed && Array.isArray(parsed.rooms) && parsed.rooms.length) persisted = parsed.rooms;
      } catch (error) {
        this.log('warn', `Failed to load state.json, reinitializing: ${error.message}`);
      }
    }

    if (persisted) {
      for (const item of persisted.slice(0, MAX_ROOMS)) {
        if (!item || !/^\d{6}$/.test(String(item.authorizationCode || ''))) continue;
        if (this.findRoomByCode(String(item.authorizationCode))) continue;
        this.createRoomEntry({
          id: boundedText(item.id, 64) || id(8),
          serverId: boundedText(item.serverId, 96) || id(16),
          name: boundedText(item.name, 64) || this.baseName,
          authorizationCode: String(item.authorizationCode),
          createdAt: Number(item.createdAt) || Date.now(),
        });
      }
    }

    if (!this.rooms.size) {
      const configured = parseAuthCodesSpec(authCodesSpec, '房间');
      if (configured.length) {
        for (const item of configured.slice(0, MAX_ROOMS)) {
          this.createRoomEntry({
            id: id(8),
            serverId: id(16),
            name: configured.length === 1 ? this.baseName : `${this.baseName} · ${item.name}`,
            authorizationCode: item.code,
            createdAt: Date.now(),
          });
        }
      } else {
        this.createRoomEntry({
          id: id(8),
          serverId: id(16),
          name: `${this.baseName} · 主房间`,
          authorizationCode: generateSixDigitCode(new Set()),
          createdAt: Date.now(),
        });
      }
      this.persistState();
    }
  }

  createRoomEntry({ id: roomId, serverId, name, authorizationCode, createdAt }) {
    const entry = {
      id: roomId,
      serverId,
      name,
      authorizationCode,
      createdAt,
      room: new AuthoritativeRoom({ serverId, name }),
      clients: new Map(),
      connections: new Set(),
      pendingAdmissions: new Set(),
      expressionTimers: new Map(),
      lastPairKey: '',
    };
    this.rooms.set(entry.id, entry);
    return entry;
  }

  persistState() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        rooms: [...this.rooms.values()].map((entry) => ({
          id: entry.id,
          serverId: entry.serverId,
          name: entry.name,
          authorizationCode: entry.authorizationCode,
          createdAt: entry.createdAt,
        })),
      }, null, 2);
      const tmpFile = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmpFile, payload, 'utf8');
      fs.renameSync(tmpFile, this.stateFile);
    } catch (error) {
      this.log('error', `Failed to persist state.json: ${error.message}`);
    }
  }

  primaryRoom() {
    return this.rooms.values().next().value || null;
  }

  totalMembers() {
    let total = 0;
    for (const entry of this.rooms.values()) total += entry.clients.size;
    return total;
  }

  statusPayload() {
    const primary = this.primaryRoom();
    return {
      service: 'mineradio-together',
      serverId: primary ? primary.serverId : '',
      name: primary ? primary.name : this.baseName,
      members: this.totalMembers(),
      maxMembers: 2,
      roomCount: this.rooms.size,
    };
  }

  advertisement() {
    const primary = this.primaryRoom();
    if (!primary) return null;
    return {
      serverId: primary.serverId,
      name: primary.name,
      port: this.port,
      members: primary.clients.size,
      sentAt: Date.now(),
    };
  }

  async start() {
    if (this.server) return this.address();
    this.httpServer = http.createServer((request, response) => {
      let url;
      try { url = new URL(request.url, 'http://localhost'); } catch (_) {
        response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        response.end('{"error":"BAD_REQUEST"}');
        return;
      }
      const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
      if (request.method === 'GET' && pathname === '/health') {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify({
          ok: true,
          service: 'mineradio-together',
          roomCount: this.rooms.size,
          activeMembers: this.totalMembers(),
          uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
        }));
        return;
      }
      if (request.method === 'GET' && (pathname === '/status' || pathname === '/together/status')) {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify(this.statusPayload()));
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      response.end('{"error":"NOT_FOUND"}');
    });

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 64 * 1024,
      perMessageDeflate: { threshold: 1024 },
    });

    this.httpServer.on('upgrade', (request, socket, head) => {
      let url;
      try { url = new URL(request.url, 'ws://localhost'); } catch (_) { socket.destroy(); return; }
      const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
      const upgradeHeader = String(request.headers.upgrade || '').toLowerCase();
      const connectionHeader = String(request.headers.connection || '').toLowerCase();
      const remoteIp = this.extractClientIp(request);

      if (Object.hasOwn(request.headers, 'origin')) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      if (pathname !== '/test' && pathname !== '/together/test' && !this.wsPaths.has(pathname)) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (upgradeHeader !== 'websocket' || !connectionHeader.includes('upgrade')) {
        socket.write('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nUpgrade: websocket\r\n\r\n');
        socket.destroy();
        return;
      }
      if (pathname === '/test' || pathname === '/together/test') {
        this.wss.handleUpgrade(request, socket, head, (ws) => {
          ws.send(JSON.stringify({ status: 'ok', websocket: true, service: 'mineradio-together' }), () => ws.close(1000, 'TEST_OK'));
        });
        return;
      }

      const auth = this.authorizeRequest(remoteIp, request.headers['x-mineradio-authorization']);
      if (auth.status !== 200) {
        this.log('warn', `WS auth rejected (${auth.status}) from ${remoteIp}`);
        socket.write(`HTTP/1.1 ${auth.status} ${auth.status === 429 ? 'Too Many Requests' : 'Unauthorized'}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n`);
        socket.destroy();
        return;
      }
      const entry = auth.room;
      const admission = this.checkAdmission(entry);
      if (!admission.ok) {
        socket.write('HTTP/1.1 503 Room Full\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        this.bindClient(entry, ws, { isWebSocket: true, remoteIp, tentativeReconnect: admission.tentative });
      });
    });

    this.server = net.createServer((socket) => this.routeSocket(socket));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    this.port = this.server.address().port;

    this.progressTimer = setInterval(() => {
      for (const entry of this.rooms.values()) {
        if (!entry.clients.size || !entry.room.state.playing) continue;
        entry.room.advanceClock();
        this.broadcastState(entry, '', 'server', false, true, TYPES.HEARTBEAT);
      }
    }, 1000);
    this.sweepTimer = setInterval(() => this.sweepAll(), this.sweepIntervalMs);
    if (typeof this.sweepTimer.unref === 'function') this.sweepTimer.unref();

    return this.address();
  }

  address() {
    return { port: this.port, host: this.host, roomCount: this.rooms.size };
  }

  extractClientIp(request) {
    const directIp = normalizeIp(request.socket && request.socket.remoteAddress);
    if (this.trustProxy && isPrivateAddress(directIp)) {
      const forwarded = String(request.headers['x-forwarded-for'] || '').trim();
      if (forwarded) {
        const first = forwarded.split(',')[0].trim();
        if (first) return normalizeIp(first);
      }
      const realIp = String(request.headers['x-real-ip'] || '').trim();
      if (realIp) return normalizeIp(realIp);
    }
    return directIp;
  }

  routeSocket(socket) {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);
    let buffer = Buffer.alloc(0);
    const timeout = setTimeout(() => socket.destroy(), 5000);
    const onData = (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      if (buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'GET ') {
        clearTimeout(timeout);
        socket.removeListener('data', onData);
        socket.pause();
        socket.unshift(buffer);
        this.httpServer.emit('connection', socket);
        socket.resume();
        return;
      }
      if (buffer.length > 8192) {
        clearTimeout(timeout);
        socket.end(`${PROTOCOL} 400 INVALID_HANDSHAKE\n`);
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) return;
      clearTimeout(timeout);
      socket.removeListener('data', onData);
      const line = buffer.subarray(0, newline).toString('utf8').replace(/\r$/, '');
      const remainder = buffer.subarray(newline + 1);
      this.acceptTcpSocket(socket, line, remainder);
    };
    socket.on('error', () => { clearTimeout(timeout); });
    socket.on('data', onData);
  }

  acceptTcpSocket(socket, line, remainder) {
    const remoteIp = normalizeIp(socket.remoteAddress);
    if (line === `${PROTOCOL} PROBE`) {
      socket.end(`${PROTOCOL} 200 OK ${JSON.stringify(this.statusPayload())}\n`);
      return;
    }
    const match = line.match(/^MINERADIO\/1 AUTH(?: (\d{6}))?$/);
    if (!match) {
      socket.end(`${PROTOCOL} 400 INVALID_HANDSHAKE\n`);
      return;
    }
    const auth = this.authorizeRequest(remoteIp, match[1]);
    if (auth.status !== 200) {
      this.log('warn', `TCP auth rejected (${auth.status}) from ${remoteIp}`);
      socket.end(`${PROTOCOL} ${auth.status} ${auth.status === 429 ? 'AUTHORIZATION_RATE_LIMIT' : 'AUTHORIZATION_FAILED'}\n`);
      return;
    }
    const entry = auth.room;
    const admission = this.checkAdmission(entry);
    if (!admission.ok) {
      socket.end(`${PROTOCOL} 503 ROOM_FULL\n`);
      return;
    }
    socket.write(`${PROTOCOL} 200 OK\n`);
    const peer = new TcpFrameSocket(socket, { open: true, initialData: remainder, maxPayload: 64 * 1024 });
    this.bindClient(entry, peer, { isWebSocket: false, remoteIp, tentativeReconnect: admission.tentative });
  }

  findRoomByCode(suppliedCode) {
    const suppliedBuffer = Buffer.from(String(suppliedCode || ''));
    let matched = null;
    for (const entry of this.rooms.values()) {
      const expectedBuffer = Buffer.from(entry.authorizationCode);
      if (suppliedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)) {
        matched = entry;
      }
    }
    return matched;
  }

  authorizeRequest(remoteIp, suppliedCode) {
    const now = Date.now();
    const failure = this.failedAuthorizations.get(remoteIp);
    if (failure && now - failure.startedAt > 60000) this.failedAuthorizations.delete(remoteIp);
    const matched = this.findRoomByCode(suppliedCode);
    if (!matched) {
      const previous = this.failedAuthorizations.get(remoteIp);
      const entry = !previous || now - previous.startedAt > 60000
        ? { startedAt: now, count: 0 }
        : previous;
      entry.count += 1;
      this.failedAuthorizations.set(remoteIp, entry);
      if (this.failedAuthorizations.size > 2048) {
        for (const [k, v] of this.failedAuthorizations.entries()) {
          if (now - v.startedAt > 60000) this.failedAuthorizations.delete(k);
        }
      }
      return { status: entry.count >= 8 ? 429 : 401, room: null };
    }
    this.failedAuthorizations.delete(remoteIp);
    return { status: 200, room: matched };
  }

  pruneRoom(entry, now = Date.now()) {
    for (const ws of [...entry.pendingAdmissions]) {
      if (now - (ws.__connectedAt || now) > this.pendingAdmissionTimeoutMs) {
        this.log('info', `[${entry.name}] terminating stalled pending connection`);
        try { ws.terminate(); } catch (_) { }
        entry.pendingAdmissions.delete(ws);
        entry.connections.delete(ws);
      }
    }
    for (const [ws, meta] of [...entry.clients.entries()]) {
      if (now - meta.lastSeenAt > this.heartbeatTimeoutMs) {
        this.log('info', `[${entry.name}] evicting zombie member ${meta.name} (${meta.senderId})`);
        try { ws.terminate(); } catch (_) { }
        this.cleanupMemberDisconnect(entry, ws, true);
      }
    }
  }

  sweepAll() {
    const now = Date.now();
    for (const entry of this.rooms.values()) {
      this.pruneRoom(entry, now);
      for (const ws of entry.clients.keys()) {
        if (ws.__isWebSocket && ws.readyState === OPEN && typeof ws.ping === 'function') {
          try { ws.ping(); } catch (_) { }
        }
      }
    }
  }

  checkAdmission(entry) {
    this.pruneRoom(entry);
    if (entry.connections.size < 2) return { ok: true, tentative: false };
    if (entry.clients.size < 2 && entry.pendingAdmissions.size < 2) return { ok: true, tentative: false };
    const now = Date.now();
    const hasStaleClient = [...entry.clients.values()].some((meta) => now - meta.lastSeenAt > this.staleMemberGraceMs);
    if (hasStaleClient && entry.pendingAdmissions.size < 1) {
      return { ok: true, tentative: true };
    }
    return { ok: false, tentative: false };
  }

  bindClient(entry, ws, { isWebSocket, remoteIp, tentativeReconnect }) {
    if (ws._socket) {
      ws._socket.setNoDelay(true);
      ws._socket.setKeepAlive(true, 15000);
    }
    ws.__isWebSocket = !!isWebSocket;
    ws.__connectedAt = Date.now();
    ws.__lastSeenAt = Date.now();
    ws.__replaced = false;
    ws.__tentative = !!tentativeReconnect;
    entry.connections.add(ws);
    entry.pendingAdmissions.add(ws);

    const admissionTimer = setTimeout(() => {
      if (!entry.pendingAdmissions.has(ws)) return;
      this.log('info', `[${entry.name}] admission HELLO timeout from ${remoteIp}`);
      try { ws.terminate(); } catch (_) { }
    }, this.pendingAdmissionTimeoutMs);
    if (typeof admissionTimer.unref === 'function') admissionTimer.unref();

    const meta = {
      senderId: '', name: '听众', avatar: 'default:signal', status: 'idle', latencyMs: 0,
      platform: 'none', uid: '', remoteIp,
      expression: null, lastExpressionAt: 0, joinedAt: Date.now(), lastSeenAt: Date.now(),
      rateStartedAt: Date.now(), rateCount: 0,
    };

    if (isWebSocket) {
      ws.on('pong', () => {
        const now = Date.now();
        ws.__lastSeenAt = now;
        meta.lastSeenAt = now;
      });
    }

    ws.on('error', () => { });

    ws.on('message', (data, isBinary) => {
      const now = Date.now();
      ws.__lastSeenAt = now;
      meta.lastSeenAt = now;
      if (isBinary || data.length > 64 * 1024) return ws.close(1009, 'MESSAGE_TOO_LARGE');
      if (now - meta.rateStartedAt > 10000) { meta.rateStartedAt = now; meta.rateCount = 0; }
      meta.rateCount += 1;
      if (meta.rateCount > 80) return ws.close(1008, 'RATE_LIMIT');

      let raw;
      try { raw = JSON.parse(data.toString('utf8')); } catch (_) { return this.sendError(entry, ws, 'INVALID_JSON'); }
      const checked = validateEnvelope(raw);
      if (!checked.ok) return this.sendError(entry, ws, checked.error);
      const message = checked.value;
      if (message.serverId && message.serverId !== entry.serverId) return this.sendError(entry, ws, 'SERVER_MISMATCH');

      if (!meta.senderId) {
        if (message.type !== TYPES.HELLO && message.type !== TYPES.JOIN_ROOM) {
          return this.sendError(entry, ws, 'HELLO_REQUIRED');
        }
        const existingEntry = [...entry.clients.entries()].find(([, item]) => item.senderId === message.senderId);
        if (!existingEntry && entry.clients.size >= 2) {
          this.sendError(entry, ws, 'ROOM_FULL', message.operationId);
          return ws.close(1013, 'ROOM_FULL');
        }
        const identity = sanitizeIdentity(message.payload);
        if (this.rejectSameAccount(entry, ws, message.senderId, identity, message.operationId)) return;

        clearTimeout(admissionTimer);
        entry.pendingAdmissions.delete(ws);

        const checkpoint = entry.room.checkpoint();
        const previousMeta = this.copyMeta(meta);
        const previousPairKey = entry.lastPairKey;

        Object.assign(meta, identity);
        meta.senderId = message.senderId;
        meta.name = String(message.payload.name || '听众').trim().slice(0, 48) || '听众';
        meta.avatar = sanitizeAvatar(message.payload.avatar);
        meta.lastSeenAt = now;

        let replacedOldSocket = null;
        let replacedOldMeta = null;
        if (existingEntry) {
          [replacedOldSocket, replacedOldMeta] = existingEntry;
          meta.joinedAt = replacedOldMeta.joinedAt;
          meta.status = replacedOldMeta.status;
          meta.latencyMs = replacedOldMeta.latencyMs;
          meta.expression = replacedOldMeta.expression;
          entry.clients.delete(replacedOldSocket);
          if (entry.expressionTimers.has(replacedOldSocket)) {
            clearTimeout(entry.expressionTimers.get(replacedOldSocket));
            entry.expressionTimers.delete(replacedOldSocket);
          }
          replacedOldSocket.__replaced = true;
        }

        entry.clients.set(ws, meta);
        const membership = this.updateMembers(entry);
        const pairReset = !existingEntry && this.resetForNewPair(entry, message.operationId || '', meta.senderId);
        const prepared = pairReset
          ? this.prepareStateBroadcast(entry, message.operationId || '', meta.senderId, false, false, 'SESSION_RESET')
          : membership.go
            ? this.prepareGoBroadcast(entry, message.operationId || '', meta.senderId)
            : this.prepareStateBroadcast(entry, message.operationId || '', meta.senderId, false, false, message.type);

        if (!prepared.ok) {
          entry.clients.delete(ws);
          if (replacedOldSocket && replacedOldMeta) {
            replacedOldSocket.__replaced = false;
            entry.clients.set(replacedOldSocket, replacedOldMeta);
          }
          this.restoreMeta(meta, previousMeta);
          entry.lastPairKey = previousPairKey;
          entry.room.restore(checkpoint);
          this.sendError(entry, ws, 'STATE_PAYLOAD_TOO_LARGE', message.operationId);
          return;
        }

        if (replacedOldSocket) {
          this.log('info', `[${entry.name}] replaced stale socket for ${meta.name} (${meta.senderId})`);
          try { replacedOldSocket.close(4001, 'REPLACED'); } catch (_) { }
          entry.connections.delete(replacedOldSocket);
        } else {
          this.log('info', `[${entry.name}] ${meta.name} joined (${entry.clients.size}/2) via ${isWebSocket ? 'WS' : 'TCP'} ${remoteIp}`);
        }
        if (meta.expression) this.scheduleExpressionExpiry(entry, ws, meta);
        this.broadcastPrepared(entry, prepared);
        return;
      }

      if (message.senderId !== meta.senderId) return this.sendError(entry, ws, 'SENDER_MISMATCH');
      if (message.type === TYPES.HEARTBEAT) {
        this.sendEnvelope(entry, ws, this.envelope(entry, TYPES.HEARTBEAT, message.operationId || '', {
          serverTimestamp: now,
          clientTimestamp: Number(message.payload.clientTimestamp) || 0,
        }));
        return;
      }
      if (message.type === TYPES.LEAVE_ROOM) return ws.close(1000, 'LEFT_ROOM');

      if (message.type === TYPES.PRESENCE) {
        const identity = message.payload.platform != null ? sanitizeIdentity(message.payload) : null;
        if (identity && this.rejectSameAccount(entry, ws, meta.senderId, identity, message.operationId)) return;
        const checkpoint = entry.room.checkpoint();
        const previousMeta = this.copyMeta(meta);
        if (identity) Object.assign(meta, identity);
        const allowed = new Set(['idle', 'loading', 'ready', 'playing', 'paused', 'seeking', 'switching', 'buffering', 'waiting', 'error']);
        const status = String(message.payload.status || '');
        if (status && allowed.has(status)) meta.status = status;
        if (message.payload.name != null) meta.name = String(message.payload.name || '听众').trim().slice(0, 48) || '听众';
        if (message.payload.avatar != null) meta.avatar = sanitizeAvatar(message.payload.avatar);
        if (Number.isFinite(Number(message.payload.latencyMs))) {
          meta.latencyMs = Math.max(0, Math.min(9999, Math.round(Number(message.payload.latencyMs))));
        }
        this.updateMembers(entry);
        const prepared = this.prepareStateBroadcast(entry, message.operationId, meta.senderId, false, false, TYPES.PRESENCE);
        if (!prepared.ok) {
          this.restoreMeta(meta, previousMeta);
          entry.room.restore(checkpoint);
          this.sendError(entry, ws, 'STATE_PAYLOAD_TOO_LARGE', message.operationId);
          return;
        }
        this.broadcastPrepared(entry, prepared);
        return;
      }

      if (message.type === TYPES.MESSAGE_SEND) {
        const normalizedText = String(message.payload.text || '').replace(/[\r\n\t]+/g, ' ').trim();
        if (Array.from(normalizedText).length > 50) return this.sendError(entry, ws, 'MESSAGE_TOO_LONG', message.operationId);
        if (!normalizedText) return this.sendError(entry, ws, 'EMPTY_MESSAGE', message.operationId);
        if (Buffer.byteLength(normalizedText, 'utf8') > 240) return this.sendError(entry, ws, 'MESSAGE_TOO_LONG', message.operationId);
        if (now - meta.lastExpressionAt < 1800) return this.sendError(entry, ws, 'MESSAGE_RATE_LIMIT', message.operationId);
        const checkpoint = entry.room.checkpoint();
        const previousMeta = this.copyMeta(meta);
        meta.lastExpressionAt = now;
        meta.expression = { text: normalizedText, time: now, expiresAt: now + 8000 };
        this.updateMembers(entry);
        const expression = this.prepareExpressionBroadcast(entry, meta, message.operationId);
        const state = this.prepareStateBroadcast(entry, message.operationId, meta.senderId, false, false, TYPES.MESSAGE_SEND);
        if (!expression.ok || !state.ok) {
          this.restoreMeta(meta, previousMeta);
          entry.room.restore(checkpoint);
          this.sendError(entry, ws, 'STATE_PAYLOAD_TOO_LARGE', message.operationId);
          return;
        }
        this.scheduleExpressionExpiry(entry, ws, meta);
        this.broadcastPrepared(entry, expression);
        this.broadcastPrepared(entry, state);
        return;
      }

      const checkpoint = entry.room.checkpoint();
      const result = entry.room.apply(message);
      if (result.error) return this.sendError(entry, ws, result.error, message.operationId);
      const prepared = result.go
        ? this.prepareGoBroadcast(entry, message.operationId, meta.senderId)
        : this.prepareStateBroadcast(entry, message.operationId, meta.senderId, result.duplicate, false, message.type);
      if (!prepared.ok) {
        entry.room.restore(checkpoint);
        this.sendError(entry, ws, 'STATE_PAYLOAD_TOO_LARGE', message.operationId);
        return;
      }
      this.broadcastPrepared(entry, prepared);
    });

    ws.on('close', () => {
      clearTimeout(admissionTimer);
      this.cleanupMemberDisconnect(entry, ws, false);
    });
  }

  cleanupMemberDisconnect(entry, ws, silentIfAlreadyGone) {
    entry.connections.delete(ws);
    entry.pendingAdmissions.delete(ws);
    if (entry.expressionTimers.has(ws)) {
      clearTimeout(entry.expressionTimers.get(ws));
      entry.expressionTimers.delete(ws);
    }
    if (ws.__replaced) return;
    const removed = entry.clients.get(ws);
    if (!entry.clients.delete(ws)) {
      if (!silentIfAlreadyGone) return;
      return;
    }
    this.log('info', `[${entry.name}] ${removed ? removed.name : 'member'} left (${entry.clients.size}/2)`);
    if (entry.clients.size === 0) {
      entry.lastPairKey = '';
      entry.room.resetToEmpty('', 'server');
      this.updateMembers(entry);
      return;
    }
    const membership = this.updateMembers(entry);
    if (membership.go) this.broadcastGo(entry, '', 'server');
    else this.broadcastState(entry, '', 'server', false, false, TYPES.PRESENCE);
  }

  rejectSameAccount(entry, ws, senderId, identity, operationId) {
    if (identity.platform === 'none' || !identity.uid) return false;
    const peers = [...entry.clients.entries()].filter(
      ([socket, member]) => socket !== ws && member.senderId !== senderId && member.platform === identity.platform && member.uid === identity.uid
    );
    if (!peers.length) return false;
    const sockets = [ws, ...peers.map(([socket]) => socket)];
    sockets.forEach((socket) => this.sendError(entry, socket, 'SAME_MUSIC_ACCOUNT', operationId));
    sockets.forEach((socket) => socket.close(4003, 'SAME_MUSIC_ACCOUNT'));
    return true;
  }

  updateMembers(entry) {
    return entry.room.setMembers([...entry.clients.values()]);
  }

  resetForNewPair(entry, operationId, senderId) {
    if (entry.clients.size !== 2) return false;
    const pairKey = [...entry.clients.values()].map((item) => item.senderId).sort().join('|');
    if (!pairKey || pairKey === entry.lastPairKey) return false;
    entry.lastPairKey = pairKey;
    entry.room.resetForNewPair(operationId, senderId);
    return true;
  }

  copyMeta(meta) {
    return {
      ...meta,
      expression: meta.expression ? { ...meta.expression } : null,
    };
  }

  restoreMeta(meta, snapshot) {
    for (const key of Object.keys(meta)) delete meta[key];
    Object.assign(meta, snapshot);
  }

  scheduleExpressionExpiry(entry, ws, meta) {
    if (entry.expressionTimers.has(ws)) clearTimeout(entry.expressionTimers.get(ws));
    if (!meta.expression) return;
    const expectedExpiry = meta.expression.expiresAt;
    const timer = setTimeout(() => {
      entry.expressionTimers.delete(ws);
      if (!meta.expression || meta.expression.expiresAt !== expectedExpiry) return;
      meta.expression = null;
      this.updateMembers(entry);
      this.broadcastState(entry, '', 'server', false, false, TYPES.MESSAGE_SEND);
    }, Math.max(0, expectedExpiry - Date.now()));
    if (typeof timer.unref === 'function') timer.unref();
    entry.expressionTimers.set(ws, timer);
  }

  sendError(entry, ws, code, operationId = '') {
    if (ws.readyState !== OPEN) return;
    this.sendEnvelope(entry, ws, this.envelope(entry, TYPES.ERROR, operationId, { code }));
  }

  envelope(entry, action, operationId, payload, source = 'remote') {
    const version = Number(entry.room.state.version) || 0;
    return {
      id: crypto.randomBytes(12).toString('base64url'),
      operationId: String(operationId || ''),
      senderId: 'server',
      serverId: entry.serverId,
      timestamp: Date.now(),
      version,
      stateVersion: version,
      action,
      type: action,
      source,
      payload: payload || {},
    };
  }

  sendEnvelope(entry, ws, envelope) {
    const prepared = inspectJsonPayload(envelope);
    if (!prepared.ok) return false;
    try {
      const accepted = ws.send(prepared.text, () => { });
      return accepted !== false;
    } catch (_) {
      return false;
    }
  }

  prepareStateBroadcast(entry, operationId = '', senderId = 'server', duplicate = false, progressSnapshot = false, causeAction = '') {
    const normalizedCause = String(causeAction || entry.room.state.lastAction || '');
    return inspectJsonPayload(this.envelope(entry, TYPES.ROOM_STATE, operationId, {
      state: entry.room.snapshot(),
      acceptedSenderId: senderId,
      action: normalizedCause,
      causeAction: normalizedCause,
      duplicate: !!duplicate,
      progressSnapshot: !!progressSnapshot,
    }), MAX_ROOM_BROADCAST_BYTES);
  }

  prepareGoBroadcast(entry, operationId = '', senderId = 'server') {
    const state = entry.room.snapshot();
    return inspectJsonPayload(this.envelope(entry, TYPES.GO, operationId, {
      state,
      acceptedSenderId: senderId,
      action: state.lastAction,
      transitionId: state.transition ? state.transition.id : '',
      playAt: state.playAt,
    }), MAX_ROOM_BROADCAST_BYTES);
  }

  prepareExpressionBroadcast(entry, meta, operationId = '') {
    if (!meta.expression) return { ok: false, code: 'EMPTY_EXPRESSION' };
    return inspectJsonPayload(this.envelope(entry, TYPES.MESSAGE_SEND, operationId, {
      userId: meta.senderId,
      text: meta.expression.text,
      time: meta.expression.time,
      expiresAt: meta.expression.expiresAt,
    }));
  }

  broadcastPrepared(entry, prepared) {
    for (const ws of entry.clients.keys()) {
      if (ws.readyState !== OPEN) continue;
      try { ws.send(prepared.text, () => { }); } catch (_) { }
    }
  }

  broadcastState(entry, operationId = '', senderId = 'server', duplicate = false, progressSnapshot = false, causeAction = '') {
    const prepared = this.prepareStateBroadcast(entry, operationId, senderId, duplicate, progressSnapshot, causeAction);
    if (!prepared.ok) return false;
    this.broadcastPrepared(entry, prepared);
    return true;
  }

  broadcastGo(entry, operationId = '', senderId = 'server') {
    const prepared = this.prepareGoBroadcast(entry, operationId, senderId);
    if (!prepared.ok) return false;
    this.broadcastPrepared(entry, prepared);
    return true;
  }

  // ---- Admin API helpers ----
  listRooms() {
    const now = Date.now();
    return [...this.rooms.values()].map((entry) => {
      const state = entry.room.state;
      const currentTrack = state.queue && state.currentIndex >= 0 ? state.queue[state.currentIndex] : null;
      return {
        id: entry.id,
        serverId: entry.serverId,
        name: entry.name,
        authorizationCode: entry.authorizationCode,
        createdAt: entry.createdAt,
        memberCount: entry.clients.size,
        maxMembers: 2,
        status: state.status,
        playing: state.playing,
        position: Math.round((Number(state.position) || 0) * 10) / 10,
        queueLength: state.queue.length,
        currentTrack: currentTrack ? {
          name: currentTrack.name,
          artist: currentTrack.artist,
          duration: currentTrack.duration,
        } : null,
        members: [...entry.clients.values()].map((meta) => ({
          senderId: meta.senderId,
          name: meta.name,
          status: meta.status,
          latencyMs: meta.latencyMs,
          remoteIp: meta.remoteIp,
          joinedAt: meta.joinedAt,
          lastSeenAgeMs: Math.max(0, now - meta.lastSeenAt),
        })),
      };
    });
  }

  addRoom({ name, code } = {}) {
    if (this.rooms.size >= MAX_ROOMS) throw new Error('ROOM_LIMIT_REACHED');
    const existingCodes = new Set([...this.rooms.values()].map((item) => item.authorizationCode));
    let authorizationCode = String(code || '').trim();
    if (authorizationCode) {
      if (!/^\d{6}$/.test(authorizationCode)) throw new Error('INVALID_AUTH_CODE');
      if (existingCodes.has(authorizationCode)) throw new Error('CODE_ALREADY_EXISTS');
    } else {
      authorizationCode = generateSixDigitCode(existingCodes);
    }
    const roomName = boundedText(name || `${this.baseName} · 房间 ${this.rooms.size + 1}`, 64) || `${this.baseName} · 房间`;
    const entry = this.createRoomEntry({
      id: id(8),
      serverId: id(16),
      name: roomName,
      authorizationCode,
      createdAt: Date.now(),
    });
    this.persistState();
    return this.listRooms().find((item) => item.id === entry.id);
  }

  disconnectRoomConnections(entry, reason = 'ROOM_CLOSED') {
    for (const timer of entry.expressionTimers.values()) clearTimeout(timer);
    entry.expressionTimers.clear();
    for (const ws of [...entry.connections]) {
      ws.__replaced = true;
      this.sendError(entry, ws, reason);
      try { ws.close(1001, reason); } catch (_) { }
    }
    entry.clients.clear();
    entry.connections.clear();
    entry.pendingAdmissions.clear();
    entry.lastPairKey = '';
  }

  rotateRoomCode(roomId) {
    const entry = this.rooms.get(String(roomId || ''));
    if (!entry) throw new Error('ROOM_NOT_FOUND');
    const existingCodes = new Set([...this.rooms.values()].filter((item) => item.id !== entry.id).map((item) => item.authorizationCode));
    const nextCode = generateSixDigitCode(existingCodes);
    this.disconnectRoomConnections(entry, 'ROOM_CLOSED');
    entry.authorizationCode = nextCode;
    entry.room.resetToEmpty('', 'server');
    this.updateMembers(entry);
    this.persistState();
    return this.listRooms().find((item) => item.id === entry.id);
  }

  resetRoom(roomId) {
    const entry = this.rooms.get(String(roomId || ''));
    if (!entry) throw new Error('ROOM_NOT_FOUND');
    this.disconnectRoomConnections(entry, 'ROOM_CLOSED');
    entry.room.resetToEmpty('', 'server');
    this.updateMembers(entry);
    return this.listRooms().find((item) => item.id === entry.id);
  }

  deleteRoom(roomId) {
    const entry = this.rooms.get(String(roomId || ''));
    if (!entry) throw new Error('ROOM_NOT_FOUND');
    if (this.rooms.size <= 1) throw new Error('CANNOT_DELETE_LAST_ROOM');
    this.disconnectRoomConnections(entry, 'ROOM_CLOSED');
    this.rooms.delete(entry.id);
    this.persistState();
    return true;
  }

  async stop(reason = 'SERVER_CLOSED') {
    if (this.progressTimer) clearInterval(this.progressTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.progressTimer = null;
    this.sweepTimer = null;
    for (const entry of this.rooms.values()) {
      this.disconnectRoomConnections(entry, reason);
    }
    this.failedAuthorizations.clear();
    if (this.server && this.wss) {
      await new Promise((resolve) => this.wss.close(() => this.server.close(resolve)));
    }
    this.wss = null;
    this.httpServer = null;
    this.server = null;
  }
}

module.exports = {
  MultiRoomService,
  normalizeIp,
  isPrivateAddress,
  generateSixDigitCode,
  parseAuthCodesSpec,
};
