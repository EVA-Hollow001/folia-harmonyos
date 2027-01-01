// 马良 X 引擎硬件超清服务：本地回环 HTTP 接口，主进程下载低清封面后用 XEngine GPU 超分放大。
'use strict';

const http = require('http');
const crypto = require('crypto');
const { app, nativeImage, net } = require('electron');

const SR_PORT_CANDIDATES = [19761, 19762, 19763, 19764, 19765, 19766];
const SR_TOKEN = crypto.randomBytes(16).toString('hex');

function isAllowedSrOrigin(origin) {
  if (origin === undefined || origin === null || origin === '') return true;
  if (origin === 'null' || origin === 'https://folia.local') return true;
  return /^http:\/\/127\.0\.0\.1(:\d{1,5})?$/.test(String(origin));
}

function hasValidSrToken(req, u) {
  const provided = String((req.headers && req.headers['x-folia-sr-token']) || (u && u.searchParams && u.searchParams.get('token')) || '');
  if (!provided) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(SR_TOKEN, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function isBlockedIpv4(a, b) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isBlockedSsrfUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl.trim())) return true;
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch (_) { return true; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::' || host === '0.0.0.0') {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]), b = Number(v4[2]), c = Number(v4[3]), d = Number(v4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    return isBlockedIpv4(a, b);
  }
  const mappedV4 = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(host);
  if (mappedV4) {
    return isBlockedIpv4(Number(mappedV4[1]), Number(mappedV4[2]));
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    return isBlockedIpv4((hi >> 8) & 0xff, hi & 0xff);
  }
  if (/^(fc|fd|fe[89ab])[0-9a-f]{0,2}:/i.test(host)) return true;
  return false;
}
let xeg = null;
let extensions = '';
let cache = new Map();
const inFlightUpscale = new Map();
const MAX_CACHE = 32;
let loadError = null;

let hwCapsBridge = null;
let hwCapsTried = false;
let cachedHwCaps = null;

function loadHwCapsBridge() {
  if (hwCapsBridge || hwCapsTried) return hwCapsBridge;
  hwCapsTried = true;
  try {
    const m = { exports: {} };
    process.dlopen(m, '/data/storage/el1/bundle/libs/arm64/libhwcaps_bridge.so');
    hwCapsBridge = m.exports;
    console.info('[ohos-gpu] [HW-CAPS] libhwcaps_bridge loaded OK');
  } catch (e) {
    console.warn('[ohos-gpu] [HW-CAPS] load fail: ' + String((e && e.message) || e));
  }
  return hwCapsBridge;
}

function probeHwCaps(force) {
  if (cachedHwCaps && !force) return cachedHwCaps;
  try {
    const b = loadHwCapsBridge();
    if (!b) return { ok: false, error: 'hwcaps bridge not loaded' };
    cachedHwCaps = JSON.parse(b.probeAll());
    console.info('[ohos-gpu] [HW-CAPS] NPU NNRT: ' + JSON.stringify(cachedHwCaps.nnrt || {}));
    const audio = cachedHwCaps.audio || {};
    const directPcm = (audio.pcmMatrix || []).filter(r => r.directMode === 2 || r.isDirect26 === 1).map(r => r.rate + 'Hz/' + r.fmt);
    const offload = (audio.pcmMatrix || []).filter(r => r.offload === 1).map(r => r.rate + 'Hz/' + r.fmt);
    console.info('[ohos-gpu] [HW-CAPS] Audio directPcm=' + JSON.stringify(directPcm) + ' offload=' + JSON.stringify(offload) + ' encodedDirect=' + JSON.stringify(audio.encodedDirect || []));
    return cachedHwCaps;
  } catch (e) {
    console.warn('[ohos-gpu] [HW-CAPS] probe err: ' + String((e && e.message) || e));
    return { ok: false, error: String(e) };
  }
}

function loadBridge() {
  if (xeg || loadError) return xeg;
  const candidates = [
    '/data/storage/el1/bundle/libs/arm64/libxengine_bridge.so',
    (() => { try { return require('path').join(process.resourcesPath, '..', 'libs', 'arm64', 'libxengine_bridge.so'); } catch { return ''; } })(),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const m = { exports: {} };
      process.dlopen(m, p);
      xeg = m.exports;
      try { extensions = String(xeg.probe() || ''); } catch (e) { extensions = 'probe err: ' + String(e); }
      console.info('[ohos-gpu] [XEG-SR] bridge loaded from ' + p);
      return xeg;
    } catch (e) {
      console.warn('[ohos-gpu] [XEG-SR] load fail from ' + p + ': ' + String(e));
    }
  }
  loadError = 'bridge not loadable';
  return null;
}

function toRGBA(bgra, w, h) {
  const n = w * h * 4;
  const rgba = Buffer.alloc(n);
  for (let i = 0; i < n; i += 4) {
    rgba[i] = bgra[i + 2];
    rgba[i + 1] = bgra[i + 1];
    rgba[i + 2] = bgra[i];
    rgba[i + 3] = 255;
  }
  return rgba;
}

