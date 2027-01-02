// 内嵌 libmpv 桥：让上游 Folia 的 mpv HiFi 状态机与 IPC 客户端原样运行在内嵌 libmpv 上。
// 鸿蒙应用沙箱禁止 exec 外部二进制，因此通过 NAPI 桥直接驱动 libmpv.so，并用标准 Duplex 模拟 fd://3 IPC socket。
'use strict';

const Module = require('module');
const { EventEmitter } = require('events');
const { PassThrough, Duplex, Readable } = require('stream');
const nodeHttp = require('http');
const nodeHttps = require('https');

const EMBED_PATH = 'folia://embedded-mpv';
const EMBED_VERSION = '0.41.0';

let bridge = null;
let loadErr = null;
let audioRoute = null;
let audioRouteErr = null;
let selectedOhosDevice = 'auto';
let selectedOhosExclusive = false;
let appliedOhosDevice = null;
let appliedOhosExclusive = false;
let lastOhosDeviceList = { devices: [], enhancedRoutingSupported: false };
let activeMpvHandle = null;
let activeMpvBridgeApi = null;

function setLiveVolume(percent, muted) {
  if (!activeMpvHandle || !activeMpvBridgeApi || typeof activeMpvBridgeApi.setPropAsync !== 'function') {
    return { ok: false, reason: 'no_active_mpv' };
  }
  const rawPct = Number(percent);
  if (!Number.isFinite(rawPct)) {
    return { ok: false, reason: 'invalid_percent' };
  }
  const pct = Math.max(0, Math.min(100, rawPct));
  const isMuted = Boolean(muted);
  // 与上游 Folia 一致：mpv 的 volume 按立方根曲线映射（应用 50% -> mpv 79.37）
  const mpvVol = isMuted ? 0 : Math.cbrt(pct / 100) * 100;
  try {
    const rcV = activeMpvBridgeApi.setPropAsync(activeMpvHandle, 990001, 'volume', toArgStr(mpvVol));
    const rcM = activeMpvBridgeApi.setPropAsync(activeMpvHandle, 990002, 'mute', isMuted ? 'yes' : 'no');
    return { ok: rcV >= 0 && rcM >= 0, mpvVol: Number(mpvVol.toFixed(2)), muted: isMuted, rcV, rcM };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}
global.__ohosHifiSetLiveVolume = setLiveVolume;

function loadAudioRoute() {
  if (audioRoute || audioRouteErr) return audioRoute;
  const candidates = ['/data/storage/el1/bundle/libs/arm64/libohos_audio_route.so'];
  for (const p of candidates) {
    try {
      const m = { exports: {} };
      process.dlopen(m, p);
      audioRoute = m.exports;
      console.info('[ohos-hifi] libohos_audio_route loaded OK from ' + p);
      return audioRoute;
    } catch (e) {
      audioRouteErr = String((e && e.message) || e);
      console.warn('[ohos-hifi] libohos_audio_route load fail: ' + audioRouteErr);
    }
  }
  return null;
}

const MUSIC_OUTPUT_DEVICE_TYPES = new Set([2, 3, 4, 8, 22, 23, 25, 27, 28, 31]);
const NON_MUSIC_OHOS_KEY_RE = /^ohaudio\/type:(?:1|7|15|24|26|30)\//;

function isMusicPlaybackDevice(d) {
  if (!d || typeof d !== 'object') return false;
  const t = Number(d.type);
  if (!MUSIC_OUTPUT_DEVICE_TYPES.has(t)) return false;
  const tn = String(d.typeName || '');
  if (/通话|听筒|助听/.test(tn)) return false;
  return true;
}

function formatOhosDeviceLabel(d) {
  const rateLabel = d.maxSampleRate > 0 ? ` (${Math.round(d.maxSampleRate / 1000)}kHz)` : '';
  const prefTag = d.preferred ? ' [当前默认]' : '';
  const rawName = (d.name || '').trim();
  if (d.isUsb) {
    return rawName ? `USB 声卡 · ${rawName}${rateLabel}${prefTag}` : `USB 声卡${rateLabel}${prefTag}`;
  }
  if (d.type === 31) {
    return rawName && rawName !== d.displayName ? `星闪耳机 · ${rawName}${rateLabel}${prefTag}` : `星闪耳机${rateLabel}${prefTag}`;
  }
  if (d.type === 8) {
    return rawName && rawName !== d.displayName ? `蓝牙耳机 · ${rawName}${rateLabel}${prefTag}` : `蓝牙耳机${rateLabel}${prefTag}`;
  }
  if (d.type === 2) {
    return `本机扬声器${rateLabel}${prefTag}`;
  }
  const typePrefix = (d.typeName || '音频输出').trim();
  if (rawName && rawName !== d.displayName) {
    return `${typePrefix} · ${rawName}${rateLabel}${prefTag}`;
  }
  return `${typePrefix}${rateLabel}${prefTag}`;
}

function queryOhosRawDevices() {
  const ar = loadAudioRoute();
  if (!ar || typeof ar.listOutputDevices !== 'function') return null;
  try {
    const raw = ar.listOutputDevices();
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || !parsed.ok || !Array.isArray(parsed.devices)) return null;
    lastOhosDeviceList = {
      devices: parsed.devices,
      enhancedRoutingSupported: Boolean(parsed.enhancedRoutingSupported),
    };
    return lastOhosDeviceList;
  } catch (e) {
    console.warn('[ohos-hifi] queryOhosRawDevices err: ' + String((e && e.message) || e));
    return null;
  }
}

function getOhosOutputDevices() {
  const info = queryOhosRawDevices();
  if (!info) return null;
  try {
    const out = [{ name: 'auto', description: '跟随系统默认输出', driver: 'auto', direct: false }];
    // USB / 数字直连设备排在前面，并过滤非音乐/通话类设备（听筒/蓝牙通话/助听器/配件等）
    const sorted = info.devices.filter(isMusicPlaybackDevice).sort((a, b) => {
      if (Boolean(a.isUsb) !== Boolean(b.isUsb)) return a.isUsb ? -1 : 1;
      if (Boolean(a.direct) !== Boolean(b.direct)) return a.direct ? -1 : 1;
      if (Boolean(a.preferred) !== Boolean(b.preferred)) return a.preferred ? -1 : 1;
      return 0;
    });
    let hasUsbEntry = false;
    for (const d of sorted) {
      if (d.isUsb) hasUsbEntry = true;
      const stableKey = (typeof d.stableKey === 'string' && d.stableKey)
        ? d.stableKey
        : `ohaudio/type:${d.type}/default`;
      out.push({
        name: stableKey,
        description: formatOhosDeviceLabel(d),
        driver: 'ohaudio',
        direct: Boolean(d.direct || d.isUsb),
      });
    }
    if (!hasUsbEntry && global.__ohosUsbDac && typeof global.__ohosUsbDac.listDevices === 'function') {
      try {
        const listed = global.__ohosUsbDac.listDevices();
        const stUsb = typeof global.__ohosUsbDac.getStatus === 'function' ? global.__ohosUsbDac.getStatus() : {};
        const usbDevs = (listed && Array.isArray(listed.devices)) ? listed.devices : [];
        for (let i = 0; i < usbDevs.length; i++) {
          const u = usbDevs[i];
          if (!u || !u.deviceName) continue;
          const tag = (stUsb && stUsb.directModeEnabled && stUsb.acClaimed) ? ' [USB 独占]' : (u.hasPermission ? ' [USB 直连]' : '');
          const desc = u.productName ? `USB 声卡 · ${u.productName}${tag}` : `USB 声卡 · ${u.deviceName}${tag}`;
          out.splice(1 + i, 0, {
            name: `usb-uac2/${u.deviceName}`,
            description: desc,
            driver: 'usb-uac2',
            direct: true,
          });
        }
      } catch (_) {}
    }
    return out;
  } catch (e) {
    console.warn('[ohos-hifi] getOhosOutputDevices err: ' + String((e && e.message) || e));
    return null;
  }
}

function normalizeAndResolveOhosDevice(deviceName) {
  if (typeof deviceName !== 'string' || !deviceName || deviceName === 'auto') return 'auto';
  if (NON_MUSIC_OHOS_KEY_RE.test(deviceName)) return 'auto';
  const legacyMatch = /^ohaudio\/dev:(\d+)$/.exec(deviceName);
  if (legacyMatch) {
    const num = Number(legacyMatch[1]);
    const info = queryOhosRawDevices() || lastOhosDeviceList;
    const allowed = info.devices.filter(isMusicPlaybackDevice);
    const exact = allowed.find((d) => Number(d.id) === num);
    if (exact && exact.stableKey) return exact.stableKey;
    const usb = allowed.find((d) => Boolean(d.isUsb));
    if (usb && usb.stableKey) return usb.stableKey;
    return 'auto';
  }
  return deviceName;
}

