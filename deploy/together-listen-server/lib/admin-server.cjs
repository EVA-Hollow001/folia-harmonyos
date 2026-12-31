'use strict';

const http = require('http');
const { isPrivateAddress, normalizeIp } = require('./multi-room-service.cjs');

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(payload));
}

function readJsonBody(request, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        reject(new Error('BODY_TOO_LARGE'));
        request.destroy();
      }
    });
    request.on('end', () => {
      if (!body.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(body)); } catch (_) { reject(new Error('INVALID_JSON')); }
    });
    request.on('error', reject);
  });
}

function renderAdminHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Folia 一起听 · 房间管理</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0c0e13;
      --card: #151923;
      --border: rgba(255,255,255,0.09);
      --text: #eef1f7;
      --muted: #98a2b3;
      --accent: #38d9a9;
      --danger: #f06565;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 16px 48px;
      background: radial-gradient(circle at top, #182235 0%, var(--bg) 45%);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
    }
    .wrap { max-width: 960px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 20px; }
    h1 { margin: 0; font-size: 22px; letter-spacing: 0.3px; }
    .sub { color: var(--muted); font-size: 13px; margin-top: 4px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .card {
      background: rgba(21,25,35,0.92);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
    }
    .stat-label { color: var(--muted); font-size: 12px; }
    .stat-value { font-size: 22px; font-weight: 700; margin-top: 6px; color: var(--accent); }
    .endpoints { display: grid; gap: 8px; margin-bottom: 20px; }
    .ep-row { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; padding: 8px 10px; background: rgba(255,255,255,0.03); border-radius: 10px; }
    .ep-row code { color: #d0f4e8; word-break: break-all; }
    .rooms { display: grid; gap: 14px; }
    .room-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 12px; }
    .room-title { font-size: 16px; font-weight: 600; }
    .badge { display: inline-block; padding: 3px 8px; border-radius: 999px; font-size: 12px; background: rgba(56,217,169,0.14); color: var(--accent); margin-left: 8px; }
    .code-box { display: inline-flex; align-items: center; gap: 8px; background: rgba(255,255,255,0.05); padding: 6px 10px; border-radius: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 15px; }
    .btn {
      appearance: none; border: 1px solid var(--border); background: rgba(255,255,255,0.06); color: var(--text);
      padding: 6px 11px; border-radius: 8px; cursor: pointer; font-size: 12px;
    }
    .btn:hover { background: rgba(255,255,255,0.12); }
    .btn.primary { background: rgba(56,217,169,0.16); border-color: rgba(56,217,169,0.4); color: #8af2d1; }
    .btn.danger { background: rgba(240,101,101,0.14); border-color: rgba(240,101,101,0.35); color: #ff9c9c; }
    .meta { color: var(--muted); font-size: 13px; margin: 8px 0; }
    .members { display: grid; gap: 6px; margin-top: 8px; }
    .member { display: flex; flex-wrap: wrap; justify-content: space-between; font-size: 13px; padding: 6px 10px; background: rgba(255,255,255,0.03); border-radius: 8px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 16px; }
    input {
      background: rgba(0,0,0,0.28); border: 1px solid var(--border); color: var(--text);
      border-radius: 8px; padding: 7px 10px; font-size: 13px; outline: none;
    }
    #toast { position: fixed; right: 16px; bottom: 16px; padding: 10px 14px; border-radius: 10px; background: #1d2636; border: 1px solid rgba(56,217,169,0.4); font-size: 13px; display: none; }
  </style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Folia 一起听 · 自建房间管理</h1>
      <div class="sub">仅限局域网 / Tailscale 私网访问 · 兼容 jiafee-together-listen 1.5.1</div>
    </div>
    <button class="btn" id="refreshBtn">刷新状态</button>
  </header>

  <section class="stats">
    <div class="card"><div class="stat-label">房间总数</div><div class="stat-value" id="statRooms">-</div></div>
    <div class="card"><div class="stat-label">在线成员</div><div class="stat-value" id="statMembers">-</div></div>
    <div class="card"><div class="stat-label">运行时长</div><div class="stat-value" id="statUptime">-</div></div>
  </section>

  <section class="card endpoints" id="endpoints"></section>

  <section class="rooms" id="rooms"></section>

  <section class="card toolbar">
    <input id="newRoomName" placeholder="新房间名称（可选）" maxlength="64" />
    <input id="newRoomCode" placeholder="自定义 6 位码（留空随机）" maxlength="6" inputmode="numeric" />
    <button class="btn primary" id="addRoomBtn">+ 新增房间</button>
  </section>
</div>
<div id="toast"></div>
<script>
const revealed = new Set();
const toastEl = document.getElementById('toast');
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.style.display = 'block';
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, 2200);
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制：' + text);
  } catch (_) {
    const t = document.createElement('textarea');
    t.value = text;
    document.body.appendChild(t);
    t.select();
    document.execCommand('copy');
    t.remove();
    toast('已复制：' + text);
  }
}
function fmtUptime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? h + 'h ' + m + 'm' : (m > 0 ? m + 'm ' + s + 's' : s + 's');
}
function esc(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
async function api(path, opts) {
  const r = await fetch(path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
  return data;
}
async function load() {
  try {
    const d = await api('/api/overview');
    document.getElementById('statRooms').textContent = d.rooms.length;
    document.getElementById('statMembers').textContent = d.activeMembers;
    document.getElementById('statUptime').textContent = fmtUptime(d.uptimeSec);
    const eps = [];
    if (d.endpoints.publicWss) eps.push(['公网 WSS', d.endpoints.publicWss]);
    if (d.endpoints.lanTcp) eps.push(['局域网 TCP', d.endpoints.lanTcp]);
    if (d.endpoints.tailscaleTcp) eps.push(['Tailscale TCP', d.endpoints.tailscaleTcp]);
    document.getElementById('endpoints').innerHTML = eps.map(([label, value]) =>
      '<div class="ep-row"><span><strong>' + esc(label) + '</strong>：<code>' + esc(value) + '</code></span>' +
      '<button class="btn" data-copy="' + esc(value) + '">复制</button></div>'
    ).join('');
    document.getElementById('rooms').innerHTML = d.rooms.map((r) => {
      const show = revealed.has(r.id);
      const track = r.currentTrack ? esc(r.currentTrack.name + (r.currentTrack.artist ? ' - ' + r.currentTrack.artist : '')) + ' (' + r.position + 's)' : '空闲';
      const membersHtml = r.members.length
        ? r.members.map((m) => '<div class="member"><span>' + esc(m.name) + ' · ' + esc(m.status) + '</span><span>' + m.latencyMs + 'ms · ' + esc(m.remoteIp) + ' · 心跳 ' + Math.round(m.lastSeenAgeMs/1000) + 's 前</span></div>').join('')
        : '<div class="meta">暂无在线成员</div>';
      return '<div class="card">' +
        '<div class="room-head">' +
          '<div><span class="room-title">' + esc(r.name) + '</span><span class="badge">' + r.memberCount + '/' + r.maxMembers + ' · ' + esc(r.status) + '</span></div>' +
          '<div class="code-box"><span>授权码：' + (show ? esc(r.authorizationCode) : '••••••') + '</span>' +
            '<button class="btn" data-toggle="' + esc(r.id) + '">' + (show ? '隐藏' : '显示') + '</button>' +
            '<button class="btn" data-copy="' + esc(r.authorizationCode) + '">复制</button>' +
          '</div>' +
        '</div>' +
        '<div class="meta">当前曲目：' + track + ' · 队列 ' + r.queueLength + ' 首</div>' +
        '<div class="members">' + membersHtml + '</div>' +
        '<div class="toolbar">' +
          '<button class="btn primary" data-rotate="' + esc(r.id) + '">刷新授权码并重置</button>' +
          '<button class="btn" data-reset="' + esc(r.id) + '">清空房间</button>' +
          (d.rooms.length > 1 ? '<button class="btn danger" data-del="' + esc(r.id) + '">删除</button>' : '') +
        '</div>' +
      '</div>';
    }).join('');
    document.querySelectorAll('[data-copy]').forEach((b) => b.onclick = () => copyText(b.dataset.copy));
    document.querySelectorAll('[data-toggle]').forEach((b) => b.onclick = () => {
      if (revealed.has(b.dataset.toggle)) revealed.delete(b.dataset.toggle); else revealed.add(b.dataset.toggle);
      load();
    });
    document.querySelectorAll('[data-rotate]').forEach((b) => b.onclick = async () => {
      if (!confirm('刷新授权码将断开当前房间成员并重置队列，确认吗？')) return;
      try {
        const res = await api('/api/rooms/' + encodeURIComponent(b.dataset.rotate) + '/rotate-code', { method: 'POST' });
        revealed.add(res.room.id);
        toast('新授权码：' + res.room.authorizationCode);
        load();
      } catch (e) { toast('失败：' + e.message); }
    });
    document.querySelectorAll('[data-reset]').forEach((b) => b.onclick = async () => {
      try {
        await api('/api/rooms/' + encodeURIComponent(b.dataset.reset) + '/reset', { method: 'POST' });
        toast('房间已清空');
        load();
      } catch (e) { toast('失败：' + e.message); }
    });
    document.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
      if (!confirm('确认删除该房间？')) return;
      try {
        await api('/api/rooms/' + encodeURIComponent(b.dataset.del), { method: 'DELETE' });
        toast('房间已删除');
        load();
      } catch (e) { toast('失败：' + e.message); }
    });
  } catch (e) {
    toast('加载失败：' + e.message);
  }
}
document.getElementById('refreshBtn').onclick = load;
document.getElementById('addRoomBtn').onclick = async () => {
  const name = document.getElementById('newRoomName').value.trim();
  const code = document.getElementById('newRoomCode').value.trim();
  try {
    const res = await api('/api/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, code }),
    });
    document.getElementById('newRoomName').value = '';
    document.getElementById('newRoomCode').value = '';
    revealed.add(res.room.id);
    toast('已创建房间，授权码：' + res.room.authorizationCode);
    load();
  } catch (e) { toast('创建失败：' + e.message); }
};
load();
setInterval(load, 5000);
</script>
</body>
</html>`;
}

class AdminServer {
  constructor({ service, host = '0.0.0.0', port = 17863, allowPrivateOnly = true, endpoints = {}, onLog = () => {} }) {
    this.service = service;
    this.host = host;
    this.port = Number(port) || 17863;
    this.allowPrivateOnly = allowPrivateOnly !== false;
    this.endpoints = endpoints;
    this.onLog = onLog;
    this.server = null;
  }

  async start() {
    if (this.server) return this.address();
    this.server = http.createServer(async (request, response) => {
      const remoteIp = normalizeIp(request.socket && request.socket.remoteAddress);
      if (this.allowPrivateOnly && !isPrivateAddress(remoteIp)) {
        this.onLog('warn', `Admin access blocked from non-private IP: ${remoteIp}`);
        sendJson(response, 403, { error: 'PRIVATE_NETWORK_ONLY' });
        return;
      }

      let url;
      try { url = new URL(request.url, 'http://localhost'); } catch (_) {
        sendJson(response, 400, { error: 'BAD_REQUEST' });
        return;
      }
      const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;

      try {
        if (request.method === 'GET' && pathname === '/health') {
          sendJson(response, 200, { ok: true, service: 'together-listen-admin' });
          return;
        }
        if (request.method === 'GET' && pathname === '/') {
          response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          response.end(renderAdminHtml());
          return;
        }
        if (request.method === 'GET' && pathname === '/api/overview') {
          sendJson(response, 200, {
            ok: true,
            uptimeSec: Math.floor((Date.now() - this.service.startedAt) / 1000),
            activeMembers: this.service.totalMembers(),
            endpoints: this.endpoints,
            rooms: this.service.listRooms(),
          });
          return;
        }
        if (request.method === 'POST' && pathname === '/api/rooms') {
          const body = await readJsonBody(request);
          const room = this.service.addRoom({ name: body.name, code: body.code });
          sendJson(response, 201, { ok: true, room });
          return;
        }
        const rotateMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/rotate-code$/);
        if (request.method === 'POST' && rotateMatch) {
          const room = this.service.rotateRoomCode(decodeURIComponent(rotateMatch[1]));
          sendJson(response, 200, { ok: true, room });
          return;
        }
        const resetMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/reset$/);
        if (request.method === 'POST' && resetMatch) {
          const room = this.service.resetRoom(decodeURIComponent(resetMatch[1]));
          sendJson(response, 200, { ok: true, room });
          return;
        }
        const delMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
        if (request.method === 'DELETE' && delMatch) {
          this.service.deleteRoom(decodeURIComponent(delMatch[1]));
          sendJson(response, 200, { ok: true });
          return;
        }
        sendJson(response, 404, { error: 'NOT_FOUND' });
      } catch (error) {
        const map = {
          ROOM_NOT_FOUND: 404,
          ROOM_LIMIT_REACHED: 400,
          INVALID_AUTH_CODE: 400,
          CODE_ALREADY_EXISTS: 409,
          CANNOT_DELETE_LAST_ROOM: 400,
          INVALID_JSON: 400,
          BODY_TOO_LARGE: 413,
        };
        sendJson(response, map[error.message] || 500, { error: error.message || 'INTERNAL_ERROR' });
      }
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    this.port = this.server.address().port;
    return this.address();
  }

  address() {
    return { port: this.port, host: this.host };
  }

  async stop() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
  }
}

module.exports = { AdminServer };