function readBody(req, limit = 24 * 1024 * 1024, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    const timer = setTimeout(() => {
      try { req.destroy(); } catch (_) {}
      finish(reject, new Error('request body timeout'));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    req.on('data', (c) => {
      total += c.length;
      if (total > limit) {
        try { req.destroy(); } catch (_) {}
        finish(reject, new Error('body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish(resolve, Buffer.concat(chunks)));
    req.on('aborted', () => finish(reject, new Error('request aborted')));
    req.on('error', (err) => finish(reject, err));
  });
}

function getPrimaryMainWindow() {
  const { BrowserWindow } = require('electron');
  const wins = BrowserWindow.getAllWindows().filter((w) => {
    if (!w || w.isDestroyed()) return false;
    const url = w.webContents.getURL() || '';
    return url.includes('index.html') && !url.includes('remote=1') && !url.includes('perfCheck=1');
  });
  return wins[0] || null;
}

function writeFileAtomic(destPath, buf) {
  const fs = require('fs');
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, destPath);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    return false;
  }
}

async function upscaleUrl(rawUrl, reqMode) {
  if (isBlockedSsrfUrl(rawUrl)) throw new Error('blocked or non-http(s) image URL');
  const bridge = loadBridge();
  if (!bridge) throw new Error(loadError || 'bridge unavailable');

  const key = crypto.createHash('sha256').update(rawUrl + '|' + (reqMode || 'auto')).digest('hex');
  if (cache.has(key)) {
    const hit = cache.get(key);
    cache.delete(key);
    cache.set(key, hit);
    return { ...hit, cached: true };
  }
  if (inFlightUpscale.has(key)) {
    const hit = await inFlightUpscale.get(key);
    return { ...hit, cached: true };
  }

  const job = (async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    let imgBuf;
    try {
      const resp = await net.fetch(rawUrl, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (HarmonyOS; Folia) Folia/' + (process.versions.electron || '') } });
      if (!resp.ok) throw new Error('fetch status ' + resp.status);
      imgBuf = Buffer.from(await resp.arrayBuffer());
    } finally {
      clearTimeout(timer);
    }
    if (imgBuf.length > 20 * 1024 * 1024) throw new Error('image too large');

    let ni = nativeImage.createFromBuffer(imgBuf);
    if (ni.isEmpty()) throw new Error('nativeImage decode failed');
    let sz = ni.getSize();
    const inW = sz.width, inH = sz.height;

    // Neural upscale prefers input width >= 448; pre-scale tiny thumbnails to >= 512 on the long side first
    if (Math.max(sz.width, sz.height) < 448) {
      const scale = 512 / Math.max(sz.width, sz.height);
      ni = ni.resize({ width: Math.max(64, Math.round(sz.width * scale)), height: Math.max(64, Math.round(sz.height * scale)), quality: 'high' });
      sz = ni.getSize();
    }
    const srcW = sz.width, srcH = sz.height;
    const longSide = Math.max(srcW, srcH);
    const targetLong = Math.min(1280, Math.max(1024, Math.round(longSide * 2)));
    const ratio = targetLong / longSide;
    const outW = Math.round(srcW * ratio) & ~1;
    const outH = Math.round(srcH * ratio) & ~1;

    const rgba = toRGBA(ni.toBitmap(), srcW, srcH);
    const hasNeural2 = extensions.includes('XEG_neural_upscale2');
    let mode = reqMode === 'spatial' ? 'spatial' : (hasNeural2 ? 'neural2' : 'spatial');
    let r = bridge.upscale(rgba, srcW, srcH, outW, outH, mode, mode === 'spatial' ? 0.45 : 0.2);
    if ((!r || !r.ok || r.nonZeroSamples === 0) && mode !== 'spatial') {
      mode = 'spatial';
      r = bridge.upscale(rgba, srcW, srcH, outW, outH, 'spatial', 0.45);
    }
    if (!r || !r.data || r.nonZeroSamples === 0) {
      throw new Error('upscale produced no output, glErr=' + (r && r.glError));
    }
    // bridge returns RGBA in GL framebuffer order; check orientation matches input (input row0 -> GL v=0 -> readPixels row0, symmetric)
    const bgra = Buffer.alloc(outW * outH * 4);
    const raw = Buffer.from(r.data.buffer, r.data.byteOffset, r.data.byteLength);
    for (let i = 0; i < outW * outH * 4; i += 4) {
      bgra[i] = raw[i + 2];
      bgra[i + 1] = raw[i + 1];
      bgra[i + 2] = raw[i];
      bgra[i + 3] = 255;
    }
    const jpegBuf = nativeImage.createFromBitmap(bgra, { width: outW, height: outH }).toJPEG(92);
    const dataUrl = 'data:image/jpeg;base64,' + jpegBuf.toString('base64');
    const result = { ok: true, mode, inW, inH, width: outW, height: outH, ms: r.renderMs, dataUrl, jpegBuf, cached: false };
    cache.set(key, result);
    if (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
    return result;
  })();

  inFlightUpscale.set(key, job);
  try {
    return await job;
  } finally {
    inFlightUpscale.delete(key);
  }
}

let server = null;
let listenPort = 0;
let kickTimer = null;
let kickInterval = null;
let quitHookInstalled = false;

async function downloadCoverToFile(url, destPath) {
  try {
    if (isBlockedSsrfUrl(url)) return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const resp = await net.fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Folia-HarmonyOS/0.8.6' } });
      if (!resp.ok) return false;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length <= 1024 || buf.length > 15 * 1024 * 1024) return false;
      return writeFileAtomic(destPath, buf);
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return false;
  }
}

// Subscribe to upstream's own remote-control snapshot publisher (500ms cadence, computes exact isLiked & loopMode & currentTime).
function setupOfficialSnapshotBridge() {
  try {
    const { ipcMain, BrowserWindow } = require('electron');
    const ch = 'remote-control-publish-snapshot';
    let orig = null;
    try { orig = ipcMain._invokeHandlers && ipcMain._invokeHandlers.get(ch); } catch (e) {}
    try {
      ipcMain.removeHandler(ch);
      ipcMain.handle(ch, (event, ...args) => {
        try {
          const snap = args[0];
          if (snap && typeof snap === 'object') {
            global.__ohosRcSnapshot = Object.assign({}, snap, { __receivedAt: Date.now() });
          }
        } catch (e) {}
        if (orig) {
          try { return orig(event, ...args); } catch (e) {}
        }
        return true;
      });
      console.info('[ohos-av] hooked remote-control-publish-snapshot OK');
    } catch (e) {
      console.warn('[ohos-av] hook publish-snapshot err: ' + String((e && e.message) || e));
    }

    let realDiscord = false;
    try {
      const gh = ipcMain._invokeHandlers && ipcMain._invokeHandlers.get('get-playback-sync-bridge-status');
      if (gh) {
        const wins0 = BrowserWindow.getAllWindows().filter(w => w && !w.isDestroyed());
        Promise.resolve(gh({ sender: wins0[0] && wins0[0].webContents })).then((st) => {
          if (st && typeof st.discordPresenceEnabled === 'boolean') realDiscord = st.discordPresenceEnabled;
        }).catch(() => {});
      }
    } catch (e) {}

    const kickPublish = () => {
      try {
        const s = global.__ohosRcSnapshot;
        if (s && s.__receivedAt && (Date.now() - s.__receivedAt) < 4000) return; // already streaming
        const win = getPrimaryMainWindow();
        if (!win) return;
        win.webContents.send('playback-sync-bridge-status-changed', { remoteControlOpen: true, discordPresenceEnabled: realDiscord });
      } catch (e) {}
    };
    if (kickTimer) clearTimeout(kickTimer);
    if (kickInterval) clearInterval(kickInterval);
    kickTimer = setTimeout(kickPublish, 2500);
    if (kickTimer.unref) kickTimer.unref();
    kickInterval = setInterval(kickPublish, 5000);
    if (kickInterval.unref) kickInterval.unref();
  } catch (e) {
    console.warn('[ohos-av] setupOfficialSnapshotBridge err: ' + String(e));
  }
}

function startServer() {
  if (server) return;
  let idx = 0;
  const tryListen = () => {
    if (idx >= SR_PORT_CANDIDATES.length) {
      console.warn('[ohos-gpu] [XEG-SR] all ports busy');
      return;
    }
    const port = SR_PORT_CANDIDATES[idx++];
    const s = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        const origin = req.headers ? req.headers.origin : undefined;
        if (!isAllowedSrOrigin(origin)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'origin not allowed' }));
          return;
        }
        if (origin) {
          res.setHeader('Access-Control-Allow-Origin', String(origin));
        }
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Folia-Sr-Token');
        if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

        if (u.pathname === '/cover-url') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid sr token' }));
            return;
          }
          const sendJ = (obj) => {
            if (res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(obj));
          };
          try {
            const nowT = Date.now();
            if (global.__coverUrlCache && nowT - global.__coverUrlCache.ts < 2000) { sendJ(global.__coverUrlCache.data); return; }
            const win = getPrimaryMainWindow();
            if (!win) { sendJ({ url: '' }); return; }
            const js = `(function(){
              var imgs = Array.from(document.querySelectorAll('img'));
              var best = '', bestArea = 0;
              for (var i = 0; i < imgs.length; i++) {
                var im = imgs[i];
                var r = im.getBoundingClientRect();
                if (r.width < 80 || r.height < 80) continue;
                var area = r.width * r.height;
                var sRaw = im.getAttribute('src') || '';
                var src = sRaw.indexOf('http://127.0.0.1:') === 0 ? (im.getAttribute('data-xeg-orig') || '') : (im.currentSrc || im.src || '');
                if (!/^https?:\\/\\//i.test(src) || src.indexOf('127.0.0.1') >= 0) continue;
                if (area > bestArea) { bestArea = area; best = src; }
              }
              return best;
            })()`;
            win.webContents.executeJavaScript(js, true).then((url) => {
              const data = { url: url || '' };
              global.__coverUrlCache = { ts: Date.now(), data };
              sendJ(data);
            }).catch(() => sendJ({ url: '' }));
          } catch (e) { sendJ({ url: '' }); }
          return;
        }
        if (u.pathname === '/color-mode') {
          const m = u.searchParams.get('m') === 'light' ? 'light' : 'dark';
          global.__ohosSystemColorMode = m;
          try {
            const userSrc = global.__ohosUserThemeSource;
            if (userSrc === 'light' || userSrc === 'dark') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, mode: m, skipped: 'manual' }));
              return;
            }
            const { nativeTheme, BrowserWindow } = require('electron');
            if (userSrc === 'system' || global.__ohosAppliedSystemTheme) {
              global.__ohosAppliedSystemTheme = true;
              if (nativeTheme.themeSource !== m) {
                nativeTheme.themeSource = m;
                console.info('[ohos-theme] synced HarmonyOS colorMode -> ' + m);
              }
            } else {
              const w0 = getPrimaryMainWindow();
              if (w0 && nativeTheme.themeSource !== m) {
                w0.webContents.executeJavaScript("localStorage.getItem('follow_system_theme') === 'true'", true)
                  .then((followFlag) => {
                    if (!followFlag) return;
                    if (global.__ohosUserThemeSource === 'light' || global.__ohosUserThemeSource === 'dark') return;
                    global.__ohosAppliedSystemTheme = true;
                    if (nativeTheme.themeSource !== m) {
                      nativeTheme.themeSource = m;
                      console.info('[ohos-theme] synced HarmonyOS colorMode -> ' + m);
                    }
                  })
                  .catch(() => {});
              }
            }
          } catch (e) {}
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, mode: m }));
          return;
        }
        if (u.pathname === '/route-info') {
          const info = global.__audioRouteInfo || { availableTypes: [2], currentType: 2 };
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: true, ...info, pendingType: global.__pendingRouteType || 0 }));
          return;
        }
        if (u.pathname === '/set-route') {
          const t = Number(u.searchParams.get('type') || 0);
          if (t > 0 || t === -999) global.__pendingRouteType = t;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: t > 0 || t === -999, requestedType: t }));
          return;
        }
        if (u.pathname === '/harmony-action') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid sr token' }));
            return;
          }
          const act = String(u.searchParams.get('action') || 'getOverview');
          let payload = {};
          if (req.method === 'POST') {
            try {
              const raw = await readBody(req, 1024 * 1024);
              if (raw && raw.length) payload = JSON.parse(raw.toString('utf8'));
            } catch (e) {}
          } else {
            u.searchParams.forEach((v, k) => {
              if (k === 'action') return;
              if (v === 'true') payload[k] = true;
              else if (v === 'false') payload[k] = false;
              else if (/^-?\d+(\.\d+)?$/.test(v)) payload[k] = Number(v);
              else payload[k] = v;
            });
          }
          try {
            const sys = global.__ohosSystemFeatures || require('./ohos-system-features.cjs');
            const out = await sys.handleAction(act, payload);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(out));
          } catch (e) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
          }
          return;
        }
        if (u.pathname === '/smartbeat-mode') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid sr token' }));
            return;
          }
          const sendS = (obj) => {
            if (res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(obj));
          };
          try {
            const modeParam = String(u.searchParams.get('mode') || '');
            const validModes = ['cached', 'on', 'off'];
            const bridge = require('./ohos-mnn-bridge.cjs');
            const engineOk = bridge.status().bridgeLoaded;
            const win = getPrimaryMainWindow();
            if (!win) { sendS({ ok: false, mode: 'on', engineOk }); return; }
            const wantJson = JSON.stringify(validModes.includes(modeParam) ? modeParam : '');
            const js = `(async function(){
              var want = ${wantJson};
              var readMode = function(){ try { var v = JSON.parse(localStorage.getItem('visualizer_smart_beat') || '{}'); return v.mode || 'on'; } catch(e){ return 'on'; } };
              if (want) {
                var applied = false;
                try {
                  if (window.__ohosSetSmartBeatFn) {
                    try { window.__ohosSetSmartBeatFn({ mode: want }); applied = (readMode() === want); } catch(e) { window.__ohosSetSmartBeatFn = null; }
                  }
                  if (!applied) {
                    var rootEl = document.getElementById('root');
                    var fk = rootEl && Object.keys(rootEl).find(function(k){ return k.indexOf('__reactContainer$')===0 || k.indexOf('__reactFiber$')===0; });
                    var rf = fk ? rootEl[fk] : null;
                    if (rf && rf.stateNode) { var sk = Object.keys(rf.stateNode).find(function(k){ return k.indexOf('__reactFiber$')===0; }); if (sk) rf = rf.stateNode[sk]; }
                    var cands = [], stack = rf ? [rf] : [], seen = new WeakSet(), n = 0;
                    while (stack.length && n < 8000 && cands.length < 12) {
                      var f = stack.pop(); if (!f || seen.has(f)) continue; seen.add(f); n++;
                      var h = f.memoizedState, hs = 0;
                      while (h && hs < 30 && cands.length < 12) {
                        var v = h.memoizedState;
                        if (typeof v === 'function') {
                          try { var s = String(v); if (s.indexOf('smartBeat') >= 0 && (s.indexOf('mode') >= 0 || s.length < 600)) cands.push(v); } catch(e){}
                        }
                        h = h.next; hs++;
                      }
                      var p = f.memoizedProps;
                      if (p && typeof p === 'object' && typeof p.handleSetSmartBeat === 'function') cands.push(p.handleSetSmartBeat);
                      if (f.child) stack.push(f.child);
                      if (f.sibling) stack.push(f.sibling);
                    }
                    for (var ci = 0; ci < cands.length && !applied; ci++) {
                      try {
                        cands[ci]({ mode: want });
                        await new Promise(function(r){ setTimeout(r, 80); });
                        if (readMode() === want) { window.__ohosSetSmartBeatFn = cands[ci]; applied = true; break; }
                      } catch(e) {}
                    }
                  }
                } catch(e) {}
                try {
                  var cur = JSON.parse(localStorage.getItem('visualizer_smart_beat') || '{}');
                  cur.mode = want;
                  localStorage.setItem('visualizer_smart_beat', JSON.stringify(cur));
                } catch(e) {}
              }
              return { mode: readMode() };
            })()`;
            const r = await win.webContents.executeJavaScript(js, true).catch(() => ({ mode: modeParam || 'on' }));
            sendS({ ok: true, mode: (r && r.mode) || 'on', engineOk });
          } catch (e) {
            sendS({ ok: false, error: String((e && e.message) || e) });
          }
          return;
        }
        if (u.pathname === '/mnn-status') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid sr token' }));
            return;
          }
          try {
            const bridge = require('./ohos-mnn-bridge.cjs');
            const st = bridge.status();
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(st));
          } catch (e) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, bridgeLoaded: false, error: String((e && e.message) || e) }));
          }
          return;
        }
        if (u.pathname === '/mnn-htdemucs' && req.method === 'POST') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid sr token' }));
            return;
          }
          try {
            const n = Number(u.searchParams.get('n') || 0);
            if (!(n > 0)) { res.writeHead(400); res.end('bad n'); return; }
            const raw = await readBody(req, 64 * 1024 * 1024);
            if (!raw.length || raw.byteLength !== n * 8) { res.writeHead(400); res.end('size mismatch ' + raw.byteLength + ' != ' + (n * 8)); return; }
            const all = (raw.byteOffset % 4 === 0)
              ? new Float32Array(raw.buffer, raw.byteOffset, n * 2)
              : new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
            const left = all.subarray(0, n), right = all.subarray(n, n * 2);
            const bridge = require('./ohos-mnn-bridge.cjs');
            const stems = await bridge.separate(left, right);
            const outBuf = Buffer.alloc(n * 8 * 4);
            const outArr = new Float32Array(outBuf.buffer, outBuf.byteOffset, n * 8);
            stems.forEach((s, i) => { outArr.set(s.left, i * 2 * n); outArr.set(s.right, (i * 2 + 1) * n); });
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': outBuf.length, 'Cache-Control': 'no-store' });
            res.end(outBuf);
          } catch (err) {
            try {
              const code = String(err && err.message || err).includes('too large') ? 413 : 500;
              res.writeHead(code, { 'Content-Type': 'text/plain' });
              res.end(String((err && err.message) || err));
            } catch (e2) {}
          }
          return;
        }
        if (u.pathname === '/mnn-beatthis' && req.method === 'POST') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid sr token' }));
            return;
          }
          try {
            const rawBody = await readBody(req, 16 * 1024 * 1024);
            const body = JSON.parse(rawBody.toString('utf8'));
            const list = (body.chunks || []).map((ch) => {
              const raw = Buffer.from(ch.b64, 'base64');
              const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
              return { frames: ch.frames, data: new Float32Array(ab) };
            });
            const bridge = require('./ohos-mnn-bridge.cjs');
            const r = await bridge.beatThis(list);
            const toB64 = (f32) => Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64');
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: true, beat: r.beat.map(toB64), downbeat: r.downbeat.map(toB64), stats: bridge.status().stats }));
          } catch (err) {
            try {
              const isBig = String(err && err.message || err).includes('too large');
              res.writeHead(isBig ? 413 : 200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: String((err && err.message) || err) }));
            } catch (e2) {}
          }
          return;
        }
        if (u.pathname === '/hand-glass') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid sr token' }));
            return;
          }
          try {
            const on = u.searchParams.get('on') !== '0';
            const blur = require('./ohos-native-blur.cjs');
            const applied = blur.applyHandGlass(on);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: true, enabled: applied }));
          } catch (e) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e) }));
          }
          return;
        }

        if (u.pathname === '/av-snapshot') {
          const isArkuiPoller = u.searchParams.has('outTypes') || u.searchParams.has('curOut') || u.searchParams.has('hz');
          const sendJ = (obj) => {
            if (res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(obj));
          };
          const attachPendingArkuiActions = (obj) => {
            if (!isArkuiPoller || !obj) return obj;
            if (global.__ohosOpenRateSettingsFlag) {
              global.__ohosOpenRateSettingsFlag = false;
              obj.reqOpenRateSettings = true;
            }
            if (global.__pendingRouteType) {
              obj.routeSetType = global.__pendingRouteType;
              global.__pendingRouteType = 0;
              console.info('[ohos-av] delivered routeSetType=' + obj.routeSetType + ' to OhosAudioKeepAlive');
            }
            return obj;
          };
          try {
            const outTypesQ = String(u.searchParams.get('outTypes') || '');
            const curOutQ = Number(u.searchParams.get('curOut') || 0);
            if (outTypesQ || curOutQ > 0) {
              const arr = outTypesQ ? outTypesQ.split(',').map(Number).filter(n => n > 0) : [];
              global.__audioRouteInfo = { availableTypes: arr.length ? arr : [2], currentType: curOutQ > 0 ? curOutQ : 2 };
            }
            const { BrowserWindow, app } = require('electron');
            const fs = require('fs');
            const path = require('path');
            const hzQ = Number(u.searchParams.get('hz') || 0);
            const maxHzQ = Number(u.searchParams.get('maxHz') || 0);
            const supQ = String(u.searchParams.get('sup') || '');
            if (hzQ > 0) {
              global.__ohosDisplayHz = {
                hz: hzQ,
                maxHz: maxHzQ || hzQ,
                supported: supQ ? supQ.split(',').map(Number).filter(n => n > 0) : [],
              };
            }
            const win = getPrimaryMainWindow();
            if (!win) { sendJ(attachPendingArkuiActions({ title: 'Folia', artist: '', playing: false })); return; }
            const rcRaw = global.__ohosRcSnapshot;
            const rcSafe = (rcRaw && rcRaw.__receivedAt && (Date.now() - rcRaw.__receivedAt) < 8000) ? rcRaw : null;
            const js = `(async function(){
              try {
                var __rc = ${JSON.stringify(rcSafe)};
                var out = { title: 'Folia', artist: '', album: '', coverUrl: '', lyric: '', playing: false, positionSec: 0, durationSec: 0, assetId: '', isFavorite: false, loopModeStr: 'off', speed: 1 };
                try {
                  var ms = navigator.mediaSession || {};
                  var md = ms.metadata;
                  if (md) {
                    if (md.title) out.title = md.title;
                    out.artist = md.artist || '';
                    out.album = md.album || '';
                    var aw = md.artwork ? Array.prototype.slice.call(md.artwork) : [];
                    for (var ai = 0; ai < aw.length; ai++) {
                      if (aw[ai] && aw[ai].src && /^https?:\\/\\//.test(aw[ai].src)) { out.coverUrl = aw[ai].src; break; }
                    }
                  }
                  out.playing = (ms.playbackState === 'playing');
                } catch (e) {}

                // Exact lyric timeline, live lyric clock, favorite set & loop toggle handler from fiber hooks/props
                var lines = null, lyrTime = null;
                var favFn = window.__ohosFavFn || null, loopProps = null, favProps = null;
                if (__rc && __rc.trackKey && __rc.trackKey !== window.__ohosLastTrackKey) {
                  window.__ohosLastTrackKey = __rc.trackKey;
                  window.__ohosLyrFiber = null;
                  window.__ohosTimeFiber = null;
                  window.__ohosSongFiber = null;
                }
                var __rcAuthoritative = Boolean(__rc && __rc.hasTrack && __rc.title);
                try {
                  var rootEl = document.getElementById('root');
                  var fk = rootEl && Object.keys(rootEl).find(function(k){ return k.indexOf('__reactContainer$')===0 || k.indexOf('__reactFiber$')===0; });
                  var rf = fk ? rootEl[fk] : null;
                  if (rf && rf.stateNode) {
                    var sk = Object.keys(rf.stateNode).find(function(k){ return k.indexOf('__reactFiber$')===0; });
                    if (sk) rf = rf.stateNode[sk];
                  }
                  var cachedL = window.__ohosLyrFiber, cachedT = window.__ohosTimeFiber;
                  if (cachedL && cachedL.memoizedProps && Array.isArray(cachedL.memoizedProps.lines) && cachedL.memoizedProps.lines.length) lines = cachedL.memoizedProps.lines;
                  if (cachedT && cachedT.memoizedProps && cachedT.memoizedProps.lyricCurrentTime) {
                    var lt = cachedT.memoizedProps.lyricCurrentTime;
                    lyrTime = (typeof lt.get === 'function') ? lt.get() : lt.current;
                  }
                  // Read latest starredNavidromeSongIds Set & current song object from their live fiber hook chains
                  var readHooksOf = function(f) {
                    var outArr = [], hh = f && f.memoizedState, n = 0;
                    while (hh && n < 30) { outArr.push(hh.memoizedState); hh = hh.next; n++; }
                    return outArr;
                  };
                  var findInHooks = function(f, pred) {
                    var arr = readHooksOf(f);
                    for (var i = 0; i < arr.length; i++) {
                      var m = arr[i];
                      if (pred(m)) return m;
                      if (Array.isArray(m)) { for (var j = 0; j < m.length && j < 4; j++) if (m[j] && pred(m[j])) return m[j]; }
                    }
                    return null;
                  };
                  var cStarF = window.__ohosStarFiber;
                  var starSet = null, starList = null, listKind = '';
                  var matchStoreObj = function(x) {
                    return x && typeof x === 'object' && (x.starredNavidromeSongIds instanceof Set || Array.isArray(x.likedSongIds) || Array.isArray(x.favoriteSongIds));
                  };
                  if (cStarF) {
                    var so = findInHooks(cStarF, matchStoreObj);
                    if (so) {
                      if (so.starredNavidromeSongIds instanceof Set) starSet = so.starredNavidromeSongIds;
                      if (Array.isArray(so.likedSongIds)) { starList = so.likedSongIds; listKind = 'ids'; }
                      else if (Array.isArray(so.favoriteSongIds)) { starList = so.favoriteSongIds; listKind = 'ids'; }
                    }
                  }
                  var cSongF = window.__ohosSongFiber;
                  var songObj = null;
                  var curTitleNow = (md && md.title) || '';
                  if (cSongF) {
                    var mCand = findInHooks(cSongF, function(x){ return x && typeof x === 'object' && x.sourceRef && typeof x.name === 'string'; });
                    if (mCand && mCand.name === curTitleNow) songObj = mCand;
                  }
                  var cLoop = window.__ohosLoopFiber;
                  if (cLoop && cLoop.memoizedProps && typeof cLoop.memoizedProps.onToggleLoop === 'function') loopProps = cLoop.memoizedProps;

                  var __needLyrics = !(lines && lines.length && lyrTime !== null && lyrTime !== undefined);
                  var __needHeavy = !__rcAuthoritative && (!starSet || !songObj || !favFn || !loopProps);
                  if (__needLyrics || __needHeavy) {
                    var stack = rf ? [rf] : [], visited = new WeakSet(), cnt = 0;
                    while (stack.length && cnt < 6500 && (__needLyrics || __needHeavy)) {
                      var f = stack.pop();
                      if (!f || visited.has(f)) continue;
                      visited.add(f); cnt++;
                      var p = f.memoizedProps;
                      if (p) {
                        if (!lines && Array.isArray(p.lines) && p.lines.length > 3 && p.lines[0] && typeof p.lines[0].fullText === 'string') {
                          lines = p.lines;
                          try { window.__ohosLyrFiber = f; } catch (e) {}
                        }
                        if ((lyrTime === null || lyrTime === undefined) && p.lyricCurrentTime && (typeof p.lyricCurrentTime.get === 'function' || typeof p.lyricCurrentTime.current === 'number')) {
                          try {
                            lyrTime = (typeof p.lyricCurrentTime.get === 'function') ? p.lyricCurrentTime.get() : p.lyricCurrentTime.current;
                            try { window.__ohosTimeFiber = f; } catch (e) {}
                          } catch (e) {}
                        }
                        if (!favFn && typeof p.isFoliaSongLiked === 'function') { favFn = p.isFoliaSongLiked; window.__ohosFavFn = favFn; }
                        if (!loopProps && typeof p.onToggleLoop === 'function') { loopProps = p; window.__ohosLoopFiber = f; }
                      }
                      __needLyrics = !(lines && lines.length && lyrTime !== null && lyrTime !== undefined);
                      __needHeavy = !__rcAuthoritative && (!starSet || !songObj || !favFn || !loopProps);
                      if (!starSet || !songObj) {
                        if (!starSet) {
                          var so2 = findInHooks(f, matchStoreObj);
                          if (so2) {
                            if (so2.starredNavidromeSongIds instanceof Set) starSet = so2.starredNavidromeSongIds;
                            if (Array.isArray(so2.likedSongIds)) { starList = so2.likedSongIds; listKind = 'ids'; }
                            else if (Array.isArray(so2.favoriteSongIds)) { starList = so2.favoriteSongIds; listKind = 'ids'; }
                            window.__ohosStarFiber = f;
                          }
                        }
                        if (!songObj) {
                          var sCand = findInHooks(f, function(x){ return x && typeof x === 'object' && x.sourceRef && x.artists && typeof x.name === 'string'; });
                          if (sCand && sCand.name === curTitleNow) { songObj = sCand; window.__ohosSongFiber = f; }
                        }
                      }
                      if (f.child) stack.push(f.child);
                      if (f.sibling) stack.push(f.sibling);
                    }
                  }
                  if (!favFn && window.__ohosFavFn) favFn = window.__ohosFavFn;
                  // Exact upstream 'mX' like computation
                  try {
                    var isNav = songObj && (songObj.isNavidrome || (songObj.sourceRef && songObj.sourceRef.kind === 'navidrome'));
                    if (isNav && starSet) {
                      var strId = (songObj.sourceRef && songObj.sourceRef.mediaId) || (songObj.navidromeData && songObj.navidromeData.navidromeData && songObj.navidromeData.navidromeData.id);
                      out.isFavorite = strId ? starSet.has(String(strId)) : false;
                    } else if (!isNav && starList && songObj) {
                      var qid = String(songObj.id || '');
                      out.isFavorite = starList.some(function(item){ return String(item && typeof item === 'object' ? (item.id || item.songId || '') : item) === qid; });
                    } else if (songObj && favFn) {
                      out.isFavorite = Boolean(favFn(songObj));
                    } else if (starSet && songObj) {
                      var sId2 = (songObj.sourceRef && songObj.sourceRef.mediaId) || '';
                      out.isFavorite = sId2 ? starSet.has(String(sId2)) : false;
                    }
                  } catch (e) {}
                  // Authoritative loop mode from persisted upstream store (matches setLoop target key exactly)
                  var lsLoop = localStorage.getItem('player_loop_mode') || 'off';
                  try { var parsed = JSON.parse(lsLoop); if (typeof parsed === 'string') lsLoop = parsed; } catch (e) {}
                  if (lsLoop === 'one' || lsLoop === 'all' || lsLoop === 'off') out.loopModeStr = lsLoop;
                  else if (loopProps && typeof loopProps.loopMode === 'string') out.loopModeStr = loopProps.loopMode;
                  if (typeof lyrTime === 'number' && isFinite(lyrTime)) {
                    var pos = Math.max(0, lyrTime);
                    if (lines && lines.length) {
                      var lastSt = Number(lines[lines.length - 1].startTime || 0);
                      if (lastSt > 10 && pos > lastSt * 30) pos = pos / 1000;
                    }
                    out.positionSec = pos;
                  }
                  if (lines && lines.length) {
                    var lastEnd = Number(lines[lines.length - 1].endTime || 0);
                    if (lastEnd > 1 && lastEnd < 7200) out.durationSec = lastEnd;
                    var curL = '';
                    for (var li = 0; li < lines.length; li++) {
                      var ln = lines[li];
                      var st = Number(ln.startTime || 0);
                      var en = Number(ln.endTime || 0);
                      if (li === 0 && st === 0 && en < 0.5) continue; // skip brief header line like "title - artist"
                      if (st <= out.positionSec + 0.06) {
                        if (ln.fullText && ln.fullText.trim()) curL = ln.fullText.trim();
                      } else break;
                    }
                    if (curL.length > 60) curL = curL.slice(0, 60);
                    out.lyric = curL;
                  }
                } catch (e) {}

                // HiFi native state supplies play/pause status and duration; keep per-frame lyric clock position when available
                try {
                  if (window.electron && window.electron.hifi && window.electron.hifi.getSnapshot) {
                    var s = await window.electron.hifi.getSnapshot();
                    if (s && s.processRunning) {
                      out.playing = (s.status === 'playing' && !s.paused);
                      if (!(typeof lyrTime === 'number' && isFinite(lyrTime)) && typeof s.positionSec === 'number' && isFinite(s.positionSec)) out.positionSec = s.positionSec;
                      var hd = Number(s.duration || s.durationSec || (s.track && s.track.duration) || 0);
                      if (hd > 0) out.durationSec = hd;
                    }
                  }
                } catch (e) {}

                // Bottom bar total duration is the true song length (lyrics last line ends before outro)
                try {
                  var tEls = Array.prototype.slice.call(document.querySelectorAll('span,div,p')).filter(function(el){
                    var r = el.getBoundingClientRect();
                    return el.children.length === 0 && /^\\d{1,2}:\\d{2}$/.test((el.textContent || '').trim()) && r.top > window.innerHeight - 150;
                  });
                  if (tEls.length >= 2) {
                    var parseMM = function(t){ var p = t.trim().split(':'); return Number(p[0])*60 + Number(p[1]); };
                    var totalS = parseMM(tEls[tEls.length - 1].textContent);
                    if (totalS > 0) out.durationSec = totalS;
                    if (!out.positionSec) out.positionSec = parseMM(tEls[0].textContent);
                  }
                } catch (e) {}

                if (!out.coverUrl) {
                  var imgs = Array.from(document.querySelectorAll('img')).filter(function(im){ return !im.closest('#ohos-handmade-glass'); });
                  for (var ii = 0; ii < imgs.length; ii++) {
                    var r2 = imgs[ii].getBoundingClientRect();
                    var sRaw2 = imgs[ii].getAttribute('src') || '';
                    var u2 = sRaw2.indexOf('http://127.0.0.1:') === 0 ? (imgs[ii].getAttribute('data-xeg-orig') || '') : (imgs[ii].currentSrc || imgs[ii].src || '');
                    if (r2.width >= 90 && (/^https?:\\/\\//.test(u2) || /^data:image\\//.test(u2) || /^file:\\/\\//.test(u2)) && u2.indexOf('127.0.0.1') < 0) { out.coverUrl = u2; break; }
                  }
                }
                if (!out.title || out.title === 'Folia') out.title = document.title || 'Folia';
                // Normal playback speed (always positive for AVSession)
                try {
                  var auds = Array.from(document.querySelectorAll('audio')).filter(function(a){ return a.playbackRate && a.playbackRate > 0.25 && a.playbackRate !== 1; });
                  out.speed = auds.length ? auds[0].playbackRate : 1;
                } catch (e) {}
                // Authoritative upstream loopMode, metadata & timeline from live 500ms snapshot
                if (__rc) {
                  if (__rc.loopMode) out.loopModeStr = __rc.loopMode;
                  if (__rc.hasTrack) {
                    if (typeof __rc.isLiked === 'boolean') out.isFavorite = __rc.isLiked;
                    if (__rc.title) out.title = String(__rc.title);
                    if (__rc.artist) out.artist = String(__rc.artist);
                    if (__rc.coverUrl && /^(https?:|data:image\\/|file:)/.test(String(__rc.coverUrl))) out.coverUrl = String(__rc.coverUrl);
                    var ps = String(__rc.playerState || '').toLowerCase();
                    if (ps === 'playing' || ps === 'paused' || ps === 'idle') out.playing = (ps === 'playing');
                    if (typeof __rc.currentTime === 'number' && isFinite(__rc.currentTime)) out.positionSec = Math.max(0, __rc.currentTime);
                    if (typeof __rc.duration === 'number' && __rc.duration > 0) out.durationSec = __rc.duration;
                  }
                }
                // Recompute lyric against authoritative positionSec when lines belong to current track
                if (lines && lines.length && out.positionSec >= 0) {
                  var curL2 = '';
                  for (var li2 = 0; li2 < lines.length; li2++) {
                    var ln2 = lines[li2];
                    var st2 = Number(ln2.startTime || 0);
                    var en2 = Number(ln2.endTime || 0);
                    if (li2 === 0 && st2 === 0 && en2 < 0.5) continue;
                    if (st2 <= out.positionSec + 0.06) {
                      if (ln2.fullText && ln2.fullText.trim()) curL2 = ln2.fullText.trim();
                    } else break;
                  }
                  if (curL2.length > 60) curL2 = curL2.slice(0, 60);
                  if (curL2) out.lyric = curL2;
                }
                var lmNorm = String(out.loopModeStr || 'off').toLowerCase();
                out.loopModeStr = (lmNorm === 'one' || lmNorm === 'single') ? 'one' : ((lmNorm === 'all' || lmNorm === 'list') ? 'all' : 'off');
                if (out.artist) {
                  var sfx = '-' + out.artist, sfx2 = ' - ' + out.artist;
                  if (out.title.endsWith(sfx2)) out.title = out.title.slice(0, -sfx2.length).trim();
                  else if (out.title.endsWith(sfx)) out.title = out.title.slice(0, -sfx.length).trim();
                }
                out.assetId = out.title + '|' + (out.artist || '') + '|' + Math.round(out.durationSec || 0);
                return out;
              } catch (e) { return { title: 'Folia', playing: false }; }
            })()`;
            win.webContents.executeJavaScript(js, true).then(async (snap) => {
              const sObj = snap || { title: 'Folia' };
              try {
                if (sObj.coverUrl) {
                  const dir = path.join(app.getPath('userData'), 'av_covers');
                  fs.mkdirSync(dir, { recursive: true });
                  const hashHex = crypto.createHash('sha1').update(sObj.coverUrl).digest('hex').slice(0, 16);
                  const fPath = path.join(dir, 'cover_' + hashHex + '.jpg');
                  const pruneCoverCache = () => {
                    try {
                      const files = fs.readdirSync(dir).filter(f => f.startsWith('cover_') && f.endsWith('.jpg'));
                      if (files.length <= 60) return;
                      const stats = files.map(f => {
                        const fp = path.join(dir, f);
                        return { fp, mtimeMs: fs.statSync(fp).mtimeMs || 0 };
                      }).sort((a, b) => a.mtimeMs - b.mtimeMs);
                      const removeCount = stats.length - 45;
                      for (let i = 0; i < removeCount; i++) {
                        try { fs.unlinkSync(stats[i].fp); } catch (_) {}
                      }
                    } catch (_) {}
                  };
                  if (sObj.coverUrl.startsWith('data:image/')) {
                    if (fs.existsSync(fPath) && fs.statSync(fPath).size > 256) {
                      sObj.coverPath = fPath;
                    } else {
                      const commaIdx = sObj.coverUrl.indexOf(',');
                      if (commaIdx > 0) {
                        const buf = Buffer.from(sObj.coverUrl.slice(commaIdx + 1).replace(/\s+/g, ''), 'base64');
                        if (buf.length > 256 && buf.length <= 10 * 1024 * 1024) {
                          if (writeFileAtomic(fPath, buf)) {
                            sObj.coverPath = fPath;
                            pruneCoverCache();
                          }
                        }
                      }
                    }
                  } else if (sObj.coverUrl.startsWith('file://')) {
                    try {
                      const localP = decodeURIComponent(sObj.coverUrl.replace(/^file:\/\//, ''));
                      if (/\.(jpe?g|png|webp|bmp|gif|avif)$/i.test(localP) && fs.existsSync(localP) && fs.statSync(localP).size > 256) {
                        sObj.coverPath = localP;
                      }
                    } catch (e) {}
                  } else if (fs.existsSync(fPath) && fs.statSync(fPath).size > 1024) {
                    sObj.coverPath = fPath;
                  } else if (!(isArkuiPoller && (global.__pendingRouteType || global.__ohosOpenRateSettingsFlag))) {
                    const ok = await downloadCoverToFile(sObj.coverUrl, fPath);
                    if (ok) {
                      sObj.coverPath = fPath;
                      pruneCoverCache();
                    } else { try { fs.unlinkSync(fPath); } catch (e) {} }
                  }
                }
              } catch (e) {}
              sendJ(attachPendingArkuiActions(sObj));
            }).catch(() => sendJ(attachPendingArkuiActions({ title: 'Folia', playing: false })));
          } catch (e) { sendJ(attachPendingArkuiActions({ title: 'Folia', playing: false })); }
          return;
        }
        if (u.pathname === '/av-cmd') {
          const cmd = String(u.searchParams.get('cmd') || '');
          const posSec = Number(u.searchParams.get('pos') || 0);
          const modeParam = u.searchParams.get('mode');
          const modeNum = Number(modeParam || 0);
          const speedVal = Math.max(0.25, Math.min(4, Number(u.searchParams.get('speed') || 1) || 1));
          let resultInfo = { ok: true };
          try {
            const win = getPrimaryMainWindow();
            if (win) {
              const directMap = { play: 'play', pause: 'pause', playNext: 'next', playPrevious: 'previous' };
              if (directMap[cmd]) {
                win.webContents.send('remote-control-command', { type: directMap[cmd] });
                resultInfo = { ok: true, sent: directMap[cmd] };
                console.info('[ohos-av] native remote-control-command: ' + directMap[cmd]);
              } else if (cmd === 'toggleFavorite') {
                win.webContents.send('remote-control-command', { type: 'toggle-like' });
                resultInfo = { ok: true, via: 'remote-control-command:toggle-like' };
                console.info('[ohos-av] toggleFavorite via remote-control-command');
              } else if (cmd === 'seek') {
                const t = Number.isFinite(posSec) ? Math.max(0, posSec) : 0;
                win.webContents.send('remote-control-command', { type: 'seek', time: t });
                resultInfo = { ok: true, pos: t };
              } else if (cmd === 'setLoop') {
                const readCurLoop = async () => {
                  const s = global.__ohosRcSnapshot;
                  if (s && s.__receivedAt && (Date.now() - s.__receivedAt) < 8000 && s.loopMode) return String(s.loopMode).toLowerCase();
                  const r = await win.webContents.executeJavaScript(`(function(){ try { var v = localStorage.getItem('player_loop_mode') || 'off'; try { var p = JSON.parse(v); if (typeof p === 'string') v = p; } catch(e2){} return String(v).toLowerCase(); } catch(e){ return 'off'; } })()`, true).catch(() => 'off');
                  return String(r || 'off').toLowerCase();
                };
                if (modeParam !== null && modeParam !== '') {
                  const wantStr = (modeNum === 1) ? 'one' : ((modeNum === 2) ? 'all' : 'off');
                  for (let i = 0; i < 3; i++) {
                    const cur = await readCurLoop();
                    if (cur === wantStr) { resultInfo = { ok: true, loopModeStr: cur }; break; }
                    win.webContents.send('remote-control-command', { type: 'cycle-loop-mode' });
                    await new Promise((r) => setTimeout(r, 320));
                  }
                  if (!resultInfo.loopModeStr) resultInfo = { ok: true, loopModeStr: await readCurLoop() };
                } else {
                  win.webContents.send('remote-control-command', { type: 'cycle-loop-mode' });
                  await new Promise((r) => setTimeout(r, 260));
                  resultInfo = { ok: true, loopModeStr: await readCurLoop() };
                }
                console.info('[ohos-av] setLoop result ' + JSON.stringify(resultInfo));
              } else if (cmd === 'setSpeed') {
                const sp = speedVal.toFixed(3);
                await win.webContents.executeJavaScript(`(function(){ var sp = ${sp}; window.__ohosCustomSpeed = sp; document.querySelectorAll('audio').forEach(function(a){ try { a.playbackRate = sp; a.dispatchEvent(new Event('ratechange')); } catch(e){} }); return true; })()`, true).catch(() => {});
                resultInfo = { ok: true, speed: speedVal };
              } else if (cmd === 'fastForward' || cmd === 'rewind') {
                const off = Number.isFinite(Number(u.searchParams.get('off'))) ? Number(u.searchParams.get('off')) : 15;
                const curPos = (global.__ohosRcSnapshot && typeof global.__ohosRcSnapshot.currentTime === 'number') ? global.__ohosRcSnapshot.currentTime : posSec;
                const tp = Math.max(0, cmd === 'fastForward' ? (curPos + off) : (curPos - off));
                win.webContents.send('remote-control-command', { type: 'seek', time: tp });
                resultInfo = { ok: true, pos: tp };
              }
            }
          } catch (e) { resultInfo = { ok: false, err: String(e) }; }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(resultInfo));
          return;
        }
        if (u.pathname === '/fg-live') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid sr token' }));
            return;
          }
          try {
            const ctrl = require('./ohos-hw-control.cjs');
            const W = Math.max(64, Math.min(1280, Number(u.searchParams.get('w')) || 384));
            const H = Math.max(64, Math.min(720, Number(u.searchParams.get('h')) || 216));
            const pairIndex = Number(u.searchParams.get('pairIndex') || 0) >>> 0;
            const subIndex = Number(u.searchParams.get('subIndex') || 1) >>> 0;
            const qPred = u.searchParams.get('predMode');
            const qMe = u.searchParams.get('meMode');
            const stepMs = Number(u.searchParams.get('stepMs')) > 0 ? Number(u.searchParams.get('stepMs')) : 16.6666667;
            const req = { pairIndex, subIndex, w: W, h: H, stepMs };
            if (qPred !== null) req.predMode = Number(qPred) >>> 0;
            if (qMe !== null) req.meMode = Number(qMe) >>> 0;
            const r = await ctrl.handle('fgLive', req);
            if (!r || !r.ok || !r.data) {
              res.writeHead(503, { 'Content-Type': 'application/json', 'Access-Control-Expose-Headers': 'X-Fg-Ms, X-Fg-Total, X-Fg-Cached' });
              res.end(JSON.stringify({ ok: false, error: (r && r.error) || 'fg failed' }));
              return;
            }
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': r.data.length,
              'Cache-Control': 'no-store',
              'X-Fg-Ms': String(typeof r.ms === 'number' ? r.ms.toFixed(2) : '0'),
              'X-Fg-Total': String(typeof r.totalMs === 'number' ? r.totalMs.toFixed(2) : '0'),
              'X-Fg-Cached': r.cached ? '1' : '0',
              'Access-Control-Expose-Headers': 'X-Fg-Ms, X-Fg-Total, X-Fg-Cached',
            });
            res.end(r.data);
          } catch (e) {
            res.writeHead(500);
            res.end(String(e));
          }
          return;
        }
        if (u.pathname === '/hwcaps') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid sr token' }));
            return;
          }
          const caps = probeHwCaps(u.searchParams.get('fresh') === '1');
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(caps));
          return;
        }
        if (u.pathname === '/haptic') {
          const ms = Math.min(80, Math.max(1, Number(u.searchParams.get('ms')) || 12));
          const style = String(u.searchParams.get('style') || 'light');
          const now = Date.now();
          if (!global.__ohosLastHaptic || now - global.__ohosLastHaptic > 45) {
            global.__ohosLastHaptic = now;
            try {
              const sys = global.__ohosSystemFeatures;
              if (sys && typeof sys.callJson === 'function') {
                const vr = sys.callJson('vibrate', ms, style);
                if (vr && vr.ok) {
                  if (global.__ohosHapticLogged !== 0) {
                    global.__ohosHapticLogged = 0;
                    console.info('[ohos-haptic] native_kit vibrate(' + ms + 'ms,' + style + ') OK');
                  }
                } else {
                  const bridge = loadBridge();
                  if (bridge && typeof bridge.vibrate === 'function') bridge.vibrate(ms);
                }
              } else {
                const bridge = loadBridge();
                if (bridge && typeof bridge.vibrate === 'function') {
                  const rc = bridge.vibrate(ms);
                  if (global.__ohosHapticLogged !== rc) {
                    global.__ohosHapticLogged = rc;
                    console.info('[ohos-haptic] first vibrate(' + ms + 'ms) rc=' + rc);
                  }
                }
              }
            } catch (e) {}
          }
          res.writeHead(200, { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' });
          res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
          return;
        }
        if (u.pathname === '/img-report') {
          console.info('[ohos-gpu] [XEG-FE] ' + String(u.searchParams.get('msg') || '').slice(0, 300));
          res.writeHead(200, { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' });
          res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
          return;
        }
        if (u.pathname === '/img') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            res.end('invalid sr token');
            return;
          }
          const rawUrl = u.searchParams.get('url') || '';
          const mode = u.searchParams.get('mode') || 'auto';
          let safeRedirect = '';
          if (!isBlockedSsrfUrl(rawUrl)) {
            try { safeRedirect = new URL(rawUrl).href; } catch (_) { safeRedirect = ''; }
          }
          if (!safeRedirect) {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            res.end('blocked or invalid url');
            return;
          }
          try {
            const out = await upscaleUrl(safeRedirect, mode);
            if (out.jpegBuf) {
              res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400', 'X-XEG-Mode': out.mode, 'X-XEG-Size': out.width + 'x' + out.height });
              res.end(out.jpegBuf);
            } else {
              res.writeHead(302, { 'Location': safeRedirect });
              res.end();
            }
            console.info(`[ohos-gpu] [XEG-SR] GET /img ${out.inW}x${out.inH} -> ${out.width}x${out.height} via ${out.mode} ${out.ms.toFixed(1)}ms${out.cached ? ' (cached)' : ''}`);
          } catch (e) {
            console.warn('[ohos-gpu] [XEG-SR] /img fail: ' + String(e && e.message || e));
            res.writeHead(302, { 'Location': safeRedirect });
            res.end();
          }
          return;
        }
        if (u.pathname === '/ping') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, service: 'folia-xengine-sr', extensions }));
          return;
        }
        if (u.pathname === '/upscale' && req.method === 'POST') {
          if (!hasValidSrToken(req, u)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid sr token' }));
            return;
          }
          await readBody(req).catch(() => null); // drain body if any
          const rawUrl = u.searchParams.get('url') || '';
          if (isBlockedSsrfUrl(rawUrl)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'only public http/https image URLs allowed' }));
            return;
          }
          const mode = u.searchParams.get('mode') || 'auto';
          const out = await upscaleUrl(rawUrl, mode);
          const { jpegBuf: _omitBuf, ...jsonOut } = out;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(jsonOut));
          console.info(`[ohos-gpu] [XEG-SR] upscaled ${out.inW}x${out.inH} -> ${out.width}x${out.height} via ${out.mode} in ${out.ms.toFixed(1)}ms`);
          return;
        }
        if (u.pathname === '/report' && req.method === 'POST') {
          const b = await readBody(req, 65536);
          console.info('[ohos-gpu] [XEG-FE] ' + b.toString('utf8').slice(0, 400));
          res.writeHead(200); res.end('ok');
          return;
        }
        res.writeHead(404); res.end('not found');
      } catch (e) {
        console.warn('[ohos-gpu] [XEG-SR] error: ' + String(e && e.message || e));
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
      }
    });
    s.on('error', () => tryListen());
    s.listen(port, '127.0.0.1', () => {
      server = s;
      listenPort = port;
      if (!quitHookInstalled && app && typeof app.once === 'function') {
        quitHookInstalled = true;
        app.once('before-quit', () => {
          if (kickTimer) { clearTimeout(kickTimer); kickTimer = null; }
          if (kickInterval) { clearInterval(kickInterval); kickInterval = null; }
          if (server) {
            try { server.close(); } catch (_) {}
            server = null;
          }
        });
      }
      loadBridge();
      setTimeout(() => probeHwCaps(true), 4000);
      setupOfficialSnapshotBridge();
      try { require('./ohos-mnn-bridge.cjs').installIpcOverrides(); } catch (e) { console.warn('[ohos-mnn] override init err', String(e)); }
      console.info('[ohos-gpu] [XEG-SR] XEngine super-resolution service listening on 127.0.0.1:' + listenPort);
    });
  };
  tryListen();
}