function releaseOhosExclusiveSession() {
  const ar = loadAudioRoute();
  if (!ar || typeof ar.setExclusiveSession !== 'function') return;
  if (!appliedOhosExclusive) return;
  try {
    const res = JSON.parse(ar.setExclusiveSession(false));
    console.info('[ohos-hifi] release setExclusiveSession(false) -> ' + JSON.stringify(res));
  } catch (e) {
    console.warn('[ohos-hifi] release setExclusiveSession err: ' + String((e && e.message) || e));
  }
  appliedOhosExclusive = false;
}

function wantsUsbDirect(deviceName) {
  const s = String(deviceName || 'auto');
  return s === 'auto' || s.startsWith('usb-uac2/') || /^ohaudio\/type:(?:22|25)\//.test(s);
}

function applyOhosDeviceAndExclusive(deviceName, exclusive, opts = {}) {
  const ar = loadAudioRoute();
  if (!ar) return;
  const forceDevice = Boolean(opts && opts.forceDevice);
  const forceExclusive = Boolean(opts && opts.forceExclusive);

  if (typeof deviceName === 'string') {
    const resolvedDev = normalizeAndResolveOhosDevice(deviceName);
    selectedOhosDevice = resolvedDev;
    if (resolvedDev.startsWith('usb-uac2/')) {
      const usbName = resolvedDev.slice('usb-uac2/'.length);
      if (usbName && global.__ohosUsbDac && typeof global.__ohosUsbDac.setDirectEnabled === 'function'
          && typeof global.__ohosUsbDac.isDirectReady === 'function' && !global.__ohosUsbDac.isDirectReady()) {
        void global.__ohosUsbDac.setDirectEnabled(true, usbName).catch(() => {});
      }
      appliedOhosDevice = resolvedDev;
    } else if (forceDevice || resolvedDev !== appliedOhosDevice) {
      try {
        const res = JSON.parse(ar.selectOutputDevice(resolvedDev));
        console.info('[ohos-hifi] selectOutputDevice(' + resolvedDev + ') -> ' + JSON.stringify(res));
        if (res && res.ok) {
          appliedOhosDevice = resolvedDev;
        }
      } catch (e) {
        console.warn('[ohos-hifi] selectOutputDevice err: ' + String((e && e.message) || e));
      }
    }
  }

  if (typeof exclusive === 'boolean') {
    const suppressForUsb = Boolean(opts && opts.suppressExclusiveForUsbDirect);
    selectedOhosExclusive = Boolean(exclusive);
    const effectiveExclusive = suppressForUsb ? false : selectedOhosExclusive;
    if (forceExclusive || effectiveExclusive !== appliedOhosExclusive) {
      try {
        const res = JSON.parse(ar.setExclusiveSession(effectiveExclusive));
        console.info('[ohos-hifi] setExclusiveSession(' + effectiveExclusive + ') -> ' + JSON.stringify(res));
        appliedOhosExclusive = Boolean(res && res.ok && res.active);
      } catch (e) {
        console.warn('[ohos-hifi] setExclusiveSession err: ' + String((e && e.message) || e));
      }
    }
  }
}

function loadBridge() {
  if (bridge || loadErr) return bridge;
  const candidates = [
    '/data/storage/el1/bundle/libs/arm64/libmpv_napi.so',
  ];
  for (const p of candidates) {
    try {
      const m = { exports: {} };
      process.dlopen(m, p);
      bridge = m.exports;
      console.info('[ohos-hifi] libmpv_napi loaded OK from ' + p);
      return bridge;
    } catch (e) {
      console.warn('[ohos-hifi] libmpv_napi load fail: ' + String((e && e.message) || e));
    }
  }
  loadErr = 'libmpv_napi unavailable';
  return null;
}

function runtimeStatus() {
  return {
    available: true,
    path: EMBED_PATH,
    version: EMBED_VERSION,
    source: 'bundled',
    errorCode: null,
    manualPathRejected: false,
    platform: process.platform,
    arch: process.arch || 'arm64',
    download: { supported: false, version: null, installedVersion: null, updateAvailable: false, installing: false },
    dopCapable: false,
  };
}

function toArgStr(v) {
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' && !Number.isInteger(v)) return String(Number(v.toFixed(4)));
  return String(v);
}

// 直接用 Node http/https 拉流（绕开 Chromium net.fetch 在并发 Range seek 时连带 ERR_ABORTED 的问题），
// 每条 Range 独立 socket，AbortSignal 只取消当前连接；首字节前失败且非客户端取消时自动重试。
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const isCallerAbort = (e, signal) => !!((signal && signal.aborted) || (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')));
const isTlsError = (e) => !!(e && e.code && /CERT|SSL|TLS/i.test(String(e.code)));

function toPlainHeaders(raw) {
  const out = {};
  for (const k of Object.keys(raw || {})) {
    const v = raw[k];
    if (v === undefined || v === null) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

function nodeHttpFetchOnce(url, init) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? nodeHttps : nodeHttp;
    let resRef = null;
    const signal = init && init.signal;

    const onAbort = () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      if (!settled) { settled = true; reject(err); }
      try { if (resRef) resRef.destroy(err); } catch (e) {}
      try { req.destroy(err); } catch (e) {}
    };
    const cleanupSignal = () => {
      try { if (signal) signal.removeEventListener('abort', onAbort); } catch (e) {}
    };

    const req = mod.request(u, {
      method: (init && init.method) || 'GET',
      headers: (init && init.headers) || {},
      agent: false,
      rejectUnauthorized: true,
    }, (res) => {
      resRef = res;
      settled = true;
      if (res.socket) res.socket.setTimeout(0);
      res.on('close', cleanupSignal);
      res.on('error', cleanupSignal);
      const status = res.statusCode || 502;
      if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && res.headers && res.headers.location) {
        cleanupSignal();
        res.resume();
        resolve({ __redirectLocation: String(res.headers.location), status });
        return;
      }
      if (status === 502 || status === 503 || status === 504) {
        cleanupSignal();
        res.resume();
        const err = new Error('upstream transient HTTP ' + status);
        err.retryableStatus = status;
        reject(err);
        return;
      }
      let body = null;
      if (status === 204 || status === 205 || status === 304) {
        res.resume();
      } else {
        body = Readable.toWeb(res);
      }
      try {
        resolve(new Response(body, {
          status,
          statusText: res.statusMessage || '',
          headers: toPlainHeaders(res.headers),
        }));
      } catch (e) {
        res.destroy();
        reject(e);
      }
    });

    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', (err) => {
      cleanupSignal();
      if (!settled) { settled = true; reject(err); }
    });
    req.setTimeout(8000, () => {
      if (!settled) {
        const err = new Error('upstream headers timeout (8s)');
        err.code = 'ETIMEDOUT';
        req.destroy(err);
      }
    });
    req.end();
  });
}

async function nodeHttpFetchWithRedirects(url, init, maxRedirects = 5) {
  let curUrl = String(url);
  let curHeaders = Object.assign({}, (init && init.headers) || {});
  let curMethod = (init && init.method) || 'GET';
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const curParsed = new URL(curUrl);
    if (curParsed.protocol !== 'http:' && curParsed.protocol !== 'https:') {
      throw new Error('unsupported protocol: ' + curParsed.protocol);
    }
    const res = await nodeHttpFetchOnce(curUrl, Object.assign({}, init || {}, { method: curMethod, headers: curHeaders }));
    if (res && res.__redirectLocation) {
      if (hop === maxRedirects) throw new Error('too many redirects (' + maxRedirects + ')');
      const prevOrigin = curParsed.origin;
      const nextUrl = new URL(res.__redirectLocation, curUrl).href;
      const nextParsed = new URL(nextUrl);
      if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
        throw new Error('unsupported redirect protocol: ' + nextParsed.protocol);
      }
      const nextOrigin = nextParsed.origin;
      if (nextOrigin !== prevOrigin) {
        const stripped = {};
        for (const k of Object.keys(curHeaders)) {
          const lk = k.toLowerCase();
          if (lk === 'authorization' || lk === 'cookie') continue;
          stripped[k] = curHeaders[k];
        }
        curHeaders = stripped;
      }
      if (res.status === 303 && curMethod !== 'GET' && curMethod !== 'HEAD') curMethod = 'GET';
      curUrl = nextUrl;
      continue;
    }
    return res;
  }
  throw new Error('too many redirects');
}

