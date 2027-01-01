'use strict';

// HarmonyOS Electron external audio opener bridge.
// Handles implicit ohos.want.action.viewData (file:// local audio URIs) and folia:// deep links
// delivered via open-url, open-file, second-instance, or cold-start process.argv.
// Serves readable audio files over an authenticated 127.0.0.1 Range-capable HTTP loopback server
// and delivers metadata/events to the renderer via IPC.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const log = (...args) => console.info('[ohos-ext-audio]', ...args);

const AUDIO_EXT_RE = /\.(mp3|flac|m4a|mp4|wav|wave|ogg|oga|opus|aac|alac|ape|wv|tta|wma|aif|aiff|caf|dsf|dff|amr|mka|mpc|m4b|m4p)$/i;
const NON_AUDIO_EXT_RE = /\.(html|htm|pdf|mhtml|mht|js|cjs|mjs|json|txt|xml|css|png|jpg|jpeg|webp|svg|zip|hap|so|abc)$/i;

const MIME_MAP = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.m4p': 'audio/mp4',
  '.alac': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.ape': 'audio/x-ape',
  '.wma': 'audio/x-ms-wma',
  '.amr': 'audio/amr',
  '.mka': 'audio/x-matroska',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.wv': 'audio/x-wavpack',
  '.dsf': 'audio/x-dsf',
  '.dff': 'audio/x-dff',
  '.mpc': 'audio/x-musepack',
  '.tta': 'audio/x-tta',
  '.caf': 'audio/x-caf',
};

function guessAudioMime(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return MIME_MAP[ext] || 'audio/mpeg';
}

function safeDecode(str) {
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

function extractQueryParam(rawUrl, key) {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx < 0) return '';
  const hashIdx = rawUrl.indexOf('#', qIdx);
  const query = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
  const prefix = `${key}=`;
  for (const part of query.split('&')) {
    if (part.startsWith(prefix)) {
      const rawVal = part.slice(prefix.length);
      try {
        return decodeURIComponent(rawVal).trim();
      } catch (_) {
        return safeDecode(rawVal.replace(/\+/g, ' ')).trim();
      }
    }
  }
  return '';
}

function stripQueryAndHash(raw) {
  let s = String(raw || '');
  const h = s.indexOf('#');
  if (h >= 0) s = s.slice(0, h);
  const q = s.indexOf('?');
  if (q >= 0) s = s.slice(0, q);
  return s;
}

function unwrapIncomingTarget(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) return null;
  if (lower.startsWith('folia://')) {
    const nested = extractQueryParam(trimmed, 'uri') || extractQueryParam(trimmed, 'file');
    if (nested) {
      const nl = nested.toLowerCase();
      if (nl.startsWith('file://') || nested.startsWith('/')) {
        return { kind: 'audio', target: nested };
      }
    }
    return { kind: 'focus-only' };
  }
  if (lower.startsWith('file://')) {
    return { kind: 'audio', target: trimmed };
  }
  if (trimmed.startsWith('/') && AUDIO_EXT_RE.test(trimmed)) {
    return { kind: 'audio', target: trimmed };
  }
  return null;
}

