// HarmonyOS HW/SW collaboration control bridge.
// Used by the built-in Folia mod "ohos-hw-center" (via main-process require) to query and control
// real native capabilities: handmade HarmonyOS glass, Maleoon XEngine SR / FG / VRS, NNRT NPU, OH_Audio matrix, vibration.
'use strict';

const fs = require('fs');
const path = require('path');

let xegMod = null, xegErr = null, xegTried = false;
let hwMod = null, hwErr = null, hwTried = false;
let cachedCaps = null, capsAt = 0;
let cachedXegProbe = null, xegProbeAt = 0;
let lastNpuTest = null;
let lastFgBench = null;
let lastSrBench = null;

function loadNative(name) {
  const p = '/data/storage/el1/bundle/libs/arm64/' + name;
  const m = { exports: {} };
  process.dlopen(m, p);
  return m.exports;
}

function getXeg() {
  if (xegTried) return xegMod;
  xegTried = true;
  try { xegMod = loadNative('libxengine_bridge.so'); } catch (e) { xegErr = String((e && e.message) || e); }
  return xegMod;
}

function getHw() {
  if (hwTried) return hwMod;
  hwTried = true;
  try { hwMod = loadNative('libhwcaps_bridge.so'); } catch (e) { hwErr = String((e && e.message) || e); }
  return hwMod;
}

function prefsFile() {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), 'ohos_hw_center_prefs.json');
}

function readPrefs() {
  try { return Object.assign({ coverSrEnabled: true, srMode: 'neural2', fgEngineEnabled: true, fgPredMode: 0, fgMeMode: 0 }, JSON.parse(fs.readFileSync(prefsFile(), 'utf8'))); }
  catch { return { coverSrEnabled: true, srMode: 'neural2', fgEngineEnabled: true, fgPredMode: 0, fgMeMode: 0 }; }
}