async function netFetchWithRetry(url, init) {
  const { net } = require('electron');
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (init && init.signal && init.signal.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
    }
    try {
      return await net.fetch(url, {
        method: (init && init.method) || 'GET',
        headers: (init && init.headers) || {},
        redirect: (init && init.redirect) || 'follow',
        signal: init && init.signal,
      });
    } catch (e) {
      lastErr = e;
      if (isCallerAbort(e, init && init.signal)) throw e;
      console.warn('[ohos-hifi-bridge] fallback net.fetch retry ' + (attempt + 1) + ': ' + String((e && e.message) || e));
      await sleepMs(250 * (attempt + 1));
    }
  }
  throw lastErr || new Error('net.fetch failed');
}

async function robustFetchFn(url, init) {
  const signal = init && init.signal;
  const range = (init && init.headers && (init.headers.Range || init.headers.range)) || null;
  const maxAttempts = 4;
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal && signal.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
    }
    try {
      const t0 = Date.now();
      const r = await nodeHttpFetchWithRedirects(url, init);
      console.info('[ohos-hifi-bridge] fetch ok status=' + r.status + ' range=' + JSON.stringify(range) + ' try=' + (attempt + 1) + ' ms=' + (Date.now() - t0));
      return r;
    } catch (e) {
      lastErr = e;
      if (isCallerAbort(e, signal)) throw e;
      console.warn('[ohos-hifi-bridge] fetch try ' + (attempt + 1) + ' failed: ' + String((e && e.message) || e) + ' code=' + (e && e.code || '') + ' range=' + JSON.stringify(range));
      if (isTlsError(e)) {
        return await netFetchWithRetry(url, init);
      }
      if (attempt < maxAttempts - 1) await sleepMs(200 * Math.pow(2, attempt));
    }
  }
  throw lastErr || new Error('fetch failed');
}

class MpvDuplexSocket extends Duplex {
  constructor(onLine) {
    super();
    this._buf = '';
    this._onLine = onLine;
    this._closedOut = false;
  }

  _read() {}

  _write(chunk, _enc, cb) {
    try {
      this._buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      let idx;
      while ((idx = this._buf.indexOf('\n')) >= 0) {
        const line = this._buf.slice(0, idx).trim();
        this._buf = this._buf.slice(idx + 1);
        if (line && this._onLine) this._onLine(line);
      }
    } catch (e) {
      return cb(e);
    }
    cb();
  }

  _final(cb) {
    cb();
    if (this._onEof) {
      try { this._onEof(); } catch (e) {}
    }
  }

  pushFromMpv(jsonStr) {
    if (this._closedOut || this.destroyed) return;
    try { this.push(Buffer.from(jsonStr + '\n', 'utf8')); } catch (e) {}
  }

  endFromMpv() {
    if (this._closedOut || this.destroyed) return;
    this._closedOut = true;
    try { this.push(null); } catch (e) {}
  }
}