function resolveCandidatePaths(rawUriOrPath) {
  const rawTrimmed = String(rawUriOrPath || '').trim();
  if (!rawTrimmed) return [];
  const candidates = [];
  const push = (p) => {
    if (typeof p !== 'string' || !p) return;
    if (!candidates.includes(p)) candidates.push(p);
  };

  const addFor = (input) => {
    const lower = input.toLowerCase();
    if (lower.startsWith('file://docs/')) {
      const rel = input.slice('file://docs'.length);
      const decRel = safeDecode(rel);
      push(decRel);
      push(rel);
      push(`/data/storage/el2/share/r/docs${decRel}`);
      push(`/data/storage/el2/share/rw/docs${decRel}`);
      push(`/data/storage/el2/share/r/docs${rel}`);
      push(`/data/storage/el2/share/rw/docs${rel}`);
    } else if (lower.startsWith('file:///')) {
      const rel = input.slice('file://'.length);
      push(safeDecode(rel));
      push(rel);
    } else if (lower.startsWith('file://')) {
      const rest = input.slice('file://'.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx > 0) {
        const authority = rest.slice(0, slashIdx);
        const subPath = rest.slice(slashIdx);
        const decSub = safeDecode(subPath);
        push(decSub);
        push(subPath);
        push(`/data/storage/el2/share/r/${authority}${decSub}`);
        push(`/data/storage/el2/share/rw/${authority}${decSub}`);
        push(`/data/storage/el2/share/r/${authority}${subPath}`);
        push(`/data/storage/el2/share/rw/${authority}${subPath}`);
      } else {
        push(safeDecode(rest));
        push(rest);
      }
    } else if (input.startsWith('/')) {
      push(input);
      push(safeDecode(input));
    } else if (path.isAbsolute(input)) {
      push(input);
    }
  };

  if (rawTrimmed.toLowerCase().startsWith('file://')) {
    // Try both unstripped (preserves literal # in filenames) and query/hash-stripped forms
    addFor(rawTrimmed);
    const stripped = stripQueryAndHash(rawTrimmed);
    if (stripped !== rawTrimmed) addFor(stripped);
  } else {
    addFor(rawTrimmed);
  }

  return candidates;
}

function resolveReadableAudioFile(rawUriOrPath) {
  const isFileUri = typeof rawUriOrPath === 'string' && rawUriOrPath.trim().toLowerCase().startsWith('file://');
  const candidates = resolveCandidatePaths(rawUriOrPath);
  for (const candidate of candidates) {
    if (NON_AUDIO_EXT_RE.test(candidate)) continue;
    if (!isFileUri && !AUDIO_EXT_RE.test(candidate)) continue;
    let st = null;
    try {
      st = fs.statSync(candidate);
    } catch (_) {
      continue;
    }
    if (!st || !st.isFile() || st.size <= 0) continue;
    let fd = null;
    try {
      fd = fs.openSync(candidate, 'r');
    } catch (_) {
      continue;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
      }
    }
    const name = path.basename(candidate);
    return {
      fsPath: candidate,
      name,
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs || Date.now()),
      mimeType: guessAudioMime(name),
    };
  }
  return null;
}

function parseRangeHeader(rangeHeader, fileSize) {
  if (typeof rangeHeader !== 'string' || !rangeHeader.startsWith('bytes=')) return null;
  if (!Number.isFinite(fileSize) || fileSize <= 0) return { invalid: true };
  const firstPart = rangeHeader.slice(6).split(',')[0].trim();
  const dashIdx = firstPart.indexOf('-');
  if (dashIdx < 0) return { invalid: true };
  const startStr = firstPart.slice(0, dashIdx).trim();
  const endStr = firstPart.slice(dashIdx + 1).trim();
  if (!startStr && !endStr) return { invalid: true };
  if (!startStr) {
    const suffix = parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    const start = Math.max(0, fileSize - suffix);
    return { start, end: fileSize - 1 };
  }
  const start = parseInt(startStr, 10);
  if (!Number.isFinite(start) || start < 0 || start >= fileSize) return { invalid: true };
  if (!endStr) {
    return { start, end: fileSize - 1 };
  }
  const end = parseInt(endStr, 10);
  if (!Number.isFinite(end) || end < start) return { invalid: true };
  return { start, end: Math.min(end, fileSize - 1) };
}

