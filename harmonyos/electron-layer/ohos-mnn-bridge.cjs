// Native HarmonyOS MNN inference service (htdemucs drum stem separation + Beat This! beat/downbeat).
// Runs models via NAPI bridge on native worker threads (non-blocking) with a serial execution queue.
// Lazy-loads models and keeps them resident for fast repeated segment calls (idle htdemucs released after 3 min).
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const mnn = require('./electron/analysis/mnn-ohos.cjs');
const { buildWindow } = require('./electron/analysis/htdemucs.cjs');

const MODEL_RATE = 44100;
const DEFAULT_THREADS = 4; // use big cores; avoid starving render threads

let hdModel = null;
let btModel = null;
let hdLastUsed = 0;
let hdIdleTimer = null;
let hdBusy = false;
let queue = Promise.resolve();

const stats = {
  hdRuns: 0,
  btRuns: 0,
  lastHdMs: 0,
  lastBtMs: 0,
  lastBuildHdMs: 0,
  lastBuildBtMs: 0,
};

function modelsDirs() {
  const dirs = [
    path.join(__dirname, '..', 'models'),
    process.resourcesPath ? path.join(process.resourcesPath, 'models') : null,
  ].filter(Boolean);
  return dirs;
}

function modelFile(name) {
  for (const d of modelsDirs()) {
    const f = path.join(d, name);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function touchHdIdle() {
  hdLastUsed = Date.now();
  if (hdIdleTimer) clearTimeout(hdIdleTimer);
  hdIdleTimer = setTimeout(() => {
    if (hdBusy) {
      touchHdIdle();
      return;
    }
    if (Date.now() - hdLastUsed >= 175000 && hdModel) {
      try { hdModel.release(); } catch (e) {}
      hdModel = null;
      console.log('[ohos-mnn] htdemucs released after idle');
    }
  }, 180000);
  if (hdIdleTimer.unref) hdIdleTimer.unref();
}

function ensureHd() {
  if (hdModel) return hdModel;
  const file = modelFile('htdemucs-wgsl.bin');
  if (!file) throw new Error('htdemucs-wgsl.bin not found');
  const t0 = Date.now();
  hdModel = mnn.loadHtdemucs(file, { threads: DEFAULT_THREADS });
  stats.lastBuildHdMs = Date.now() - t0;
  console.log('[ohos-mnn] htdemucs built in', stats.lastBuildHdMs, 'ms, isa=', mnn.isa());
  return hdModel;
}

function ensureBt() {
  if (btModel) return btModel;
  const file = modelFile('beat_this-wgsl.bin');
  if (!file) throw new Error('beat_this-wgsl.bin not found');
  const t0 = Date.now();
  btModel = mnn.loadBeatThis(file, { threads: DEFAULT_THREADS });
  stats.lastBuildBtMs = Date.now() - t0;
  console.log('[ohos-mnn] beat_this built in', stats.lastBuildBtMs, 'ms');
  return btModel;
}

function enqueue(fn) {
  const run = queue.then(fn, fn);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Separate stereo input into 4 stems [drums, bass, other, vocals], each { left, right } Float32Array.
 * Handles arbitrary length via overlap-add (chunk segment length asked from model).
 */
async function separate(left, right) {
  return enqueue(async () => {
    hdBusy = true;
    try {
      const model = ensureHd();
      touchHdIdle();
      const total = left.length;
      if (!Number.isFinite(total) || total <= 0 || !right || right.length !== total) {
        throw new Error('invalid audio buffer length');
      }
      const segShape = model.inputShape(0);
      const segment = (segShape && segShape[segShape.length - 1]) || 172032;
      const win = buildWindow(segment);
      const stride = segment - Math.floor(segment / 4);
      const chunks = Math.max(1, Math.ceil(total / stride));
      const SOURCES = ['drums', 'bass', 'other', 'vocals'];
      const out = SOURCES.map(() => [new Float32Array(total), new Float32Array(total)]);
      const weight = new Float32Array(total);
      const input = new Float32Array(2 * segment);
      const tStart = Date.now();

      for (let c = 0; c < chunks; c++) {
        const start = c * stride;
        const end = Math.min(start + segment, total);
        if (end <= start) break;
        const n = end - start;
        input.fill(0);
        input.set(left.subarray(start, end), 0);
        input.set(right.subarray(start, end), segment);
        const res = await model.run([{ data: input, dims: [1, 2, segment] }]);
        const stems = res[0].data; // [1, 4, 2, segment]
        for (let s = 0; s < 4; s++) {
          for (let ch = 0; ch < 2; ch++) {
            const from = (s * 2 + ch) * segment;
            const to = out[s][ch];
            for (let i = 0; i < n; i++) to[start + i] += stems[from + i] * win[i];
          }
        }
        for (let i = 0; i < n; i++) weight[start + i] += win[i];
      }
      for (let i = 0; i < total; i++) weight[i] = Math.max(weight[i], 1e-8);
      const stemsOut = SOURCES.map((_, s) => {
        const [l, r] = out[s];
        for (let i = 0; i < total; i++) { l[i] /= weight[i]; r[i] /= weight[i]; }
        return { left: l, right: r };
      });
      stats.hdRuns++;
      stats.lastHdMs = Date.now() - tStart;
      console.log(`[ohos-mnn] htdemucs separate ${(total / MODEL_RATE).toFixed(2)}s audio done in ${stats.lastHdMs}ms (${(total / MODEL_RATE / (stats.lastHdMs / 1000)).toFixed(2)}x realtime)`);
      return stemsOut;
    } finally {
      hdBusy = false;
      touchHdIdle();
    }
  });
}

/**
 * chunks: [{ data: Float32Array(frames*128), frames: number }]
 * Returns { beat: Float32Array[], downbeat: Float32Array[] }
 */
async function beatThis(chunks) {
  return enqueue(async () => {
    const model = ensureBt();
    const beat = [];
    const downbeat = [];
    const tStart = Date.now();
    for (const ch of chunks) {
      const frames = ch.frames;
      const data = ch.data instanceof Float32Array ? ch.data : Float32Array.from(ch.data);
      const [b, d] = await model.run([{ data, dims: [frames, 128] }]);
      beat.push(b.data);
      downbeat.push(d.data);
    }
    stats.btRuns++;
    stats.lastBtMs = Date.now() - tStart;
    console.log(`[ohos-mnn] beat_this ${chunks.length} chunk(s) done in ${stats.lastBtMs}ms`);
    return { beat, downbeat };
  });
}

function status() {
  let btPresent = false, hdPresent = false, bridgeOk = false, err = '';
  try {
    bridgeOk = true;
    mnn.isa(); // triggers dlopen of native lib if not yet loaded
  } catch (e) { bridgeOk = false; err = String((e && e.message) || e); }
  try { btPresent = !!modelFile('beat_this-wgsl.bin'); hdPresent = !!modelFile('htdemucs-wgsl.bin'); } catch (e) {}
  return {
    ok: true,
    bridgeLoaded: bridgeOk,
    isa: bridgeOk ? 'mnn-arm64-native' : 'unavailable',
    models: { beat_this: btPresent, htdemucs: hdPresent },
    loaded: { htdemucs: !!hdModel, beat_this: !!btModel },
    stats: Object.assign({}, stats),
    error: err,
  };
}

// Upstream's official CPU analysis IPC handlers (normally backed by utilityProcess worker.cjs which cannot spawn on OHOS).
// Replace them directly with our in-process native NAPI MNN runner (runs on native worker threads, non-blocking).
function cleanupModels() {
  if (hdIdleTimer) {
    clearTimeout(hdIdleTimer);
    hdIdleTimer = null;
  }
  if (hdModel) {
    try { hdModel.release(); } catch (_) {}
    hdModel = null;
  }
  if (btModel) {
    try { btModel.release(); } catch (_) {}
    btModel = null;
  }
}

let quitHookInstalled = false;
function installIpcOverrides() {
  try {
    const { app, ipcMain } = require('electron');
    if (app && !quitHookInstalled) {
      quitHookInstalled = true;
      app.once('before-quit', cleanupModels);
    }
    const handle = (ch, fn) => {
      try { ipcMain.removeHandler(ch); } catch (e) {}
      ipcMain.handle(ch, fn);
    };
    handle('automix-beat-this', async (_ev, chunks) => {
      try {
        if (!Array.isArray(chunks) || !chunks.length) return null;
        const norm = [];
        for (const c of chunks) {
          const frames = Math.floor(Number(c && c.frames));
          if (!Number.isFinite(frames) || frames <= 0) return null;
          const needFloats = frames * 128;
          const needBytes = needFloats * 4;
          if (!c || !c.data) return null;
          if (ArrayBuffer.isView(c.data)) {
            if (c.data.byteLength < needBytes) return null;
            norm.push({ frames, data: new Float32Array(c.data.buffer.slice(c.data.byteOffset, c.data.byteOffset + needBytes)) });
          } else if (Array.isArray(c.data)) {
            if (c.data.length < needFloats) return null;
            norm.push({ frames, data: Float32Array.from(c.data.slice(0, needFloats)) });
          } else {
            return null;
          }
        }
        return await beatThis(norm);
      } catch (e) {
        console.warn('[ohos-mnn] automix-beat-this err', String(e && e.message || e));
        return null;
      }
    });
    handle('automix-htdemucs', async (_ev, req) => {
      try {
        const l = req && req.left, r = req && req.right;
        if (!l || !r || l.length !== r.length || !l.length) return null;
        const left = l instanceof Float32Array ? l : Float32Array.from(l);
        const right = r instanceof Float32Array ? r : Float32Array.from(r);
        const tBuild0 = Date.now();
        const wasLoaded = !!hdModel;
        const stems4 = await separate(left, right); // [drums, bass, other, vocals]
        const buildMs = wasLoaded ? 0 : (tBuild0 ? stats.lastBuildHdMs : 0);
        const pack = (st) => ({ left: new Float32Array(st.left), right: new Float32Array(st.right) });
        // Upstream separate() returns { drums, bass, vocals, buildMs }
        return {
          drums: pack(stems4[0]),
          bass: pack(stems4[1]),
          vocals: pack(stems4[3]),
          buildMs,
        };
      } catch (e) {
        console.warn('[ohos-mnn] automix-htdemucs err', String(e && e.message || e));
        return null;
      }
    });
    console.log('[ohos-mnn] IPC overrides installed for automix-beat-this & automix-htdemucs');
    return true;
  } catch (e) {
    console.warn('[ohos-mnn] installIpcOverrides err', String(e));
    return false;
  }
}

module.exports = { status, separate, beatThis, ensureHd, ensureBt, installIpcOverrides };