function ohosSpawnMpv(cmd, args, opts) {
  const bridgeApi = loadBridge();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = new EventEmitter();
  child.stdout = stdout;
  child.stderr = stderr;
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;

  const log = (...a) => console.info('[ohos-hifi-mpv]', ...a);

  let handle = null;
  let destroyed = false;
  let exited = false;
  // ---- 真·比特完美 USB UAC2 直通状态 ----
  let directActive = false;
  let directStarting = false;
  let directPollTimer = null;
  let directStartTimer = null;
  let directEntryId = 1000;
  let directPendingCmd = null;
  let directPendingUrl = '';
  let directStartedSent = false;
  let directLastTimePos = -1;
  let directLastPaused = null;
  let directCachedVol = 100;
  let directCachedMuted = false;
  let directCachedLoop = false;
  let cachedPauseProp = false;
  let directPlayDispatched = false;
  let directLoadSeq = 0;
  let fallbackEntryMap = null; // { realId: number|null, virtualId: number }
  const observedById = new Map();
  const observedIdsByName = new Map();
  let directDeviceLabel = 'USB-DAC';
  let directCachedMpvVol = 100;
  let cachedHttpHeadersJson = '';
  let directInitialPaused = false;
  let directPendingSeekSec = -1;
  let ohaudioActive = false;
  let ohaudioLastCmd = null;
  let ohaudioLastUrl = '';
  let ohaudioLastPos = 0;
  let ohaudioLastPaused = false;
  let ohaudioLastLoop = false;
  let ohaudioEntryId = 0;

  const parseMpvHttpHeadersToJson = (val) => {
    if (val === null || val === undefined) return '';
    const items = Array.isArray(val)
      ? val.map((x) => String(x || ''))
      : String(val).split(/[\r\n]+/);
    const map = {};
    for (const raw of items) {
      const s = raw.trim();
      if (!s) continue;
      const idx = s.indexOf(':');
      if (idx <= 0) continue;
      const k = s.slice(0, idx).trim();
      const v = s.slice(idx + 1).trim();
      if (k) map[k] = v;
    }
    return Object.keys(map).length > 0 ? JSON.stringify(map) : '';
  };

  const stopDirectTimers = () => {
    if (directPollTimer) { clearInterval(directPollTimer); directPollTimer = null; }
    if (directStartTimer) { clearTimeout(directStartTimer); directStartTimer = null; }
  };

  const cleanupDirect = (opts) => {
    stopDirectTimers();
    const wasActive = directActive || directStarting;
    directActive = false;
    directStarting = false;
    directPlayDispatched = false;
    directPendingCmd = null;
    directPendingUrl = '';
    directStartedSent = false;
    directPendingSeekSec = -1;
    if (opts && opts.resetLoop === true) {
      directCachedLoop = false;
    }
    if (opts && opts.keepFallbackMap !== true) {
      fallbackEntryMap = null;
    }
    if (wasActive && global.__ohosUsbDacApi && typeof global.__ohosUsbDacApi.directStop === 'function') {
      try { global.__ohosUsbDacApi.directStop(); } catch (_) {}
    }
  };

  let triggerFallbackFn = null;
  let handoffOhaudioToDirectFn = null;
  const onDirectModeChanged = (enabled) => {
    if (enabled) {
      if (!directActive && !directStarting && typeof handoffOhaudioToDirectFn === 'function') {
        handoffOhaudioToDirectFn('direct mode enabled');
      }
      return;
    }
    if (directActive || directStarting) {
      log('direct mode disabled, falling back to ohaudio');
      if (typeof triggerFallbackFn === 'function') {
        triggerFallbackFn('direct mode disabled');
      } else {
        cleanupDirect();
      }
    }
  };
  global.__ohosHifiOnDirectModeChanged = onDirectModeChanged;

  const cleanupMpv = () => {
    if (destroyed) return;
    destroyed = true;
    cleanupDirect({ resetLoop: true });
    if (global.__ohosHifiOnDirectModeChanged === onDirectModeChanged) {
      delete global.__ohosHifiOnDirectModeChanged;
    }
    if (activeMpvHandle === handle) {
      activeMpvHandle = null;
      activeMpvBridgeApi = null;
    }
    if (handle && bridgeApi) {
      try { bridgeApi.destroy(handle); } catch (e) { log('destroy err: ' + String(e)); }
    }
    handle = null;
  };

  const emitExit = (code, signal) => {
    if (exited) return;
    exited = true;
    child.exitCode = code;
    child.signalCode = signal;
    try { socket.endFromMpv(); } catch (e) {}
    try { if (!socket.destroyed) socket.destroy(); } catch (e) {}
    setImmediate(() => {
      try { child.emit('exit', code, signal || null); } catch (e) {}
      try { child.emit('close', code, signal || null); } catch (e) {}
    });
  };

  const doStop = (code, signal) => {
    cleanupMpv();
    emitExit(code, signal);
  };

  const socket = new MpvDuplexSocket((line) => {
    if (destroyed || !handle || !bridgeApi) return;
    let msg = null;
    try { msg = JSON.parse(line); } catch (e) { return; }
    if (!msg || !Array.isArray(msg.command) || msg.command.length === 0) return;
    const cmdArr = msg.command;
    if (cmdArr[0] === 'loadfile' || cmdArr[0] === 'stop') {
      log('IPC cmd: ' + JSON.stringify(cmdArr).slice(0, 220));
    }
    const reqId = typeof msg.request_id === 'number' ? msg.request_id : 0;
    const c0 = String(cmdArr[0] || '');

    const reply = (err, data) => {
      const obj = { request_id: reqId, error: err || 'success' };
      if (data !== undefined) obj.data = data;
      socket.pushFromMpv(JSON.stringify(obj));
    };

    const pushProp = (name, data) => {
      const ids = observedIdsByName.get(name);
      if (!ids || ids.size === 0) return;
      for (const id of ids) {
        socket.pushFromMpv(JSON.stringify({ event: 'property-change', id, name, data }));
      }
    };

    const fallbackToOhaudio = (reason) => {
      const savedCmd = directPendingCmd;
      const savedUrl = directPendingUrl;
      const savedPos = directLastTimePos;
      const savedPaused = directStartedSent ? directLastPaused : directInitialPaused;
      const savedLoop = directCachedLoop;
      const savedEntryId = directEntryId;
      const myLoadSeq = ++directLoadSeq;
      log('USB UAC2 direct fallback -> ohaudio: ' + reason);
      cleanupDirect();
      fallbackEntryMap = { realId: null, virtualId: savedEntryId };
      const usbDacNow = global.__ohosUsbDacApi;
      const runFallback = async () => {
        if (usbDacNow && typeof usbDacNow.claimAudioControl === 'function') {
          try { usbDacNow.claimAudioControl(false); } catch (_) {}
        }
        if (usbDacNow && typeof usbDacNow.getDirectStatus === 'function') {
          for (let waited = 0; waited < 300; waited += 25) {
            if (destroyed || exited || directLoadSeq !== myLoadSeq) return;
            const st = usbDacNow.getDirectStatus();
            if (!st || (!st.asClaimed && !st.acClaimed)) break;
            await new Promise((r) => setTimeout(r, 25));
          }
        }
        if (destroyed || exited || directLoadSeq !== myLoadSeq || !handle || !bridgeApi || !savedCmd) return;
        applyOhosDeviceAndExclusive(selectedOhosDevice, selectedOhosExclusive, { forceDevice: selectedOhosDevice !== 'auto', forceExclusive: selectedOhosExclusive });
        bridgeApi.cmd(handle, ['set_property', 'loop-file', savedLoop ? 'inf' : 'no'], 0);
        bridgeApi.cmd(handle, ['set_property', 'pause', savedPaused ? 'yes' : 'no'], 0);
        let strArgs = savedCmd.map(toArgStr);
        if (savedPos > 0.5) {
          if (strArgs.length === 2) strArgs.push('replace');
          if (strArgs.length === 3) strArgs.push('-1');
          const optIdx = strArgs.findIndex((a, i) => i >= 3 && /(?:^|,)start=/.test(a));
          if (optIdx >= 0) {
            strArgs[optIdx] = strArgs[optIdx].replace(/(^|,)start=[\d.]+/, `$1start=${savedPos.toFixed(2)}`);
          } else {
            strArgs.push('start=' + savedPos.toFixed(2));
          }
        }
        const rc = bridgeApi.cmd(handle, strArgs, 0);
        if (rc < 0) log('fallback ohaudio loadfile rc=' + rc + ' url=' + savedUrl.slice(0, 120));
      };
      void runFallback();
    };
    triggerFallbackFn = fallbackToOhaudio;

    const handoffOhaudioToDirect = (reason) => {
      if (destroyed || exited || directActive || directStarting) return;
      if (!ohaudioActive || !ohaudioLastUrl) return;
      if (!wantsUsbDirect(selectedOhosDevice)) return;
      const usbDacNow = global.__ohosUsbDacApi;
      if (!usbDacNow || typeof usbDacNow.isDirectReady !== 'function' || !usbDacNow.isDirectReady()) return;
      const savedCmd = ohaudioLastCmd ? ohaudioLastCmd.slice() : ['loadfile', ohaudioLastUrl, 'replace'];
      const savedUrl = ohaudioLastUrl;
      const savedPos = Math.max(0, Number(ohaudioLastPos) || 0);
      const savedPaused = Boolean(ohaudioLastPaused);
      const savedLoop = Boolean(ohaudioLastLoop);
      const myLoadSeq = ++directLoadSeq;
      const myEntryId = ++directEntryId;
      log(`live handoff ohaudio/mpv -> USB UAC2 direct (${reason}) url=${savedUrl.slice(0, 120)} pos=${savedPos.toFixed(2)}s paused=${savedPaused}`);
      cleanupDirect();
      ohaudioActive = false;
      fallbackEntryMap = null;
      try { bridgeApi.cmd(handle, ['stop'], 0); } catch (_) {}
      releaseOhosExclusiveSession();
      directPendingCmd = savedCmd;
      directPendingUrl = savedUrl;
      directStarting = true;
      directPlayDispatched = false;
      directStartedSent = false;
      directInitialPaused = savedPaused;
      directCachedLoop = savedLoop;
      directLastTimePos = savedPos;
      directEntryId = myEntryId;
      const stBefore = usbDacNow.getStatus ? usbDacNow.getStatus() : {};
      const devLabel = stBefore.productName || stBefore.deviceName || 'USB-DAC';
      directDeviceLabel = devLabel;
      setTimeout(() => {
        if (destroyed || exited || !directStarting || directEntryId !== myEntryId || directLoadSeq !== myLoadSeq) return;
        const r = usbDacNow.directPlayUrl(savedUrl, cachedHttpHeadersJson, savedPos);
        if (!r || !r.ok) {
          fallbackToOhaudio((r && r.error) || 'handoff directPlayUrl failed');
          return;
        }
        directPlayDispatched = true;
        if (directInitialPaused) {
          try { usbDacNow.directSetPaused(true); } catch (_) {}
          directLastPaused = true;
        }
        if (directCachedLoop) {
          try { usbDacNow.directSetLoop(true); } catch (_) {}
        }
        if (directPendingSeekSec >= 0) {
          try { usbDacNow.directSeek(directPendingSeekSec); } catch (_) {}
          directPendingSeekSec = -1;
        }
        startDirectPolling(usbDacNow, myEntryId, devLabel);
      }, 80);
    };
    handoffOhaudioToDirectFn = handoffOhaudioToDirect;

    const startDirectPolling = (usbDac, myEntryId, devLabel) => {
      stopDirectTimers();
      let directStatsTicks = 0;
      let lastLoggedUnderruns = 0;
      let lastLoggedZeroPkts = 0;
      let lastLoggedIsoErrs = 0;
      directStartTimer = setTimeout(() => {
        if (directStarting && !directStartedSent) {
          const st = usbDac.getDirectStatus();
          fallbackToOhaudio('start timeout (state=' + (st && st.state) + ' err=' + (st && st.lastDirectError) + ')');
        }
      }, 4500);
      if (directStartTimer && typeof directStartTimer.unref === 'function') directStartTimer.unref();

      directPollTimer = setInterval(() => {
        if (destroyed || exited || (!directActive && !directStarting)) {
          stopDirectTimers();
          return;
        }
        const st = usbDac.getDirectStatus();
        if (!st) return;
        if (st.state === 'failed') {
          fallbackToOhaudio(st.lastDirectError || 'direct worker failed');
          return;
        }
        if (st.state === 'stopped' || st.state === 'idle') {
          log('USB UAC2 externally stopped (state=' + st.state + ') entry=' + myEntryId);
          fallbackToOhaudio('direct worker stopped unexpectedly (' + st.state + ')');
          return;
        }
        if (st.state === 'playing' && !directStartedSent) {
          directStartedSent = true;
          directStarting = false;
          directActive = true;
          if (directStartTimer) { clearTimeout(directStartTimer); directStartTimer = null; }
          log(`USB UAC2 bit-perfect PLAYING: ${st.codec} ${st.inSampleRate}Hz/${st.inBits}b -> DAC locked ${st.lockedSampleRate}Hz/${st.outBits}b (alt=${st.activeAlt} sub=${st.subslotSize || 0}B/${st.bitResolution || 0}b bm=0x${Number(st.bmFormats || 0).toString(16)} ep=0x${Number(st.outEp || 0).toString(16)} mp=${st.outMaxPacket || 0} iv=${st.outInterval || 0} spd=${st.usbSpeed ?? -1} hs=${Boolean(st.isHighSpeed)} caps=0x${Number(st.usbCaps || 0).toString(16)} urb=${st.urbCount || 0}x${st.urbPkts || 0} mem=${st.isoMemMode || ''} pps=${st.pktsPerSec || 0} fbEp=0x${Number(st.fbEp || 0).toString(16)} fb=${Number(st.fbRateHz).toFixed(1)}Hz) fu=[${st.fuReadback || ''}] alts=[${st.altSummary || ''}] prevSr=${st.prevSampleRate || 0} clkV=${st.clockValid ?? -1} mmE=${st.mmapErrno || 0} topo=[${st.acTopoSummary || ''}]`);
          socket.pushFromMpv(JSON.stringify({ event: 'start-file', playlist_entry_id: myEntryId }));
          socket.pushFromMpv(JSON.stringify({ event: 'file-loaded' }));
          const chLayout = st.inChannels === 1 ? 'mono' : 'stereo';
          pushProp('current-ao', 'usb-uac2');
          pushProp('audio-device', `usb-uac2/${devLabel || 'DAC'}`);
          pushProp('audio-params', {
            samplerate: st.inSampleRate,
            'channel-count': st.inChannels,
            channels: chLayout,
            format: st.inFormat || 's32',
          });
          pushProp('audio-out-params', {
            samplerate: st.lockedSampleRate,
            'channel-count': st.inChannels,
            channels: chLayout,
            format: st.outFormat || 's32',
          });
          if (st.duration > 0) pushProp('duration', st.duration);
          pushProp('pause', Boolean(st.paused));
          pushProp('paused-for-cache', false);
          pushProp('loop-file', directCachedLoop ? 'inf' : 'no');
          pushProp('time-pos', Number(st.timePos || 0));
          pushProp('eof-reached', false);
          pushProp('playlist-pos', 0);
          pushProp('playlist-count', 1);
          socket.pushFromMpv(JSON.stringify({ event: 'playback-restart' }));
          directLastTimePos = Number(st.timePos || 0);
          directLastPaused = Boolean(st.paused);
          return;
        }
        if (directActive && directStartedSent) {
          directStatsTicks += 1;
          const isoErrs = Number(st.isoUrbErrCount || 0) + Number(st.isoPktErrCount || 0);
          const underrunsNow = Number(st.underruns || 0);
          const zeroPktsNow = Number(st.zeroFillPkts || 0);
          const shouldLogPeriodic = directStatsTicks === 20 || (directStatsTicks > 20 && (directStatsTicks - 20) % 75 === 0);
          const shouldLogSpike = (underrunsNow - lastLoggedUnderruns) >= 20
            || (zeroPktsNow - lastLoggedZeroPkts) >= 20
            || isoErrs > lastLoggedIsoErrs;
          if (shouldLogPeriodic || shouldLogSpike) {
            lastLoggedUnderruns = underrunsNow;
            lastLoggedZeroPkts = zeroPktsNow;
            lastLoggedIsoErrs = isoErrs;
            log(`USB UAC2 direct stats: pos=${Number(st.timePos || 0).toFixed(2)}s isoPkts=${st.isoPacketsSent || 0} urbs=${st.isoUrbsCompleted || 0} urbErr=${st.isoUrbErrCount || 0} pktOk=${st.isoPktOkCount || 0} pktErr=${st.isoPktErrCount || 0} lastUrbSt=${st.lastIsoUrbStatus || 0} lastPktSt=${st.lastIsoPktStatus || 0} act=${st.lastIsoActualLen || 0}/${st.lastIsoReqLen || 0} urbAct=${st.lastUrbTotalActual || 0}/${st.lastUrbTotalReq || 0} sf=${st.lastIsoStartFrame || 0} underruns=${underrunsNow} zeroPkts=${zeroPktsNow} ringB=${st.ringAvailBytes || 0} fb=${st.fbPackets || 0}/${st.fbErrCount || 0}(st=${st.lastFbStatus || 0}) fbHz=${Number(st.fbRateHz || 0).toFixed(1)} decFrames=${st.decFramesDecoded || 0} decErr=${st.decReadErrCount || 0} peak=${st.pcmPeakAbs || 0} isoPeak=${st.isoPeakAbs || 0} livePeak=${st.recentIsoPeakAbs || 0} isoHex=${st.isoSampleHex || ''} paused=${Boolean(st.paused)}`);
          }
          if (Math.abs(Number(st.timePos || 0) - directLastTimePos) >= 0.08) {
            directLastTimePos = Number(st.timePos || 0);
            pushProp('time-pos', directLastTimePos);
          }
          if (Boolean(st.paused) !== directLastPaused) {
            directLastPaused = Boolean(st.paused);
            pushProp('pause', directLastPaused);
          }
          if (st.eofReached) {
            log('USB UAC2 EOF reached entry=' + myEntryId);
            cleanupDirect();
            pushProp('eof-reached', true);
            socket.pushFromMpv(JSON.stringify({ event: 'end-file', reason: 'eof', playlist_entry_id: myEntryId }));
          }
        }
      }, 120);
      if (directPollTimer && typeof directPollTimer.unref === 'function') directPollTimer.unref();
    };

    try {
      if (c0 === 'set_property' && cmdArr.length >= 3) {
        const sp = String(cmdArr[1] || '');
        const sv = cmdArr[2];
        if (sp === 'http-header-fields') {
          cachedHttpHeadersJson = parseMpvHttpHeadersToJson(sv);
        } else if (sp === 'pause') {
          cachedPauseProp = sv === true || sv === 'yes' || sv === 1;
          ohaudioLastPaused = cachedPauseProp;
        } else if (sp === 'loop-file') {
          directCachedLoop = sv !== false && sv !== 'no' && sv !== 0 && sv !== undefined;
          ohaudioLastLoop = directCachedLoop;
        }
      }
      if (c0 === 'stop') {
        directLoadSeq++;
        ohaudioActive = false;
        ohaudioLastCmd = null;
        ohaudioLastUrl = '';
        ohaudioLastPos = 0;
        global.__ohosLastHifiStreamUrl = null;
      }
      const usbDac = global.__ohosUsbDacApi;
      if (c0 === 'loadfile' && cmdArr.length >= 2) {
        const loadUrl = String(cmdArr[1] || '');
        const loadMode = cmdArr.length >= 3 ? String(cmdArr[2] || 'replace') : 'replace';
        const isAppend = loadMode.startsWith('append');
        if (!isAppend) {
          directLoadSeq++;
          fallbackEntryMap = null;
          if (/^https?:\/\//i.test(loadUrl) && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(loadUrl)) {
            global.__ohosLastHifiStreamUrl = { url: loadUrl, ts: Date.now() };
          } else {
            global.__ohosLastHifiStreamUrl = null;
          }
        }
        if (isAppend && (directActive || directStarting)) {
          reply('unsupported');
          return;
        }
        const allowUsbDirect = wantsUsbDirect(selectedOhosDevice);
        if (!isAppend && allowUsbDirect && usbDac && typeof usbDac.isDirectReady === 'function' && usbDac.isDirectReady()) {
          let startSec = 0;
          let initPaused = cachedPauseProp;
          for (let i = 3; i < cmdArr.length; i++) {
            const opt = cmdArr[i];
            if (typeof opt === 'string') {
              const m = /(?:^|,)start=([\d.]+)/.exec(opt);
              if (m) startSec = Number(m[1]) || 0;
              if (/(?:^|,)pause=(?:yes|true|1)(?:,|$)/i.test(opt)) initPaused = true;
              else if (/(?:^|,)pause=(?:no|false|0)(?:,|$)/i.test(opt)) initPaused = false;
            } else if (opt && typeof opt === 'object') {
              if (opt.start !== undefined) startSec = Number(opt.start) || 0;
              if (opt.pause === true || opt.pause === 'yes' || opt.pause === 1 || opt.pause === 'true') initPaused = true;
              else if (opt.pause === false || opt.pause === 'no' || opt.pause === 0 || opt.pause === 'false') initPaused = false;
            }
          }
          cleanupDirect();
          ohaudioActive = false;
          try { bridgeApi.cmd(handle, ['stop'], 0); } catch (_) {}
          releaseOhosExclusiveSession();
          directPendingCmd = cmdArr.slice();
          directPendingUrl = loadUrl;
          directStarting = true;
          directPlayDispatched = false;
          directStartedSent = false;
          directInitialPaused = initPaused;
          directLastTimePos = startSec;
          const myEntryId = ++directEntryId;
          const stBefore = usbDac.getStatus ? usbDac.getStatus() : {};
          const devLabel = stBefore.productName || stBefore.deviceName || 'USB-DAC';
          directDeviceLabel = devLabel;
          reply('success', { playlist_entry_id: myEntryId });
          setTimeout(() => {
            if (destroyed || exited || !directStarting || directEntryId !== myEntryId) return;
            const r = usbDac.directPlayUrl(loadUrl, cachedHttpHeadersJson, startSec);
            if (!r || !r.ok) {
              fallbackToOhaudio((r && r.error) || 'directPlayUrl failed');
              return;
            }
            directPlayDispatched = true;
            if (directInitialPaused) {
              try { usbDac.directSetPaused(true); } catch (_) {}
              directLastPaused = true;
            }
            if (directCachedLoop) {
              try { usbDac.directSetLoop(true); } catch (_) {}
            }
            if (directPendingSeekSec >= 0) {
              try { usbDac.directSeek(directPendingSeekSec); } catch (_) {}
              directPendingSeekSec = -1;
            }
            startDirectPolling(usbDac, myEntryId, devLabel);
          }, 80);
          return;
        }
        if (!isAppend && allowUsbDirect && usbDac && typeof usbDac.isDirectEnabled === 'function' && usbDac.isDirectEnabled()) {
          if (typeof usbDac.autoPromptIfNeeded === 'function') usbDac.autoPromptIfNeeded();
        }
        if (!isAppend && (directActive || directStarting)) {
          cleanupDirect();
        }
      }

      if ((directActive || directStarting) && usbDac) {
        if (c0 === 'stop') {
          cleanupDirect();
          reply('success');
          socket.pushFromMpv(JSON.stringify({ event: 'end-file', reason: 'stop', playlist_entry_id: directEntryId }));
          return;
        }
        if (c0 === 'seek' && cmdArr.length >= 2) {
          const rawDelta = Number(cmdArr[1]) || 0;
          const mode = String(cmdArr[2] || 'absolute').toLowerCase();
          let sec = rawDelta;
          if (mode === 'relative' || mode === 'relative+exact' || mode === 'relative+keyframes') {
            const dsNow = usbDac.getDirectStatus ? usbDac.getDirectStatus() : null;
            const curPos = (dsNow && Number.isFinite(Number(dsNow.timePos)))
              ? Number(dsNow.timePos)
              : (directLastTimePos >= 0 ? directLastTimePos : 0);
            sec = curPos + rawDelta;
          }
          sec = Math.max(0, sec);
          if (directStarting && !directPlayDispatched) {
            directPendingSeekSec = sec;
          } else {
            usbDac.directSeek(sec);
          }
          directLastTimePos = sec;
          reply('success');
          pushProp('time-pos', sec);
          socket.pushFromMpv(JSON.stringify({ event: 'playback-restart' }));
          return;
        }
        if (c0 === 'set_property' && cmdArr.length >= 3) {
          const prop = String(cmdArr[1] || '');
          const val = cmdArr[2];
          if (prop === 'pause') {
            const p = val === true || val === 'yes' || val === 1;
            if (directStarting && !directPlayDispatched) {
              directInitialPaused = p;
            } else {
              usbDac.directSetPaused(p);
            }
            directLastPaused = p;
            pushProp('pause', p);
            reply('success');
            return;
          }
          if (prop === 'loop-file') {
            const loopOn = val !== false && val !== 'no' && val !== 0 && val !== undefined;
            directCachedLoop = loopOn;
            usbDac.directSetLoop(loopOn);
            pushProp('loop-file', loopOn ? 'inf' : 'no');
            reply('success');
            return;
          }
          if (prop === 'volume') {
            const rawVol = Number(val);
            if (!Number.isFinite(rawVol)) {
              reply('error running command');
              return;
            }
            const mpvVol = Math.max(0, Math.min(150, rawVol));
            directCachedMpvVol = mpvVol;
            // 不在此处下发 usbDac.setHardwareVolume：mpvSession 在软件音量关闭时固定下发 100，
            // 会覆盖/炸耳 W2 硬件音量；真实 0..100 线性硬件音量由渲染端 useUsbHwVolumeStore 与 HID 桥统一驱动。
            pushProp('volume', mpvVol);
            reply('success');
            return;
          }
          if (prop === 'mute') {
            const muted = val === true || val === 'yes' || val === 1;
            directCachedMuted = muted;
            const lastPct = typeof usbDac.getLastHwVolPct === 'function' ? usbDac.getLastHwVolPct() : -1;
            if (lastPct >= 0) {
              directCachedVol = lastPct;
              usbDac.setHardwareVolume(lastPct, muted);
            } else if (typeof usbDac.syncCurrentAppVolumeToHw === 'function') {
              usbDac.syncCurrentAppVolumeToHw(muted);
            }
            pushProp('mute', muted);
            reply('success');
            return;
          }
        }
        if (c0 === 'get_property' && cmdArr.length >= 2) {
          const prop = String(cmdArr[1] || '');
          const ds = usbDac.getDirectStatus();
          if (prop === 'current-ao') { reply('success', 'usb-uac2'); return; }
          if (prop === 'audio-device') { reply('success', `usb-uac2/${directDeviceLabel || 'DAC'}`); return; }
          if (prop === 'time-pos') { reply('success', Number(ds.timePos || 0)); return; }
          if (prop === 'duration') { reply('success', Number(ds.duration || 0)); return; }
          if (prop === 'pause') { reply('success', Boolean(ds.paused)); return; }
          if (prop === 'mute') { reply('success', Boolean(directCachedMuted)); return; }
          if (prop === 'paused-for-cache') { reply('success', false); return; }
          if (prop === 'loop-file') { reply('success', directCachedLoop ? 'inf' : 'no'); return; }
          if (prop === 'eof-reached') { reply('success', Boolean(ds.eofReached)); return; }
          if (prop === 'volume') { reply('success', directCachedMpvVol); return; }
          if (prop === 'track-list') {
            reply('success', [{
              id: 1,
              type: 'audio',
              selected: true,
              codec: ds.codec || 'pcm',
              'codec-desc': ds.codec || 'USB UAC2 Direct',
              decoder: 'ffmpeg-usb-uac2',
              'demux-samplerate': Number(ds.inSampleRate || 0),
              'demux-channel-count': Number(ds.inChannels || 2),
              'demux-bitrate': 0,
              'format-name': ds.inFormat || '',
            }]);
            return;
          }
          if (prop === 'audio-params') { reply('success', { samplerate: ds.inSampleRate, 'channel-count': ds.inChannels, channels: ds.inChannels === 1 ? 'mono' : 'stereo', format: ds.inFormat }); return; }
          if (prop === 'audio-out-params') { reply('success', { samplerate: ds.lockedSampleRate, 'channel-count': ds.inChannels, channels: ds.inChannels === 1 ? 'mono' : 'stereo', format: ds.outFormat }); return; }
        }
      }

      if (c0 === 'observe_property' && cmdArr.length >= 3) {
        const obsId = Number(cmdArr[1]);
        const obsName = String(cmdArr[2]);
        observedById.set(obsId, obsName);
        if (!observedIdsByName.has(obsName)) observedIdsByName.set(obsName, new Set());
        observedIdsByName.get(obsName).add(obsId);
        const rc = bridgeApi.observe(handle, obsId, obsName);
        if (rc < 0) reply('error running command'); else reply('success');
      } else if (c0 === 'unobserve_property' && cmdArr.length >= 2) {
        const obsId = Number(cmdArr[1]);
        const obsName = observedById.get(obsId);
        if (obsName) {
          observedById.delete(obsId);
          const set = observedIdsByName.get(obsName);
          if (set) {
            set.delete(obsId);
            if (set.size === 0) observedIdsByName.delete(obsName);
          }
        }
        const rc = bridgeApi.unobserve(handle, obsId);
        if (rc < 0) reply('error running command'); else reply('success');
      } else if (c0 === 'get_property' && cmdArr.length >= 2) {
        const rc = bridgeApi.getPropAsync(handle, reqId, String(cmdArr[1]));
        if (rc < 0) reply('property unavailable');
      } else if (c0 === 'set_property' && cmdArr.length >= 3) {
        const rc = bridgeApi.setPropAsync(handle, reqId, String(cmdArr[1]), toArgStr(cmdArr[2]));
        reply(rc < 0 ? 'error running command' : 'success');
      } else if (c0 === 'request_log_messages') {
        if (typeof bridgeApi.requestLog === 'function') bridgeApi.requestLog(handle, String(cmdArr[1] || 'warn'));
        reply('success');
      } else if (c0 === 'quit') {
        cleanupDirect({ resetLoop: true });
        reply('success');
        setImmediate(() => doStop(0, null));
      } else {
        const strArgs = cmdArr.map(toArgStr);
        if (c0 === 'loadfile' && cmdArr.length >= 2) {
          const loadUrl = String(cmdArr[1] || '');
          const loadMode = cmdArr.length >= 3 ? String(cmdArr[2] || 'replace') : 'replace';
          const isAppend = loadMode.startsWith('append');
          if (!isAppend) {
            ohaudioActive = true;
            ohaudioLastCmd = cmdArr.slice();
            ohaudioLastUrl = loadUrl;
            ohaudioLastPos = 0;
            ohaudioLastPaused = cachedPauseProp;
            ohaudioLastLoop = directCachedLoop;
            for (let i = 3; i < cmdArr.length; i++) {
              const opt = cmdArr[i];
              if (typeof opt === 'string') {
                const m = /(?:^|,)start=([\d.]+)/.exec(opt);
                if (m) ohaudioLastPos = Number(m[1]) || 0;
                if (/(?:^|,)pause=(?:yes|true|1)(?:,|$)/i.test(opt)) ohaudioLastPaused = true;
                else if (/(?:^|,)pause=(?:no|false|0)(?:,|$)/i.test(opt)) ohaudioLastPaused = false;
              } else if (opt && typeof opt === 'object') {
                if (opt.start !== undefined) ohaudioLastPos = Number(opt.start) || 0;
                if (opt.pause === true || opt.pause === 'yes' || opt.pause === 1 || opt.pause === 'true') ohaudioLastPaused = true;
                else if (opt.pause === false || opt.pause === 'no' || opt.pause === 0 || opt.pause === 'false') ohaudioLastPaused = false;
              }
            }
            const acHeld = Boolean(usbDac && usbDac.getStatus && usbDac.getStatus().acClaimed);
            if (acHeld) {
              const myLoadSeq = directLoadSeq;
              log('releasing USB AC before ohaudio/mpv loadfile: ' + loadUrl.slice(0, 120));
              try { if (typeof usbDac.directStop === 'function') usbDac.directStop(); } catch (_) {}
              try { if (typeof usbDac.claimAudioControl === 'function') usbDac.claimAudioControl(false); } catch (_) {}
              void (async () => {
                if (typeof usbDac.getDirectStatus === 'function') {
                  for (let waited = 0; waited < 250; waited += 25) {
                    if (destroyed || exited || directLoadSeq !== myLoadSeq || directActive || directStarting) return;
                    const st = usbDac.getDirectStatus();
                    if (!st || (!st.asClaimed && !st.acClaimed)) break;
                    await new Promise((r) => setTimeout(r, 25));
                  }
                }
                if (destroyed || exited || directLoadSeq !== myLoadSeq || directActive || directStarting || !handle || !bridgeApi) return;
                const rc = bridgeApi.cmd(handle, strArgs, reqId);
                if (rc < 0) reply('error running command');
              })();
              return;
            }
          }
        }
        const rc = bridgeApi.cmd(handle, strArgs, reqId);
        if (rc < 0) reply('error running command');
      }
    } catch (e) {
      log('cmd dispatch err (' + c0 + '): ' + String(e));
      reply('error running command');
    }
  });

  socket._onEof = () => {
    // Upstream closed its end of IPC (client.close()): terminate libmpv like a real mpv process seeing EOF.
    if (!exited) setImmediate(() => doStop(0, null));
  };

  child.stdio = [null, stdout, stderr, socket];
  child.pid = process.pid;

  child.kill = (sig) => {
    child.killed = true;
    const s = typeof sig === 'string' ? sig : 'SIGTERM';
    doStop(s === 'SIGKILL' ? null : 0, s);
    return true;
  };

  child.ref = () => child;
  child.unref = () => child;

  if (!bridgeApi) {
    setImmediate(() => {
      stderr.write('libmpv bridge missing\n');
      child.emit('error', new Error(loadErr || 'bridge missing'));
      doStop(1, null);
    });
    return child;
  }

  try {
    handle = bridgeApi.create();
    if (!handle) throw new Error('mpv_create returned null');
    activeMpvHandle = handle;
    activeMpvBridgeApi = bridgeApi;

    const skipKeys = new Set(['input-ipc-client', 'input-ipc-server', 'config', 'no-config']);
    for (const a of (args || [])) {
      if (typeof a !== 'string' || !a.startsWith('--')) continue;
      let key, val;
      const eq = a.indexOf('=');
      if (eq >= 0) { key = a.slice(2, eq); val = a.slice(eq + 1); }
      else {
        key = a.slice(2); val = 'yes';
        if (key.startsWith('no-')) { key = key.slice(3); val = 'no'; }
      }
      if (skipKeys.has(key) || key === 'ao') continue;
      const rc = bridgeApi.setOption(handle, key, val);
      if (rc < 0) log('setOption(' + key + ') rc=' + rc);
    }

    // HarmonyOS only has our native OH_AudioRenderer AO (no ALSA/PulseAudio).
    // Note: bundled libmpv.so does NOT compile ao_pcm; true bit-perfect USB UAC2 direct mode runs
    // via our in-process FFmpeg 7.1 + USBDEVFS ISO engine inside libohos_usb_dac.so (intercepted in loadfile).
    const targetAo = process.env.FOLIA_MPV_AO || 'ohaudio';
    const aoRc = bridgeApi.setOption(handle, 'ao', targetAo);
    log('setOption ao=' + targetAo + ' rc=' + aoRc);
    bridgeApi.setOption(handle, 'audio-client-name', 'Folia HiFi');
    bridgeApi.setOption(handle, 'idle', 'yes');
    bridgeApi.setOption(handle, 'video', 'no');
    bridgeApi.setOption(handle, 'vid', 'no');
    bridgeApi.setOption(handle, 'audio-display', 'no');

    if (typeof bridgeApi.requestLog === 'function') {
      bridgeApi.requestLog(handle, 'warn');
    }
    const rcInit = bridgeApi.init(handle, (jsonStr) => {
      if (exited || destroyed) return;
      const s = String(jsonStr || '').trim();
      if (!s) return;
      if (s.includes('"event":"log-message"')) {
        try {
          const ev = JSON.parse(s);
          const lv = String(ev.level || '');
          if (lv === 'fatal' || lv === 'error' || lv === 'warn') {
            const line = `[mpv:${ev.prefix}] ${String(ev.text || '').trim()}`;
            log(line.slice(0, 300));
            if (lv === 'fatal' || lv === 'error' || lv === 'warn') stderr.write(line + '\n');
          }
        } catch (e) {}
        return;
      }
      if (directActive || directStarting) {
        if (s.includes('"event":"property-change"') || s.includes('"event":"start-file"') || s.includes('"event":"file-loaded"') || s.includes('"event":"end-file"') || s.includes('"event":"playback-restart"')) {
          return;
        }
      }
      let outLine = s;
      if (!directActive && !directStarting) {
        if (s.includes('"event":"start-file"') || s.includes('"event":"end-file"') || s.includes('"event":"property-change"')) {
          try {
            const evTrack = JSON.parse(s);
            if (evTrack.event === 'start-file') {
              const peid = Number(evTrack.playlist_entry_id || 0);
              if (peid > 0) ohaudioEntryId = peid;
              if (ohaudioLastUrl) ohaudioActive = true;
            } else if (evTrack.event === 'property-change') {
              if (evTrack.name === 'time-pos' && typeof evTrack.data === 'number' && Number.isFinite(evTrack.data)) {
                ohaudioLastPos = Math.max(0, evTrack.data);
              } else if (evTrack.name === 'pause' && typeof evTrack.data === 'boolean') {
                ohaudioLastPaused = evTrack.data;
              } else if (evTrack.name === 'loop-file') {
                ohaudioLastLoop = evTrack.data !== false && evTrack.data !== 'no' && evTrack.data !== 0 && evTrack.data !== undefined;
              }
            } else if (evTrack.event === 'end-file') {
              const peid = Number(evTrack.playlist_entry_id || 0);
              if (ohaudioEntryId > 0 && peid === ohaudioEntryId && (evTrack.reason === 'eof' || evTrack.reason === 'error' || evTrack.reason === 'stop')) {
                ohaudioActive = false;
              }
            }
          } catch (_) {}
        }
      }
      if (fallbackEntryMap && (s.includes('"event":"start-file"') || s.includes('"event":"end-file"'))) {
        try {
          const evObj = JSON.parse(s);
          if (evObj.event === 'start-file' && fallbackEntryMap.realId === null) {
            fallbackEntryMap.realId = evObj.playlist_entry_id;
          }
          if (fallbackEntryMap.realId !== null && evObj.playlist_entry_id === fallbackEntryMap.realId) {
            evObj.playlist_entry_id = fallbackEntryMap.virtualId;
            outLine = JSON.stringify(evObj);
            if (evObj.event === 'end-file') fallbackEntryMap = null;
          }
        } catch (_) {}
      }
      socket.pushFromMpv(outLine);
      try {
        if (outLine.includes('"event":"end-file"')) {
          log('end-file: ' + outLine.slice(0, 200));
          if (outLine.includes('"error"')) stderr.write(outLine + '\n');
        }
      } catch (e) {}
    });
    log('mpv_initialize rc=' + rcInit + ' argc=' + (args ? args.length : 0));
    if (rcInit < 0) {
      setImmediate(() => {
        stderr.write('mpv_initialize failed rc=' + rcInit + '\n');
        child.emit('error', new Error('mpv_initialize failed rc=' + rcInit));
        doStop(1, null);
      });
      return child;
    }
  } catch (e) {
    log('init exception: ' + String((e && e.stack) || e));
    setImmediate(() => {
      stderr.write(String(e) + '\n');
      child.emit('error', e instanceof Error ? e : new Error(String(e)));
      doStop(1, null);
    });
  }

  return child;
}

