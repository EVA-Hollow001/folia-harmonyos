'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { WebSocket } = require('../vendor/ws/index.js');
const { connectTcp, probeTcp } = require('../lib/tcp-transport.cjs');
const { TYPES, id } = require('../lib/protocol.cjs');
const { MultiRoomService } = require('../lib/multi-room-service.cjs');
const { AdminServer } = require('../lib/admin-server.cjs');

const MOD_MANAGER_PATH = 'C:\\Users\\34045\\Documents\\Trae-CN\\temp_20261229_01\\backup_before_v13\\files\\mods\\jiafee-together-listen\\lib\\manager.cjs';
const hasRealManager = fs.existsSync(MOD_MANAGER_PATH);
const RealManager = hasRealManager ? require(MOD_MANAGER_PATH).TogetherListenManager : null;

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'folia-together-test-'));
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(body || '{}') }); }
        catch (err) { reject(new Error(`Invalid JSON (${res.statusCode}): ${body}`)); }
      });
    }).on('error', reject);
  });
}

function httpRequestJson(url, method, payload = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const body = payload != null ? JSON.stringify(payload) : '';
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method,
      headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {},
    }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(out || '{}') }); }
        catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function rawWsUpgrade(url, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: 3000 });
    let done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    ws.once('open', () => { finish({ ok: true, ws }); });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      finish({ ok: false, statusCode: res.statusCode });
    });
    ws.once('error', (error) => finish({ ok: false, error: error.message }));
  });
}

class RawClient {
  constructor(urlOrPort, { transport, code, senderId, name }) {
    this.transport = transport;
    this.target = urlOrPort;
    this.code = code;
    this.senderId = senderId;
    this.name = name;
    this.socket = null;
    this.events = [];
    this.state = null;
    this.waiters = [];
  }

  async connect() {
    this.socket = this.transport === 'tcp'
      ? connectTcp({ host: '127.0.0.1', port: this.target, authorizationCode: this.code })
      : new WebSocket(this.target, { headers: { 'x-mineradio-authorization': this.code }, handshakeTimeout: 3000 });
    await new Promise((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('handshake-error', (e) => reject(new Error(`HANDSHAKE_${e.statusCode}_${e.code}`)));
      this.socket.once('unexpected-response', (_req, res) => { res.resume(); reject(new Error(`HTTP_${res.statusCode}`)); });
      this.socket.once('error', reject);
    });
    this.socket.on('message', (buf) => {
      const msg = JSON.parse(buf.toString('utf8'));
      if ((msg.type === TYPES.ROOM_STATE || msg.type === TYPES.GO) && msg.payload?.state) {
        this.state = msg.payload.state;
      }
      this.events.push(msg);
      for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
        const w = this.waiters[i];
        if (w.predicate(msg)) {
          this.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });
    this.send(TYPES.HELLO, { name: this.name, avatar: 'default:signal', platform: 'none', uid: '' });
    await this.waitFor((m) => m.type === TYPES.ROOM_STATE && m.payload?.state?.members?.some((x) => x.senderId === this.senderId));
  }

  send(action, payload = {}, source = 'local', operationId = id(12)) {
    const version = this.state ? Number(this.state.version) || 0 : 0;
    const envelope = {
      id: id(10),
      operationId,
      serverId: this.state ? this.state.serverId : '',
      senderId: this.senderId,
      timestamp: Date.now(),
      version,
      stateVersion: version,
      action,
      type: action,
      source,
      payload,
    };
    this.socket.send(JSON.stringify(envelope));
    return operationId;
  }

  waitFor(predicate, timeoutMs = 4000) {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WAIT_TIMEOUT')), timeoutMs);
      this.waiters.push({ predicate, resolve, timer });
    });
  }

  close() {
    return new Promise((resolve) => {
      if (!this.socket || this.socket.readyState >= 2) { resolve(); return; }
      this.socket.once('close', resolve);
      this.socket.close(1000, 'DONE');
    });
  }
}