function createExternalAudioServer(entriesById, token) {
  const server = http.createServer((req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain' });
        res.end('Method Not Allowed');
        return;
      }
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.searchParams.get('token') !== token) {
        res.writeHead(403, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        res.end('Forbidden');
        return;
      }
      const prefix = '/ext-audio/';
      if (!parsed.pathname.startsWith(prefix)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
      }
      const id = decodeURIComponent(parsed.pathname.slice(prefix.length));
      const entry = entriesById.get(id);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
      }
      let st = null;
      try {
        st = fs.statSync(entry.fsPath);
      } catch (_) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('File Unavailable');
        return;
      }
      if (!st.isFile() || st.size <= 0) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('File Unavailable');
        return;
      }
      const fileSize = st.size;
      const baseHeaders = {
        'Content-Type': entry.mimeType || 'audio/mpeg',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      };
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const range = parseRangeHeader(String(rangeHeader), fileSize);
        if (!range || range.invalid) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${fileSize}` });
          res.end();
          return;
        }
        const chunkLen = range.end - range.start + 1;
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${range.start}-${range.end}/${fileSize}`,
          'Content-Length': String(chunkLen),
        });
        if (method === 'HEAD') {
          res.end();
          return;
        }
        const stream = fs.createReadStream(entry.fsPath, { start: range.start, end: range.end });
        res.once('close', () => {
          if (!res.writableEnded) stream.destroy();
        });
        stream.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(500);
            res.end();
          } else {
            res.destroy();
          }
        });
        stream.pipe(res);
        return;
      }
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Length': String(fileSize),
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(entry.fsPath);
      res.once('close', () => {
        if (!res.writableEnded) stream.destroy();
      });
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(500);
          res.end();
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
    } catch (_) {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  return server;
}

const REGISTRY_MAX_ENTRIES = 128;

function makeExternalId(fsPath) {
  return 'ext_' + crypto.createHash('sha256').update(String(fsPath || '')).digest('hex').slice(0, 16);
}

function getRegistryPath() {
  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'ohos-external-audio-v1.json');
    }
  } catch (_) {}
  return '';
}

function loadRegistry() {
  const rp = getRegistryPath();
  if (!rp) return;
  try {
    if (!fs.existsSync(rp)) return;
    const raw = fs.readFileSync(rp, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (!item || !item.id || !item.fsPath) continue;
      state.entriesById.set(item.id, {
        id: item.id,
        name: item.name || path.basename(item.fsPath),
        uri: item.uri || '',
        url: '',
        fsPath: item.fsPath,
        size: Number(item.size || 0),
        mtimeMs: Number(item.mtimeMs || 0),
        mimeType: item.mimeType || guessAudioMime(item.fsPath),
      });
      state.idByFsPath.set(item.fsPath, item.id);
    }
  } catch (e) {
    log('loadRegistry failed: ' + String((e && e.message) || e));
  }
}

function saveRegistry() {
  const rp = getRegistryPath();
  if (!rp) return;
  const tmp = `${rp}.tmp`;
  try {
    const arr = Array.from(state.entriesById.values()).slice(-REGISTRY_MAX_ENTRIES).map((e) => ({
      id: e.id,
      name: e.name,
      uri: e.uri,
      fsPath: e.fsPath,
      size: e.size,
      mtimeMs: e.mtimeMs,
      mimeType: e.mimeType,
    }));
    fs.mkdirSync(path.dirname(rp), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(arr), 'utf8');
    fs.renameSync(tmp, rp);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    log('saveRegistry failed: ' + String((e && e.message) || e));
  }
}

const state = {
  installed: false,
  ipcInstalled: false,
  registryLoaded: false,
  server: null,
  serverPromise: null,
  port: 0,
  token: crypto.randomBytes(16).toString('hex'),
  seqCounter: 0,
  entriesById: new Map(),
  idByFsPath: new Map(),
  pendingEvent: null,
  recentByPath: new Map(),
};

function ensureHttpServer() {
  if (state.port > 0 && state.server) {
    return Promise.resolve(state.port);
  }
  if (state.serverPromise) {
    return state.serverPromise;
  }
  state.serverPromise = new Promise((resolve, reject) => {
    const server = createExternalAudioServer(state.entriesById, state.token);
    server.on('error', (err) => {
      if (state.port === 0) {
        state.serverPromise = null;
        reject(err);
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        state.serverPromise = null;
        reject(new Error('invalid loopback address'));
        return;
      }
      state.server = server;
      state.port = addr.port;
      if (typeof server.unref === 'function') server.unref();
      log(`loopback audio server listening on 127.0.0.1:${state.port}`);
      resolve(state.port);
    });
  });
  return state.serverPromise;
}

