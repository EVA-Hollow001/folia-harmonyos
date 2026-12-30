// Native OpenHarmony MNN runtime bridge (uses libmnn_napi.so built with DevEco NDK, no koffi needed).
// Exports the exact same interface as mnn.cjs: { loadModel, loadBeatThis, loadHtdemucs, isa, preferFastCores, libraryPath, LIBRARY_FILE }.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { readPackedManifest } = require('./packedWeights.cjs');

const PRECISION = { normal: 0, high: 1, low: 2 };
const LIBRARY_FILE = 'libmnn_napi.so';

let napi = null;
let loadErr = null;

function getNapi() {
  if (napi) return napi;
  if (loadErr) throw new Error(loadErr);
  const derivedLib = process.resourcesPath
    ? path.resolve(process.resourcesPath, '..', '..', '..', '..', 'libs', 'arm64', LIBRARY_FILE)
    : null;
  const candidates = [
    '/data/storage/el1/bundle/libs/arm64/' + LIBRARY_FILE,
    derivedLib,
    process.env.FOLIA_MNN_NAPI,
    __dirname && path.join(__dirname, '..', '..', 'native-libs', LIBRARY_FILE),
  ].filter(Boolean);
  let lastErr = '';
  for (const file of candidates) {
    try {
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      const m = { exports: {} };
      process.dlopen(m, file);
      if (m.exports && typeof m.exports.abi === 'function') {
        napi = m.exports;
        console.log('[mnn-ohos] native bridge loaded OK from', file, 'abi=', napi.abi(), 'isa=', napi.isa());
        return napi;
      }
    } catch (e) {
      lastErr = String((e && e.message) || e);
    }
  }
  loadErr = 'mnn napi bridge not loadable: ' + lastErr;
  throw new Error(loadErr);
}

const message = (e) => (e && e.message) ? e.message : String(e);

const wrap = (handle) => {
  const api = getNapi();
  let live = true;
  const alive = () => { if (!live || !handle) throw new Error('model already released'); };
  return {
    inputCount: 1,
    inputShape: (index) => {
      alive();
      const dims = api.inputShape(handle, index);
      return Array.isArray(dims) && dims.length ? dims : null;
    },
    run: async (inputs) => {
      alive();
      inputs.forEach(({ data, dims }, index) => {
        const st = api.setInput(handle, index, data, Int32Array.from(dims));
        if (st !== 0) throw new Error(`setInput ${index} failed status=${st}`);
      });
      // runAsync rejects with an Error/string on failure, resolves to [{ data: Float32Array, dims: number[] }, ...]
      const outputs = await api.runAsync(handle);
      return outputs;
    },
    release: () => {
      if (!live) return;
      live = false;
      try { api.freeModel(handle); } catch (e) {}
      handle = null;
    },
  };
};

const loadModel = (file, { threads = 4, precision = 'low', shapeMutable = false } = {}) => {
  const api = getNapi();
  const r = api.loadFile(file, Math.max(1, threads | 0), PRECISION[precision] ?? 2, shapeMutable ? 1 : 0);
  if (!r || !r.handle) throw new Error((r && r.error) || 'loadFile failed');
  return wrap(r.handle);
};

const buildFromExport = (file, model, kind, threads) => {
  const api = getNapi();
  const fd = fs.openSync(file, 'r');
  const set = api.btCreate();
  try {
    const size = fs.fstatSync(fd).size;
    const manifest = readPackedManifest(fd, size);
    const span = (entry) => {
      const cols = entry.shape[entry.shape.length - 1];
      const count = entry.shape.reduce((a, b) => a * b, 1);
      const pitch = entry.stride || cols;
      return (count / cols) * pitch * (entry.dtype === 'f16' ? 2 : 4);
    };
    const entries = Object.entries(manifest.tensors);
    const buffer = Buffer.allocUnsafe(Math.max(0, ...entries.map(([, entry]) => span(entry))));
    for (const [name, entry] of entries) {
      const bytes = span(entry);
      if (entry.byte_offset + bytes > manifest.bytes || fs.readSync(fd, buffer, 0, bytes, entry.byte_offset) !== bytes) {
        throw new Error(`${model} tensor ${name} runs past the end of the weights`);
      }
      const shape = Int32Array.from(entry.shape);
      const st = api.btPut(set, name, buffer, entry.dtype === 'f16' ? 1 : 0, shape, entry.stride ?? 0);
      if (st !== 0) throw new Error(`${model} tensor ${name} put failed (${st})`);
    }
    let scratchFile = null;
    let built = null;
    if (kind === 'htdemucs') {
      scratchFile = path.join(os.tmpdir(), `folia-htdemucs-${process.pid}-${Date.now()}.weights`);
      built = api.hdBuild(set, Math.max(1, threads | 0), scratchFile);
    } else {
      built = api.btBuild(set, Math.max(1, threads | 0));
    }
    if (!built || !built.handle) throw new Error((built && built.error) || `${model} build failed`);
    return wrap(built.handle);
  } finally {
    try { api.btFree(set); } catch (e) {}
    fs.closeSync(fd);
    try { if (scratchFile) fs.rmSync(scratchFile, { force: true }); } catch (e) {}
  }
};

const loadBeatThis = (file, { threads = 4 } = {}) => buildFromExport(file, 'beat_this', 'beat_this', threads);
const loadHtdemucs = (file, { threads = 4 } = {}) => buildFromExport(file, 'htdemucs', 'htdemucs', threads);
const isa = () => getNapi().isa();
const preferFastCores = () => getNapi().preferFastCores();
const libraryPath = () => LIBRARY_FILE;

module.exports = { loadModel, loadBeatThis, loadHtdemucs, isa, preferFastCores, libraryPath, LIBRARY_FILE };