// === 动态超分 IPC：渲染端逐帧直调 X 引擎 native bridge（不经 HTTP 往返与 JPEG 编解码）===
// 渲染进程传 RGBA 帧缓冲（Uint8Array/Uint8ClampedArray/ArrayBuffer），直接喂给 bridge.upscale，
// 返回同一布局（RGBA）的 ArrayBuffer；通道顺序与 y 方向均与输入一致（bridge 输出按 GL framebuffer 行序）。
let srIpcInstalled = false;
function installIpc(ipcMain) {
  if (!ipcMain || srIpcInstalled) return;
  srIpcInstalled = true;
  ipcMain.handle('ohos-sr-frame', async (_event, input, width, height, outWidth, outHeight, mode, sharp) => {
    try {
      const bridge = loadBridge();
      if (!bridge) return { ok: false, error: loadError || 'bridge unavailable' };
      const w = Number(width) | 0;
      const h = Number(height) | 0;
      const ow = Number(outWidth) | 0;
      const oh = Number(outHeight) | 0;
      const MAX_DIM = 4096;
      if (!(w > 1 && h > 1 && ow > 1 && oh > 1) || w > MAX_DIM || h > MAX_DIM || ow > MAX_DIM || oh > MAX_DIM) {
        return { ok: false, error: 'invalid frame size' };
      }
      let src = null;
      if (input instanceof ArrayBuffer) src = new Uint8Array(input);
      else if (ArrayBuffer.isView(input)) src = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      if (!src) return { ok: false, error: 'invalid input buffer' };
      if (src.byteLength < w * h * 4) return { ok: false, error: 'input buffer too small' };
      const oW = ow & ~1;
      const oH = oh & ~1;
      const hasNeural2 = extensions.includes('XEG_neural_upscale2');
      const isWideOrUnaligned = Math.max(w / h, h / w) > 1.35 || (w % 16 !== 0) || (h % 16 !== 0);
      let useMode = (mode === 'spatial' || mode === 'neural2' || mode === 'temporal')
        ? mode
        : ((hasNeural2 && !isWideOrUnaligned) ? 'neural2' : 'spatial');
      if (useMode === 'temporal' && !extensions.includes('XEG_temporal_upscale')) {
        useMode = (hasNeural2 && !isWideOrUnaligned) ? 'neural2' : 'spatial';
      }
      const sharpVal = typeof sharp === 'number' && Number.isFinite(sharp)
        ? Math.min(1, Math.max(0, sharp))
        : (useMode === 'spatial' ? 0.45 : 0.2);
      let r = bridge.upscale(src, w, h, oW, oH, useMode, sharpVal);
      if ((!r || !r.ok || !r.data || r.nonZeroSamples === 0) && useMode !== 'spatial') {
        useMode = 'spatial';
        r = bridge.upscale(src, w, h, oW, oH, 'spatial', 0.45);
      }
      if (!r || !r.ok || !r.data || r.nonZeroSamples === 0) {
        return { ok: false, error: 'upscale failed glErr=' + (r && r.glError) };
      }
      const view = ArrayBuffer.isView(r.data)
        ? new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength)
        : new Uint8Array(r.data);
      // 复制到独立的 ArrayBuffer 再回传（IPC structured clone 会再拷一次，但避免暴露 Buffer 池里的大 slab）。
      const out = new ArrayBuffer(view.byteLength);
      new Uint8Array(out).set(view);
      return { ok: true, width: oW, height: oH, mode: useMode, renderMs: r.renderMs, data: out };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });
  console.info('[ohos-gpu] [XEG-SR] ohos-sr-frame IPC handler installed');
}

module.exports = {
  startServer,
  loadBridge,
  installIpc,
  getToken: () => SR_TOKEN,
  getPort: () => listenPort,
  isAllowedSrOrigin,
  hasValidSrToken,
  isBlockedSsrfUrl,
};