function writePrefs(p) {
  const fp = prefsFile();
  const tmp = `${fp}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(p), 'utf8');
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}

function blurBridge() {
  try { return require('./ohos-native-blur.cjs'); } catch { return null; }
}

function parseXegProbeText(raw) {
  const s = String(raw || '');
  const pick = (re) => {
    const m = re.exec(s);
    return m ? m[1].trim() : '';
  };
  const extLine = pick(/HMS_XEG_GetString\(XEG_EXTENSIONS\)=([^\r\n]+)/i);
  const extClean = extLine.replace(/\(glErr=[^)]*\)/gi, '').trim();
  const extensions = extClean ? extClean.split(/\s+/).filter(Boolean) : [];
  const xegLib = pick(/xegLib=([^\s|\r\n]+)/i);
  return {
    ok: /xegLib=loaded/i.test(s) || extensions.length > 0,
    eglVersion: pick(/EGL_VERSION=([^|\r\n]+)/i),
    glVersion: pick(/GL_VERSION=([^|\r\n]+)/i),
    renderer: pick(/GL_RENDERER=([^|\r\n]+)/i),
    maxTex: Number(pick(/maxTex=(\d+)/i)) || 0,
    xegLib,
    extensions,
    xegExtensions: extensions,
    rawText: s,
  };
}

function getXegProbe(force) {
  if (cachedXegProbe && !force && Date.now() - xegProbeAt < 60000) return cachedXegProbe;
  const b = getXeg();
  if (!b || typeof b.probe !== 'function') return { ok: false, error: xegErr || 'xeg bridge missing' };
  try {
    const r = b.probe();
    let parsed;
    if (typeof r === 'string') {
      try { parsed = JSON.parse(r); }
      catch (_) { parsed = parseXegProbeText(r); }
    } else {
      parsed = r;
    }
    cachedXegProbe = parsed;
    xegProbeAt = Date.now();
    return cachedXegProbe;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function getHwCaps(force) {
  if (cachedCaps && !force && Date.now() - capsAt < 15000) return cachedCaps;
  const b = getHw();
  if (!b || typeof b.probeAll !== 'function') return { ok: false, error: hwErr || 'hw bridge missing' };
  try {
    const r = b.probeAll();
    cachedCaps = typeof r === 'string' ? JSON.parse(r) : r;
    capsAt = Date.now();
    return cachedCaps;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function getFgState() {
  const b = getXeg();
  if (!b || typeof b.fgProbe !== 'function') return { available: false, error: xegErr || 'fgProbe missing' };
  try {
    const r = b.fgProbe();
    if (typeof r === 'string') {
      const modeList = [];
      const re = /([A-Za-z0-9_()]+)=(true|false)/g;
      let m;
      while ((m = re.exec(r))) modeList.push({ name: m[1], supported: m[2] === 'true' });
      return { available: true, rawText: r, modeList };
    }
    return Object.assign({ available: true }, r && typeof r === 'object' ? r : { raw: r });
  } catch (e) {
    return { available: false, error: String((e && e.message) || e) };
  }
}

function summarizeAudio(caps) {
  const a = (caps && caps.audio) || {};
  const pm = Array.isArray(a.pcmMatrix) ? a.pcmMatrix : [];
  const direct = pm.filter(r => r.directMode === 2 || r.isDirect26 === 1).map(r => r.rate + 'Hz/' + r.fmt);
  const offload = pm.filter(r => r.offload === 1).map(r => r.rate + 'Hz/' + r.fmt);
  const fast = pm.filter(r => r.fast === 1).map(r => r.rate + 'Hz/' + r.fmt);
  const enc = Array.isArray(a.encodedDirect) ? a.encodedDirect : [];
  return {
    probed: Boolean(a.probed !== false && (pm.length || a.mgrRc === 0)),
    pcmCount: pm.length,
    directPcmSupported: direct,
    offloadCount: offload.length,
    offloadSample: offload.slice(0, 6),
    fastCount: fast.length,
    encodedDirect: enc,
  };
}

async function getState() {
  const { screen, BrowserWindow } = require('electron');
  const prefs = readPrefs();
  const caps = getHwCaps(false);
  const xprobe = getXegProbe(false);
  const fg = getFgState();
  const bb = blurBridge();

  let disp = { width: 0, height: 0, refreshRate: 0, scaleFactor: 1 };
  try {
    const d = screen.getPrimaryDisplay();
    disp = { width: d.size.width, height: d.size.height, refreshRate: Number(d.displayFrequency || d.refreshRate || 0), scaleFactor: d.scaleFactor };
  } catch (e) {}
  if (global.__ohosDisplayHz) {
    disp.refreshRate = global.__ohosDisplayHz.hz || disp.refreshRate;
    disp.maxRefreshRate = global.__ohosDisplayHz.maxHz || 0;
    disp.supportedRefreshRates = global.__ohosDisplayHz.supported || [];
  }

  // Read live cover SR counters from main window (best effort, non-blocking timeout)
  let srLive = { done: 0, failed: 0, port: 0 };
  try {
    const wins = BrowserWindow.getAllWindows().filter((w) => {
      if (!w || w.isDestroyed() || !w.webContents || w.webContents.isDestroyed()) return false;
      const u = w.webContents.getURL();
      return u.includes('index.html') && !u.includes('remote=1') && !u.includes('perfCheck=1');
    });
    if (wins[0]) {
      let srTimer = null;
      const r = await Promise.race([
        wins[0].webContents.executeJavaScript('window.__FOLIA_XEG_SR__ ? { enabled: window.__FOLIA_XEG_SR__.enabled, mode: window.__FOLIA_XEG_SR__.mode || "neural2", done: window.__FOLIA_XEG_SR__.done, failed: window.__FOLIA_XEG_SR__.failed, port: window.__FOLIA_XEG_SR__.port } : null', true),
        new Promise(res => { srTimer = setTimeout(() => res(null), 800); }),
      ]).finally(() => {
        if (srTimer) clearTimeout(srTimer);
      });
      if (r) {
        srLive = { done: r.done || 0, failed: r.failed || 0, port: r.port || 0 };
        prefs.coverSrEnabled = r.enabled !== false;
        prefs.srMode = r.mode === 'spatial' ? 'spatial' : 'neural2';
      }
    }
  } catch (e) {}

  return {
    ts: Date.now(),
    blur: bb ? bb.getBlurState() : { enabled: false, active: false, style: 2 },
    coverSr: { enabled: prefs.coverSrEnabled, mode: prefs.srMode, done: srLive.done, failed: srLive.failed },
    xengine: {
      probe: xprobe,
      extensions: (xprobe && (xprobe.extensions || xprobe.xegExtensions)) || null,
      lastBench: lastSrBench,
    },
    fg: Object.assign({}, fg, { lastBench: lastFgBench }),
    fgEngine: {
      enabled: prefs.fgEngineEnabled !== false,
      predMode: Number(prefs.fgPredMode) || 0,
      meMode: Number(prefs.fgMeMode) || 0,
      nativeReady: !!getXeg(),
    },
    npu: {
      nnrt: (caps && caps.nnrt) || null,
      lastTest: lastNpuTest,
    },
    audio: summarizeAudio(caps),
    display: disp,
    harmonyFeatures: (() => {
      try {
        return global.__ohosSystemFeatures ? global.__ohosSystemFeatures.getHarmonyFeatures() : null;
      } catch (e) { return null; }
    })(),
    harmonyOverview: (() => {
      try {
        return global.__ohosSystemFeatures ? global.__ohosSystemFeatures.getOverview() : null;
      } catch (e) { return null; }
    })(),
  };
}

function setCoverSr(enabled, mode) {
  const prefs = readPrefs();
  if (typeof enabled === 'boolean') prefs.coverSrEnabled = enabled;
  if (mode === 'neural2' || mode === 'spatial') prefs.srMode = mode;
  writePrefs(prefs);

  const { BrowserWindow } = require('electron');
  const js = `(function(){
    try {
      localStorage.setItem('ohos_cover_sr_enabled', ${prefs.coverSrEnabled ? "'true'" : "'false'"});
      localStorage.setItem('ohos_cover_sr_mode', ${JSON.stringify(prefs.srMode)});
      if (window.__FOLIA_XEG_SR__) {
        window.__FOLIA_XEG_SR__.enabled = ${prefs.coverSrEnabled ? 'true' : 'false'};
        window.__FOLIA_XEG_SR__.mode = ${JSON.stringify(prefs.srMode)};
      }
      return true;
    } catch(e) { return false; }
  })()`;
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w || w.isDestroyed() || !w.webContents || w.webContents.isDestroyed()) continue;
    const u = w.webContents.getURL();
    if (u.includes('index.html') && !u.includes('remote=1') && !u.includes('perfCheck=1')) {
      w.webContents.executeJavaScript(js, true).catch(() => {});
    }
  }
  return prefs;
}

function npuTest() {
  const b = getHw();
  if (!b) return { ok: false, error: hwErr || 'hw bridge missing' };
  const out = { ts: Date.now() };
  try {
    let cases = [];
    if (typeof b.probeNpuClassic === 'function') {
      const raw = b.probeNpuClassic();
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      out.deviceName = parsed.devName;
      out.cases = Array.isArray(parsed.cases) ? parsed.cases : [];
      cases = out.cases;
    } else if (typeof b.probeNpuInference === 'function') {
      const raw = b.probeNpuInference();
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      out.cases = parsed.cases || [];
      cases = out.cases;
    }
    const passing = cases.filter(c => c && c.match);
    const best = passing.slice().sort((a, b2) => (a.runMs || 999) - (b2.runMs || 999))[0];
    out.summary = best
      ? { pass: true, message: 'NPU 真机推理通过（' + passing.length + '/' + cases.length + ' 组模型编译执行成功且数值匹配）', passCount: passing.length, totalCount: cases.length, bestMs: best.runMs, bestOutput: best.out }
      : { pass: false, message: 'NPU 模型编译未通过（详见各组返回码）', cases };
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  lastNpuTest = out;
  return out;
}

function makeMovingFrame(W, H, xOff, yOff) {
  const buf = Buffer.alloc(W * H * 4);
  // dark background with gradient + a bright moving block (32x32)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      buf[i] = (x & 63) + 16;
      buf[i + 1] = (y & 63) + 16;
      buf[i + 2] = 40;
      buf[i + 3] = 255;
    }
  }
  for (let y = yOff; y < yOff + 32; y++) {
    for (let x = xOff; x < xOff + 32; x++) {
      if (x >= 0 && x < W && y >= 0 && y < H) {
        const i = (y * W + x) * 4;
        buf[i] = 255; buf[i + 1] = 240; buf[i + 2] = 180; buf[i + 3] = 255;
      }
    }
  }
  return buf;
}

function fgBench() {
  const b = getXeg();
  if (!b || typeof b.fgTest !== 'function') return { ok: false, error: 'fgTest missing' };
  try {
    const W = 512, H = 512;
    const f0 = makeMovingFrame(W, H, 60, 240);
    const f1 = makeMovingFrame(W, H, 80, 240);
    const f2 = makeMovingFrame(W, H, 100, 240);
    const raw = b.fgTest([f0, f1, f2], W, H);
    const src = raw && typeof raw === 'object' ? raw : {};
    // Never JSON-serialize large pixel buffers
    const msList = Array.isArray(src.msList) ? src.msList.map(v => Number(Number(v || 0).toFixed(2))) : [];
    const steady = msList.slice(1);
    const avgMs = steady.length ? Number((steady.reduce((a, b) => a + b, 0) / steady.length).toFixed(2)) : 0;
    lastFgBench = {
      ok: !!src.ok,
      glError: src.glError,
      codes: Array.isArray(src.codes) ? src.codes : undefined,
      msList,
      avgSteadyMs: avgMs,
      err: src.err !== undefined ? String(src.err) : undefined,
      activateRc: src.activateRc !== undefined ? src.activateRc : undefined,
      ts: Date.now(),
    };
    return lastFgBench;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function srBench(mode) {
  const b = getXeg();
  if (!b || typeof b.upscale !== 'function') return { ok: false, error: 'upscale missing' };
  const m = mode === 'spatial' ? 'spatial' : 'neural2';
  try {
    const W = 512, H = 512, OW = 1024, OH = 1024;
    const rgba = Buffer.alloc(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        rgba[i] = (x * 255) >> 9;
        rgba[i + 1] = (y * 255) >> 9;
        rgba[i + 2] = ((x ^ y) * 255) >> 9;
        rgba[i + 3] = 255;
      }
    }
    // Warm up once (shader compile), then time the real run
    try { b.upscale(rgba, W, H, OW, OH, m, m === 'spatial' ? 0.45 : 0.2); } catch (e) {}
    const t0 = process.hrtime.bigint();
    const r = b.upscale(rgba, W, H, OW, OH, m, m === 'spatial' ? 0.45 : 0.2);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    lastSrBench = {
      ok: !!(r && r.ok),
      mode: m,
      src: W + 'x' + H,
      dst: OW + 'x' + OH,
      ms: Number(ms.toFixed(2)),
      nonZeroSamples: r && r.nonZeroSamples,
      glError: r && r.glError,
      ts: Date.now(),
    };
    return lastSrBench;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function hapticTest(ms) {
  const b = getXeg();
  if (!b || typeof b.vibrate !== 'function') return { rc: -1, note: '振动桥未加载' };
  try {
    const rc = b.vibrate(Math.max(1, Math.min(80, Number(ms) || 20)));
    return {
      rc,
      note: rc === 0 ? '已触发线性马达振动' : ('系统返回码 ' + rc + (rc === 14600101 ? '（设备无振动马达硬件或振动器不可用，接口链路已通）' : '')),
    };
  } catch (e) {
    return { rc: -1, note: String((e && e.message) || e) };
  }
}

async function handle(action, payload) {
  const p = payload || {};
  switch (action) {
    case 'getState':
      return await getState();
    case 'setBlur': {
      const bb = blurBridge();
      const enabled = Boolean(p.enabled);
      const style = p.style !== undefined ? p.style : (bb ? bb.getCurrentStyle() : 2);
      const material = (p.material === 'liquid' || p.material === 'mica') ? p.material : undefined;
      const active = bb ? bb.applyHandGlass(enabled, style, material) : false;
      return { ok: true, blur: bb ? bb.getGlassState() : { enabled, active } };
    }
    case 'setBlurMaterial': {
      const bb = blurBridge();
      const cur = bb ? bb.getBlurState() : { enabled: true, style: 2 };
      const active = bb ? bb.applyHandGlass(cur.enabled, cur.style, p.material) : false;
      return { ok: true, blur: bb ? bb.getBlurState() : { material: p.material } };
    }
    case 'setBlurStyle': {
      const bb = blurBridge();
      const cur = bb ? bb.getBlurState() : { enabled: true };
      const active = bb ? bb.applyNativeBlur(cur.enabled, Number(p.style), 'glow') : false;
      return { ok: true, blur: bb ? bb.getBlurState() : { style: p.style } };
    }
    case 'setCoverSr':
      return { ok: true, coverSr: setCoverSr(p.enabled, p.mode) };
    case 'npuTest':
      return npuTest();
    case 'fgBench':
      return fgBench();
    case 'setFgEngine': {
      const prefs = readPrefs();
      if (typeof p.enabled === 'boolean') prefs.fgEngineEnabled = p.enabled;
      if (p.predMode !== undefined && Number.isFinite(Number(p.predMode))) prefs.fgPredMode = Math.max(0, Math.min(4, Number(p.predMode) >>> 0));
      if (p.meMode !== undefined && Number.isFinite(Number(p.meMode))) prefs.fgMeMode = Math.max(0, Math.min(4, Number(p.meMode) >>> 0));
      writePrefs(prefs);
      const b = getXeg();
      let released = false;
      if (prefs.fgEngineEnabled === false && b && typeof b.fgLiveRelease === 'function') {
        try { b.fgLiveRelease(); released = true; } catch (e) {}
      }
      console.info('[ohos-fg-engine] engine enabled=' + (prefs.fgEngineEnabled !== false) + ' released=' + released + ' pred=' + prefs.fgPredMode + ' me=' + prefs.fgMeMode);
      return { ok: true, fgEngine: { enabled: prefs.fgEngineEnabled !== false, predMode: prefs.fgPredMode, meMode: prefs.fgMeMode, released } };
    }
    case 'setFgAlgo': {
      const prefs = readPrefs();
      if (p.predMode !== undefined) prefs.fgPredMode = Math.max(0, Math.min(4, Number(p.predMode) >>> 0));
      if (p.meMode !== undefined) prefs.fgMeMode = Math.max(0, Math.min(4, Number(p.meMode) >>> 0));
      writePrefs(prefs);
      return { ok: true, predMode: prefs.fgPredMode, meMode: prefs.fgMeMode };
    }
    case 'openRefreshRateSettings': {
      global.__ohosOpenRateSettingsFlag = true;
      return { ok: true, message: '已请求打开系统屏幕刷新率设置页（约 2 秒内弹出，可选择 120Hz / 144Hz）' };
    }
    case 'fgLive': {
      // Real-time frame interpolation using persistent native FG context & textures.
      const prefs = readPrefs();
      if (prefs.fgEngineEnabled === false) return { ok: false, error: '插帧引擎已关闭，请先开启插帧引擎开关' };
      const b = getXeg();
      if (!b || typeof b.fgLiveStep !== 'function') return { ok: false, error: 'fgLiveStep not available in native bridge' };
      try {
        const W = Math.max(64, Math.min(1280, Number(p.w) || 480));
        const H = Math.max(64, Math.min(720, Number(p.h) || 270));
        const pairIndex = Number(p.pairIndex !== undefined ? p.pairIndex : p.step) >>> 0;
        const subIndex = Number(p.subIndex) >>> 0;
        const pred = p.predMode !== undefined ? (Number(p.predMode) >>> 0) : (Number(prefs.fgPredMode) || 0);
        const me = p.meMode !== undefined ? (Number(p.meMode) >>> 0) : (Number(prefs.fgMeMode) || 0);
        const stepMs = Number(p.stepMs) > 0 ? Number(p.stepMs) : 16.6666667;
        const r = b.fgLiveStep(W, H, pairIndex, subIndex, pred, me, stepMs);
        if (!r) return { ok: false, error: 'null result' };
        const out = {
          ok: !!r.ok,
          width: r.width || W,
          height: r.height || H,
          ms: typeof r.ms === 'number' ? Number(r.ms.toFixed(2)) : 0,
          totalMs: typeof r.totalMs === 'number' ? Number(r.totalMs.toFixed(2)) : 0,
          rc: r.rc,
          glError: r.glError,
          interpolated: !!r.interpolated,
          cached: !!r.cached,
        };
        if (r.err) out.error = String(r.err);
        if (r.data) out.data = r.data;
        return out;
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }
    case 'srBench':
      return srBench(p.mode);
    case 'hapticTest':
      return hapticTest(p.ms);
    case 'harmonyAction': {
      const sys = global.__ohosSystemFeatures;
      if (!sys || typeof sys.handleAction !== 'function') return { ok: false, error: 'harmony hub unavailable' };
      return await sys.handleAction(p.subAction || 'getOverview', p.data || {});
    }
    case 'stemDemoStatus': {
      try {
        const mnn = require('./ohos-mnn-bridge.cjs');
        return mnn.status();
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }
    default:
      return { ok: false, error: 'unknown action: ' + String(action) };
  }
}

module.exports = { handle };