function findMainWindow(BrowserWindow) {
  const wins = BrowserWindow.getAllWindows().filter((w) => w && !w.isDestroyed());
  for (const w of wins) {
    try {
      const u = w.webContents && !w.webContents.isDestroyed() ? (w.webContents.getURL() || '') : '';
      if (u.includes('index.html') && !u.includes('remote=1') && !u.includes('perfCheck=1')) return w;
    } catch (_) {}
  }
  for (const w of wins) {
    try {
      const u = w.webContents && !w.webContents.isDestroyed() ? (w.webContents.getURL() || '') : '';
      if (!u.includes('remote=1') && !u.includes('perfCheck=1')) return w;
    } catch (_) {}
  }
  return null;
}

function focusMainWindow() {
  try {
    const { BrowserWindow } = require('electron');
    const win = findMainWindow(BrowserWindow);
    if (!win) return null;
    if (win.isMinimized && win.isMinimized()) win.restore();
    if (win.show) win.show();
    if (win.focus) win.focus();
    return win;
  } catch (_) {
    return null;
  }
}

function deliverOpenEventToRenderer(ev) {
  try {
    const { BrowserWindow } = require('electron');
    const win = findMainWindow(BrowserWindow);
    if (!win || !win.webContents || win.webContents.isDestroyed()) return false;
    const url = win.webContents.getURL() || '';
    if (!url || !url.includes('index.html')) return false;
    win.webContents.send('ohos-ext-audio:open', ev);
    return true;
  } catch (_) {
    return false;
  }
}

async function handleIncomingArg(raw, sourceLabel) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const parsed = unwrapIncomingTarget(trimmed);
  if (!parsed) return false;

  log(`incoming (${sourceLabel}): ${trimmed}`);
  if (parsed.kind === 'focus-only') {
    focusMainWindow();
    return true;
  }

  const resolved = resolveReadableAudioFile(parsed.target);
  if (!resolved) {
    log(`failed to resolve readable audio file (${sourceLabel}): ${parsed.target}`);
    return false;
  }

  const now = Date.now();
  const prevAt = state.recentByPath.get(resolved.fsPath) || 0;
  if (now - prevAt < 1500) {
    log(`deduped (${sourceLabel}): ${resolved.fsPath}`);
    focusMainWindow();
    return true;
  }

  let port = 0;
  try {
    port = await ensureHttpServer();
  } catch (err) {
    log(`loopback server start failed: ${String((err && err.message) || err)}`);
    return false;
  }

  state.recentByPath.set(resolved.fsPath, now);
  if (state.recentByPath.size > 64) {
    for (const [k, ts] of state.recentByPath.entries()) {
      if (now - ts > 10000) state.recentByPath.delete(k);
    }
  }

  const id = makeExternalId(resolved.fsPath);
  state.idByFsPath.set(resolved.fsPath, id);
  const url = `http://127.0.0.1:${port}/ext-audio/${encodeURIComponent(id)}?token=${state.token}`;
  const entry = {
    id,
    name: resolved.name,
    uri: parsed.target,
    url,
    fsPath: resolved.fsPath,
    size: resolved.size,
    mtimeMs: resolved.mtimeMs,
    mimeType: resolved.mimeType,
  };
  state.entriesById.set(id, entry);
  saveRegistry();

  state.seqCounter += 1;
  const ev = {
    seq: `${now}_${state.seqCounter}`,
    item: {
      id: entry.id,
      name: entry.name,
      uri: entry.uri,
      url: entry.url,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      mimeType: entry.mimeType,
    },
  };
  state.pendingEvent = ev;
  log(`ready (${sourceLabel}): id=${entry.id} name=${entry.name} size=${entry.size}B`);
  focusMainWindow();
  deliverOpenEventToRenderer(ev);
  return true;
}

function collectStringsFromAdditionalData(additionalData) {
  const out = [];
  if (!additionalData || typeof additionalData !== 'object') return out;
  for (const key of ['uri', 'url', 'filePath', 'path']) {
    const val = additionalData[key];
    if (typeof val === 'string' && val.trim()) out.push(val);
  }
  if (Array.isArray(additionalData.argv)) {
    for (const item of additionalData.argv) {
      if (typeof item === 'string' && item.trim()) out.push(item);
    }
  }
  return out;
}

