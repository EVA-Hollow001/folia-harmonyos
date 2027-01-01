// 轻量局域网同步 HTTP 服务（0.0.0.0:18923）
// 供平板 ↔ 手机一键直传全量设置与纯前端模组包。
'use strict';

const http = require('http');
const os = require('os');
const zlib = require('zlib');
const { app, BrowserWindow } = require('electron');

const PORT = 18923;
const MAX_GUNZIP_BYTES = 160 * 1024 * 1024;
let server = null;
let lastPin = 'folia';
let quitHookRegistered = false;

function getLocalIps() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const info of (ifs[name] || [])) {
        if (info && info.family === 'IPv4' && !info.internal) {
          out.push(info.address);
        }
      }
    }
  } catch (_) {}
  return out;
}

function mainWindow() {
  const wins = BrowserWindow.getAllWindows().filter((w) => w && !w.isDestroyed());
  for (const w of wins) {
    try {
      const u = w.webContents.getURL() || '';
      if (u.includes('index.html') && !u.includes('remote=1')) return w;
    } catch (_) {}
  }
  return wins[0] || null;
}

function sendJson(res, status, obj) {
  if (!res || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Folia-Sync-Pin, X-Folia-Sync-Gzip',
    'Access-Control-Expose-Headers': 'X-Folia-Sync-Gzip',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(body);
}

function readBodyBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (err, buf) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(buf);
    };
    const timer = setTimeout(() => {
      req.destroy();
      finish(new Error('request body timeout'));
    }, 60000);
    req.on('data', (c) => {
      total += c.length;
      if (total > 128 * 1024 * 1024) {
        req.destroy();
        finish(new Error('payload too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks)));
    req.on('aborted', () => finish(new Error('request aborted')));
    req.on('close', () => {
      if (!req.complete) finish(new Error('connection closed'));
    });
    req.on('error', (err) => finish(err));
  });
}

async function exportSnapshot() {
  const win = mainWindow();
  let storage = {};
  if (win && !win.isDestroyed()) {
    try {
      storage = await win.webContents.executeJavaScript(`(function(){
        var out = {};
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf('folia_cloud_sync_cfg') !== 0) out[k] = localStorage.getItem(k);
        }
        return out;
      })()`, true);
    } catch (_) {}
  }
  let full = null;
  try {
    const sf = global.__ohosSystemFeatures;
    if (sf && typeof sf.handleAction === 'function') {
      full = await sf.handleAction('exportFullSyncData', { includeMods: true, includeDesktopMods: true, includeModsData: true });
    }
  } catch (_) {}
  return {
    schema: 'folia-cloud-sync/v2',
    exportedAt: new Date().toISOString(),
    sourcePlatform: 'openharmony-desktop',
    localStorage: storage,
    electronConfig: full && full.ok ? full.electronConfig : null,
    hwPrefs: full && full.ok ? full.hwPrefs : null,
    modSystem: full && full.ok ? full.modSystem : null,
    modsData: full && full.ok ? full.modsData : {},
    modsCatalog: full && full.ok && Array.isArray(full.modsCatalog) ? full.modsCatalog : [],
    modPackages: full && full.ok && Array.isArray(full.modPackages) ? full.modPackages : [],
    pureMods: full && full.ok && Array.isArray(full.pureMods) ? full.pureMods : [],
  };
}

async function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return { ok: false, error: 'invalid snapshot' };
  const win = mainWindow();
  let appliedKeys = 0;
  if (win && !win.isDestroyed() && snap.localStorage && typeof snap.localStorage === 'object') {
    const payload = JSON.stringify(snap.localStorage);
    try {
      appliedKeys = await win.webContents.executeJavaScript(`(function(map){
        var n = 0;
        var keys = Object.keys(map);
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          if (k.indexOf('folia_cloud_sync_cfg') === 0) continue;
          if (typeof map[k] === 'string') { try { localStorage.setItem(k, map[k]); n++; } catch (_) {} }
        }
        return n;
      })(${payload})`, true);
    } catch (_) {}
  }
  let importedMods = 0;
  let restoredDataFiles = 0;
  let missingModIds = [];
  try {
    const sf = global.__ohosSystemFeatures;
    if (sf && typeof sf.handleAction === 'function') {
      const r = await sf.handleAction('importFullSyncData', {
        electronConfig: snap.electronConfig || null,
        hwPrefs: snap.hwPrefs || null,
        modSystem: snap.modSystem || null,
        modsData: snap.modsData || null,
        modsCatalog: Array.isArray(snap.modsCatalog) ? snap.modsCatalog : [],
        modPackages: Array.isArray(snap.modPackages) ? snap.modPackages : [],
        pureMods: Array.isArray(snap.pureMods) ? snap.pureMods : [],
      });
      if (r && r.ok) {
        importedMods = r.importedMods || 0;
        restoredDataFiles = r.restoredDataFiles || 0;
        missingModIds = Array.isArray(r.missingModIds) ? r.missingModIds : [];
      }
    }
  } catch (_) {}
  return { ok: true, appliedKeys, importedMods, restoredDataFiles, missingModIds };
}

function getInfo() {
  return { ok: true, running: Boolean(server), port: PORT, ips: getLocalIps(), pin: lastPin };
}

function setPin(pin) {
  if (typeof pin === 'string' && pin.trim()) lastPin = pin.trim();
}

function start() {
  if (server) return getInfo();
  const handleRequest = async (req, res) => {
    if (req.method === 'OPTIONS') {
      sendJson(res, 200, { ok: true });
      return;
    }
    const url = (req.url || '').split('?')[0];
    if (url === '/folia-sync/ping') {
      sendJson(res, 200, { ok: true, app: 'Folia', platform: 'openharmony-desktop', version: '0.8.6', ips: getLocalIps() });
      return;
    }
    const pin = String(req.headers['x-folia-sync-pin'] || '').trim();
    if (lastPin && pin !== lastPin) {
      sendJson(res, 403, { ok: false, error: '配对口令不匹配' });
      return;
    }
    if (url === '/folia-sync/pull' && req.method === 'GET') {
      try {
        const isMobileScope = (req.url || '').includes('scope=mobile');
        let snap = null;
        if (isMobileScope) {
          const win = mainWindow();
          let storage = {};
          if (win && !win.isDestroyed()) {
            try {
              storage = await win.webContents.executeJavaScript(`(function(){
                var out = {};
                for (var i = 0; i < localStorage.length; i++) {
                  var k = localStorage.key(i);
                  if (k && k.indexOf('folia_cloud_sync_cfg') !== 0) out[k] = localStorage.getItem(k);
                }
                return out;
              })()`, true);
            } catch (_) {}
          }
          let pureMods = [];
          try {
            const sf = global.__ohosSystemFeatures;
            if (sf && typeof sf.handleAction === 'function') {
              const r = await sf.handleAction('exportPureModsBundle', { onlyEnabled: true });
              if (r && r.ok && Array.isArray(r.mods)) pureMods = r.mods;
            }
          } catch (_) {}
          snap = {
            schema: 'folia-cloud-sync/v1',
            exportedAt: new Date().toISOString(),
            sourcePlatform: 'openharmony-desktop',
            localStorage: storage,
            pureMods,
          };
        } else {
          snap = await exportSnapshot();
        }
        const wantGzip = String(req.headers['x-folia-sync-gzip'] || '') === '1';
        if (wantGzip) {
          const gz = await new Promise((resolve, reject) => {
            zlib.gzip(Buffer.from(JSON.stringify(snap), 'utf8'), (err, out) => {
              if (err) reject(err);
              else resolve(out);
            });
          });
          res.writeHead(200, {
            'Content-Type': 'application/gzip',
            'X-Folia-Sync-Gzip': '1',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'Content-Type, X-Folia-Sync-Pin, X-Folia-Sync-Gzip',
            'Access-Control-Expose-Headers': 'X-Folia-Sync-Gzip',
          });
          res.end(gz);
        } else {
          sendJson(res, 200, { ok: true, snapshot: snap });
        }
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
      return;
    }
    if (url === '/folia-sync/push' && req.method === 'POST') {
      try {
        const rawBuf = await readBodyBuffer(req);
        const isGzip = rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b;
        const rawText = isGzip
          ? (await new Promise((resolve, reject) => {
            zlib.gunzip(rawBuf, { maxOutputLength: MAX_GUNZIP_BYTES }, (err, out) => {
              if (err) reject(err);
              else resolve(out);
            });
          })).toString('utf8')
          : rawBuf.toString('utf8');
        const parsed = JSON.parse(rawText || '{}');
        const resApply = await applySnapshot(parsed.snapshot || parsed);
        sendJson(res, 200, resApply);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  };
  server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
    });
  });
  server.on('error', (err) => {
    console.warn('[ohos-lan-sync] listen err: ' + String((err && err.message) || err));
    if (server && !server.listening) {
      server = null;
    }
  });
  try {
    server.listen(PORT, '0.0.0.0', () => {
      console.info('[ohos-lan-sync] listening on 0.0.0.0:' + PORT + ' ips=' + getLocalIps().join(','));
    });
    if (!quitHookRegistered && app && typeof app.once === 'function') {
      quitHookRegistered = true;
      app.once('before-quit', () => {
        try { if (server) server.close(); } catch (_) {}
        server = null;
      });
    }
  } catch (e) {
    console.warn('[ohos-lan-sync] start err: ' + String(e));
  }
  return getInfo();
}

module.exports = { start, getInfo, setPin, exportSnapshot, applySnapshot };