let installed = false;
function install() {
  if (installed) return;
  installed = true;
  loadBridge();
  loadAudioRoute();

  const origLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    const res = origLoad.apply(this, arguments);
    if (typeof request !== 'string') return res;
    if (res && typeof res.createMpvSession === 'function' && request.includes('mpvSession.cjs') && !res.__ohosMpvWrapped) {
      const origCreate = res.createMpvSession;
      const wrapped = Object.assign({}, res, {
        createMpvSession: (opts) => {
          const origOnState = opts && typeof opts.onState === 'function' ? opts.onState : null;
          const nextOpts = Object.assign({}, opts || {}, {
            spawnFn: ohosSpawnMpv,
            onState: origOnState
              ? (st) => origOnState(Object.assign({}, st, {
                audioDevice: st && st.currentAo === 'usb-uac2' ? st.audioDevice : (selectedOhosDevice || st.audioDevice),
                exclusive: st && st.currentAo === 'usb-uac2' ? true : selectedOhosExclusive,
              }))
              : undefined,
          });
          console.info('[ohos-hifi] createMpvSession wrapped with embedded libmpv + OH_Audio routing');
          const session = origCreate(nextOpts);
          const origListDevices = typeof session.listDevices === 'function' ? session.listDevices.bind(session) : null;
          const origConfigure = typeof session.configure === 'function' ? session.configure.bind(session) : null;
          const origLoad = typeof session.load === 'function' ? session.load.bind(session) : null;
          const origPlay = typeof session.play === 'function' ? session.play.bind(session) : null;
          const origStop = typeof session.stop === 'function' ? session.stop.bind(session) : null;
          const origDispose = typeof session.dispose === 'function' ? session.dispose.bind(session) : null;
          const origKillSync = typeof session.killSync === 'function' ? session.killSync.bind(session) : null;
          const origGetSnapshot = typeof session.getSnapshot === 'function' ? session.getSnapshot.bind(session) : null;
          return Object.assign({}, session, {
            listDevices: async () => {
              const ohosDevs = getOhosOutputDevices();
              if (ohosDevs && ohosDevs.length > 0) return ohosDevs;
              return origListDevices ? await origListDevices() : [];
            },
            configure: async (cfg) => {
              const safeCfg = Object.assign({}, cfg || {});
              const usbDirectWillHandle = Boolean(global.__ohosUsbDac && typeof global.__ohosUsbDac.isDirectReady === 'function' && global.__ohosUsbDac.isDirectReady());
              applyOhosDeviceAndExclusive(safeCfg.audioDevice || 'auto', safeCfg.exclusive, { forceDevice: true, suppressExclusiveForUsbDirect: usbDirectWillHandle });
              if (selectedOhosExclusive && global.__ohosUsbDac && typeof global.__ohosUsbDac.isDirectEnabled === 'function' && global.__ohosUsbDac.isDirectEnabled()) {
                try { global.__ohosUsbDac.ensureOpen(); } catch (_) {}
              }
              safeCfg.audioDevice = 'auto';
              return origConfigure ? await origConfigure(safeCfg) : undefined;
            },
            load: (req, loadOpts) => {
              const usbDirectWillHandle = Boolean(global.__ohosUsbDac && typeof global.__ohosUsbDac.isDirectReady === 'function' && global.__ohosUsbDac.isDirectReady());
              applyOhosDeviceAndExclusive(selectedOhosDevice, selectedOhosExclusive, {
                forceDevice: selectedOhosDevice !== 'auto',
                forceExclusive: !usbDirectWillHandle && selectedOhosExclusive,
                suppressExclusiveForUsbDirect: usbDirectWillHandle,
              });
              if (selectedOhosExclusive && global.__ohosUsbDac && typeof global.__ohosUsbDac.isDirectEnabled === 'function' && global.__ohosUsbDac.isDirectEnabled()) {
                try { global.__ohosUsbDac.ensureOpen(); } catch (_) {}
              }
              return origLoad ? origLoad(req, loadOpts) : Promise.resolve({ ok: false, errorCode: 'LOAD_FAILED' });
            },
            play: async () => {
              const usbDirectWillHandle = Boolean(global.__ohosUsbDac && typeof global.__ohosUsbDac.isDirectReady === 'function' && global.__ohosUsbDac.isDirectReady());
              if (selectedOhosExclusive && !usbDirectWillHandle) {
                applyOhosDeviceAndExclusive(undefined, true, { forceExclusive: true });
              }
              return origPlay ? await origPlay() : undefined;
            },
            stop: async () => {
              releaseOhosExclusiveSession();
              try { if (global.__ohosUsbDacApi) global.__ohosUsbDacApi.directStop(); } catch (_) {}
              return origStop ? await origStop() : undefined;
            },
            dispose: async () => {
              releaseOhosExclusiveSession();
              try { if (global.__ohosUsbDacApi) global.__ohosUsbDacApi.directStop(); } catch (_) {}
              return origDispose ? await origDispose() : undefined;
            },
            killSync: () => {
              releaseOhosExclusiveSession();
              try { if (global.__ohosUsbDacApi) global.__ohosUsbDacApi.directStop(); } catch (_) {}
              return origKillSync ? origKillSync() : undefined;
            },
            getSnapshot: () => {
              const snap = origGetSnapshot ? origGetSnapshot() : null;
              if (!snap) return snap;
              if (snap.currentAo === 'usb-uac2') {
                return Object.assign({}, snap, { exclusive: true });
              }
              return Object.assign({}, snap, {
                audioDevice: selectedOhosDevice || snap.audioDevice,
                exclusive: selectedOhosExclusive,
              });
            },
          });
        },
      });
      Object.defineProperty(wrapped, '__ohosMpvWrapped', { value: true });
      return wrapped;
    }
    if (res && typeof res.createSourceBridge === 'function' && request.includes('sourceBridge.cjs') && !res.__ohosBridgeWrapped) {
      const origCreateBridge = res.createSourceBridge;
      const wrappedBridge = Object.assign({}, res, {
        createSourceBridge: (opts) => {
          const nextOpts = Object.assign({}, opts || {});
          nextOpts.fetchFn = robustFetchFn;
          return origCreateBridge(nextOpts);
        },
      });
      Object.defineProperty(wrappedBridge, '__ohosBridgeWrapped', { value: true });
      return wrappedBridge;
    }
    if (res && typeof res.createMpvRuntime === 'function' && request.includes('mpvRuntime.cjs') && !res.__ohosRtWrapped) {
      const origCreateRt = res.createMpvRuntime;
      const wrappedRt = Object.assign({}, res, {
        createMpvRuntime: (opts) => {
          const inst = origCreateRt(opts);
          return Object.assign({}, inst, {
            detect: async () => runtimeStatus(),
            getCachedStatus: () => runtimeStatus(),
          });
        },
      });
      Object.defineProperty(wrappedRt, '__ohosRtWrapped', { value: true });
      return wrappedRt;
    }
    return res;
  };
}

module.exports = { install, runtimeStatus, ohosSpawnMpv, robustFetchFn, nodeHttpFetchWithRedirects, loadAudioRoute, getOhosOutputDevices, applyOhosDeviceAndExclusive, setLiveVolume, isMusicPlaybackDevice, formatOhosDeviceLabel, normalizeAndResolveOhosDevice, wantsUsbDirect };