function install() {
  if (state.installed) return;
  state.installed = true;
  const { app } = require('electron');

  app.on('open-url', (event, url) => {
    const parsed = unwrapIncomingTarget(url);
    if (!parsed) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    void handleIncomingArg(url, 'open-url');
  });

  app.on('open-file', (event, filePath) => {
    const parsed = unwrapIncomingTarget(filePath);
    if (!parsed) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    void handleIncomingArg(filePath, 'open-file');
  });

  app.on('second-instance', (_event, argv, _cwd, additionalData) => {
    if (Array.isArray(argv)) {
      for (const arg of argv.slice(1)) {
        if (unwrapIncomingTarget(arg)) {
          void handleIncomingArg(arg, 'second-instance');
        }
      }
    }
    for (const extra of collectStringsFromAdditionalData(additionalData)) {
      if (unwrapIncomingTarget(extra)) {
        void handleIncomingArg(extra, 'second-instance-data');
      }
    }
  });

  app.whenReady().then(() => {
    if (!state.registryLoaded) {
      state.registryLoaded = true;
      loadRegistry();
    }
    if (typeof app.hasSingleInstanceLock === 'function' && !app.hasSingleInstanceLock()) {
      return;
    }
    for (const arg of process.argv.slice(1)) {
      if (unwrapIncomingTarget(arg)) {
        void handleIncomingArg(arg, 'argv');
      }
    }
  });

  log('external audio listeners installed (open-url / open-file / second-instance / argv)');
}

function installIpc(ipcMain) {
  if (state.ipcInstalled || !ipcMain) return;
  state.ipcInstalled = true;
  const register = (channel, fn) => {
    try {
      if (ipcMain.removeHandler) ipcMain.removeHandler(channel);
    } catch (_) {}
    ipcMain.handle(channel, fn);
  };

  register('ohos-ext-audio:consume-pending', () => {
    const ev = state.pendingEvent;
    state.pendingEvent = null;
    return ev;
  });

  register('ohos-ext-audio:ack', (_event, seq) => {
    if (state.pendingEvent && state.pendingEvent.seq === String(seq || '')) {
      state.pendingEvent = null;
    }
    return true;
  });

  register('ohos-ext-audio:get-url', async (_event, id) => {
    if (!state.registryLoaded) {
      state.registryLoaded = true;
      loadRegistry();
    }
    const entry = state.entriesById.get(String(id || ''));
    if (!entry || !entry.fsPath) return null;
    try {
      const st = fs.statSync(entry.fsPath);
      if (!st.isFile() || st.size <= 0) return null;
    } catch (_) {
      return null;
    }
    try {
      const port = await ensureHttpServer();
      entry.url = `http://127.0.0.1:${port}/ext-audio/${encodeURIComponent(entry.id)}?token=${state.token}`;
      return entry.url;
    } catch (_) {
      return null;
    }
  });

  register('ohos-ext-audio:read-range', (_event, id, offset, length) => {
    const entry = state.entriesById.get(String(id || ''));
    if (!entry) return null;
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const safeLen = Math.max(1, Math.min(8 * 1024 * 1024, Math.floor(Number(length) || 262144)));
    let fd = null;
    try {
      fd = fs.openSync(entry.fsPath, 'r');
      const st = fs.fstatSync(fd);
      if (safeOffset >= st.size) return new Uint8Array(0);
      const toRead = Math.min(safeLen, st.size - safeOffset);
      const buf = Buffer.allocUnsafe(toRead);
      let total = 0;
      while (total < toRead) {
        const n = fs.readSync(fd, buf, total, toRead - total, safeOffset + total);
        if (n <= 0) break;
        total += n;
      }
      return new Uint8Array(buf.buffer, buf.byteOffset, total);
    } catch (err) {
      log(`read-range failed for ${entry.id}: ${String((err && err.message) || err)}`);
      return null;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
      }
    }
  });

  log('external audio IPC handlers installed');
}

module.exports = {
  install,
  installIpc,
  handleIncomingArg,
  unwrapIncomingTarget,
  resolveCandidatePaths,
  resolveReadableAudioFile,
  guessAudioMime,
  parseRangeHeader,
  createExternalAudioServer,
  makeExternalId,
};