test('HTTP endpoints, WS /test, Origin rejection, auth 401 & 429 rate limit', async (t) => {
  const dataDir = createTempDir();
  const service = new MultiRoomService({
    host: '127.0.0.1',
    port: 0,
    baseName: 'TestServer',
    dataDir,
    authCodesSpec: '112233:主房,445566:副房',
    trustProxy: true,
    heartbeatTimeoutMs: 5000,
    sweepIntervalMs: 500,
  });
  const addr = await service.start();
  t.after(async () => {
    await service.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const health = await httpGetJson(`http://127.0.0.1:${addr.port}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.roomCount, 2);

  for (const statusPath of ['/status', '/together/status']) {
    const st = await httpGetJson(`http://127.0.0.1:${addr.port}${statusPath}`);
    assert.equal(st.status, 200);
    assert.equal(st.json.service, 'mineradio-together');
    assert.equal(st.json.maxMembers, 2);
    assert.equal(st.json.authorizationCode, undefined);
  }

  const probe = await probeTcp({ host: '127.0.0.1', port: addr.port });
  assert.equal(probe.service, 'mineradio-together');
  assert.equal(probe.members, 0);

  // /together/test WS echo
  const testWs = await rawWsUpgrade(`ws://127.0.0.1:${addr.port}/together/test`);
  assert.equal(testWs.ok, true);
  const testMsg = await new Promise((resolve) => testWs.ws.once('message', (d) => resolve(JSON.parse(d.toString('utf8')))));
  assert.equal(testMsg.status, 'ok');
  assert.equal(testMsg.websocket, true);

  // Origin header rejected 403
  const originRes = await rawWsUpgrade(`ws://127.0.0.1:${addr.port}/together`, {
    origin: 'https://evil.example',
    'x-mineradio-authorization': '112233',
  });
  assert.equal(originRes.ok, false);
  assert.equal(originRes.statusCode, 403);

  // Wrong code triggers 401 then 429 on 8th failure for distinct proxied IP
  for (let i = 1; i <= 7; i += 1) {
    const res = await rawWsUpgrade(`ws://127.0.0.1:${addr.port}/together`, {
      'x-forwarded-for': '203.0.113.99',
      'x-mineradio-authorization': '000000',
    });
    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 401);
  }
  const eighth = await rawWsUpgrade(`ws://127.0.0.1:${addr.port}/together`, {
    'x-forwarded-for': '203.0.113.99',
    'x-mineradio-authorization': '000000',
  });
  assert.equal(eighth.ok, false);
  assert.equal(eighth.statusCode, 429);

  // Different IP is unaffected
  const otherIp = await rawWsUpgrade(`ws://127.0.0.1:${addr.port}/together`, {
    'x-forwarded-for': '203.0.113.100',
    'x-mineradio-authorization': '112233',
  });
  assert.equal(otherIp.ok, true);
  otherIp.ws.close(1000);
});

test('Multi-room isolation, dual READY/GO sync, MESSAGE_SEND, and auto reset on empty', async (t) => {
  const dataDir = createTempDir();
  const service = new MultiRoomService({
    host: '127.0.0.1',
    port: 0,
    baseName: 'SyncTest',
    dataDir,
    authCodesSpec: '223344:RoomA,556677:RoomB',
  });
  const addr = await service.start();
  t.after(async () => {
    await service.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const a1 = new RawClient(`ws://127.0.0.1:${addr.port}/together`, { transport: 'ws', code: '223344', senderId: 'dev-a1', name: 'Alice' });
  const a2 = new RawClient(addr.port, { transport: 'tcp', code: '223344', senderId: 'dev-a2', name: 'Bob' });
  const b1 = new RawClient(`ws://127.0.0.1:${addr.port}/together`, { transport: 'ws', code: '556677', senderId: 'dev-b1', name: 'Carol' });

  await a1.connect();
  await a2.connect();
  await b1.connect();

  // Isolation check
  await a1.waitFor((m) => m.type === TYPES.ROOM_STATE && m.payload?.state?.members?.length === 2 && m.payload?.causeAction === 'SESSION_RESET');
  assert.equal(b1.state.members.length, 1);
  assert.equal(b1.state.members[0].senderId, 'dev-b1');

  // Add track + NEXT -> dual READY -> GO
  const track = { trackId: 'netease:10001', provider: 'netease', providerId: '10001', name: 'Test Song', artist: 'Tester', duration: 180 };
  a1.send(TYPES.QUEUE_ADD, { track, index: 0 });
  await a2.waitFor((m) => m.type === TYPES.ROOM_STATE && m.payload?.state?.queue?.length === 1);

  const nextOpId = a1.send(TYPES.NEXT, { targetTrackId: track.trackId, playing: true });
  await a1.waitFor((m) => m.type === TYPES.ROOM_STATE && m.payload?.state?.transition?.id === nextOpId);
  await a2.waitFor((m) => m.type === TYPES.ROOM_STATE && m.payload?.state?.transition?.id === nextOpId);

  a1.send(TYPES.READY, { phase: 'loaded', transitionId: nextOpId, targetTrackId: track.trackId });
  a2.send(TYPES.READY, { phase: 'loaded', transitionId: nextOpId, targetTrackId: track.trackId });

  const go1 = await a1.waitFor((m) => m.type === TYPES.GO && m.payload?.transitionId === nextOpId);
  const go2 = await a2.waitFor((m) => m.type === TYPES.GO && m.payload?.transitionId === nextOpId);
  assert.equal(go1.payload.state.playing, true);
  assert.equal(go2.payload.state.currentTrackId, track.trackId);

  // PLAY / PAUSE / SEEK / MESSAGE_SEND
  a2.send(TYPES.SEEK, { trackId: track.trackId, position: 42.5 });
  await a1.waitFor((m) => m.type === TYPES.ROOM_STATE && Math.abs((m.payload?.state?.position || 0) - 42.5) < 0.2);

  a1.send(TYPES.PAUSE, { trackId: track.trackId, position: 42.5 });
  await a2.waitFor((m) => m.type === TYPES.ROOM_STATE && m.payload?.state?.playing === false);

  a1.send(TYPES.PLAY, { trackId: track.trackId, position: 42.5 });
  await a2.waitFor((m) => m.type === TYPES.ROOM_STATE && m.payload?.state?.playing === true);

  a1.send(TYPES.MESSAGE_SEND, { text: '好听！', time: Date.now() });
  const msg = await a2.waitFor((m) => m.type === TYPES.MESSAGE_SEND && m.payload?.text === '好听！');
  assert.equal(msg.payload.userId, 'dev-a1');

  // Empty room auto-reset
  await a1.close();
  await a2.close();
  await new Promise((r) => setTimeout(r, 120));
  const rooms = service.listRooms();
  const roomA = rooms.find((r) => r.authorizationCode === '223344');
  assert.equal(roomA.memberCount, 0);
  assert.equal(roomA.queueLength, 0);
  assert.equal(roomA.playing, false);
  assert.equal(roomA.status, 'idle');

  await b1.close();
});

test('Same senderId reconnect replaces stale socket, zombie heartbeat eviction works', async (t) => {
  const dataDir = createTempDir();
  const service = new MultiRoomService({
    host: '127.0.0.1',
    port: 0,
    baseName: 'ZombieTest',
    dataDir,
    authCodesSpec: '778899:Main',
    heartbeatTimeoutMs: 5000,
    staleMemberGraceMs: 500,
    sweepIntervalMs: 500,
  });
  const addr = await service.start();
  t.after(async () => {
    await service.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const c1 = new RawClient(`ws://127.0.0.1:${addr.port}/together`, { transport: 'ws', code: '778899', senderId: 'same-dev-1', name: 'Alice' });
  const c2 = new RawClient(`ws://127.0.0.1:${addr.port}/together`, { transport: 'ws', code: '778899', senderId: 'same-dev-2', name: 'Bob' });
  await c1.connect();
  await c2.connect();
  await c1.waitFor((m) => m.type === TYPES.ROOM_STATE && m.payload?.state?.members?.length === 2);
  const epochBefore = c1.state.sessionEpoch;

  // Age c1 lastSeenAt beyond staleMemberGraceMs so reconnect slot opens even at 2/2
  const roomEntry = service.primaryRoom();
  for (const [ws, meta] of roomEntry.clients.entries()) {
    if (meta.senderId === 'same-dev-1') {
      meta.lastSeenAt = Date.now() - 2000;
      ws.__lastSeenAt = meta.lastSeenAt;
    }
  }

  // Same senderId reconnects cleanly without triggering SESSION_RESET
  const c1Re = new RawClient(`ws://127.0.0.1:${addr.port}/together`, { transport: 'ws', code: '778899', senderId: 'same-dev-1', name: 'Alice' });
  await c1Re.connect();
  assert.equal(c1Re.state.sessionEpoch, epochBefore);
  assert.equal(c1Re.state.members.length, 2);

  // Evict both clients when heartbeat exceeds timeout
  for (const [, meta] of roomEntry.clients.entries()) {
    meta.lastSeenAt = Date.now() - 10000;
  }
  service.sweepAll();
  assert.equal(service.totalMembers(), 0);
  await c1Re.close();
  await c2.close();
});

test('Admin server CRUD lifecycle (overview, add, rotate-code, reset, delete)', async (t) => {
  const dataDir = createTempDir();
  const service = new MultiRoomService({
    host: '127.0.0.1',
    port: 0,
    baseName: 'AdminTest',
    dataDir,
    authCodesSpec: '135790:主房间',
  });
  await service.start();
  const admin = new AdminServer({
    service,
    host: '127.0.0.1',
    port: 0,
    allowPrivateOnly: true,
    endpoints: { publicWss: 'wss://example.test:18080/together', lanTcp: '192.168.1.2:17861' },
  });
  const adminAddr = await admin.start();
  t.after(async () => {
    await admin.stop();
    await service.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${adminAddr.port}`;
  const ov = await httpGetJson(`${base}/api/overview`);
  assert.equal(ov.status, 200);
  assert.equal(ov.json.rooms.length, 1);

  const created = await httpRequestJson(`${base}/api/rooms`, 'POST', { name: '测试包厢', code: '246810' });
  assert.equal(created.status, 201);
  assert.equal(created.json.room.authorizationCode, '246810');

  const rotated = await httpRequestJson(`${base}/api/rooms/${created.json.room.id}/rotate-code`, 'POST');
  assert.equal(rotated.status, 200);
  assert.match(rotated.json.room.authorizationCode, /^\d{6}$/);
  assert.notEqual(rotated.json.room.authorizationCode, '246810');

  const reset = await httpRequestJson(`${base}/api/rooms/${created.json.room.id}/reset`, 'POST');
  assert.equal(reset.status, 200);

  const deleted = await httpRequestJson(`${base}/api/rooms/${created.json.room.id}`, 'DELETE');
  assert.equal(deleted.status, 200);

  const delLast = await httpRequestJson(`${base}/api/rooms/${ov.json.rooms[0].id}`, 'DELETE');
  assert.equal(delLast.status, 400);
});

test('Real jiafee-together-listen TogetherListenManager E2E compatibility', { skip: !hasRealManager }, async (t) => {
  const dataDir = createTempDir();
  const service = new MultiRoomService({
    host: '127.0.0.1',
    port: 0,
    baseName: 'RealModTest',
    dataDir,
    authCodesSpec: '908070:主房间',
  });
  const addr = await service.start();
  const m1 = new RealManager({ persisted: { clientId: 'real-m1', profile: { name: 'Pad', avatar: 'default:signal' } }, persist: async () => {} });
  const m2 = new RealManager({ persisted: { clientId: 'real-m2', profile: { name: 'PC', avatar: 'default:rose' } }, persist: async () => {} });
  t.after(async () => {
    await m1.close();
    await m2.close();
    await service.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const wsUrl = `ws://127.0.0.1:${addr.port}/together`;
  const diag = await m1.diagnose(wsUrl, { authorizationCode: '908070' });
  assert.equal(diag.dns.ok, true);
  assert.equal(diag.tcp.ok, true);
  assert.equal(diag.protocol.ok, true);

  await m1.connect(wsUrl, { authorizationCode: '908070' });
  await m2.connect(`127.0.0.1:${addr.port}`, { authorizationCode: '908070' });
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(m1.roomState.members.length, 2);
  assert.equal(m2.roomState.members.length, 2);

  await m1.leave();
  await m2.leave();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(service.totalMembers(), 0);
});
