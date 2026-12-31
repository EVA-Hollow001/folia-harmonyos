// 鸿蒙（OpenHarmony）嵌入式透明视频导出桥（绕过应用沙箱 exec EACCES）。
// 优先加载原生 NAPI 库 libfolia_ffmpeg_napi.so；若不可用则自动启用纯 Node.js QuickTime Animation (rle ) 32-bit ARGB 编码器。
'use strict';

const fs = require('fs');
const path = require('path');

const EMBED_PATH = 'folia://embedded-ffmpeg';
const DEFAULT_VERSION = 'N-123075-ohos-embedded';
const DEFAULT_FORMATS = Object.freeze(['qtrle']);

let nativeMod = null;
let nativeTried = false;

function loadNative() {
  if (nativeTried) return nativeMod;
  nativeTried = true;
  const candidates = [
    '/data/storage/el1/bundle/libs/arm64/libfolia_ffmpeg_napi.so',
  ];
  for (const p of candidates) {
    try {
      const m = { exports: {} };
      process.dlopen(m, p);
      if (m.exports && typeof m.exports.probe === 'function') {
        nativeMod = m.exports;
        console.info('[ohos-ffmpeg] native libfolia_ffmpeg_napi loaded from ' + p);
        return nativeMod;
      }
    } catch (e) {
      console.warn('[ohos-ffmpeg] native load skipped (' + p + '): ' + String((e && e.message) || e));
    }
  }
  return null;
}

// ---------- 纯 Node.js QuickTime Animation (rle ) 32-bit ARGB 编码兜底 ----------
function makeAtom(tag, ...parts) {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(tag, 4, 4, 'ascii');
  return Buffer.concat([head, body]);
}

function u32be(v) { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0, 0); return b; }
function u16be(v) { const b = Buffer.alloc(2); b.writeUInt16BE(v & 0xffff, 0); return b; }

function encodeQtrleArgbFrame(bgra, w, h) {
  const rowArgb = Buffer.allocUnsafe(w * 4);
  const chunks = [];
  chunks.push(Buffer.from([0x00, 0x00])); // full-frame flags
  for (let y = 0; y < h; y++) {
    const rowOff = y * w * 4;
    for (let x = 0; x < w; x++) {
      const si = rowOff + x * 4;
      const di = x * 4;
      rowArgb[di] = bgra[si + 3];     // A
      rowArgb[di + 1] = bgra[si + 2]; // R
      rowArgb[di + 2] = bgra[si + 1]; // G
      rowArgb[di + 3] = bgra[si];     // B
    }
    const line = [];
    line.push(1); // skip code: column 0
    let x = 0;
    while (x < w) {
      const px = rowArgb.readUInt32BE(x * 4);
      let run = 1;
      while (x + run < w && run < 127 && rowArgb.readUInt32BE((x + run) * 4) === px) run++;
      if (run >= 2) {
        line.push((256 - run) & 0xff, rowArgb[x * 4], rowArgb[x * 4 + 1], rowArgb[x * 4 + 2], rowArgb[x * 4 + 3]);
        x += run;
      } else {
        const start = x;
        let lit = 1;
        x++;
        while (x < w && lit < 127) {
          if (x + 1 < w && rowArgb.readUInt32BE(x * 4) === rowArgb.readUInt32BE((x + 1) * 4)) break;
          lit++; x++;
        }
        line.push(lit & 0xff);
        for (let k = 0; k < lit * 4; k++) line.push(rowArgb[start * 4 + k]);
      }
    }
    line.push(0xff); // end of line
    chunks.push(Buffer.from(line));
  }
  chunks.push(Buffer.from([0x00])); // end-of-frame marker required by QuickTime RLE decoder
  const payload = Buffer.concat(chunks);
  const total = 4 + payload.length;
  return Buffer.concat([u32be(total), payload]);
}

function buildMoov(width, height, fps, sampleSizes, chunkOffsets) {
  const timescale = fps > 0 ? fps : 30;
  const count = sampleSizes.length;
  const matrix = Buffer.concat([u32be(0x00010000), u32be(0), u32be(0), u32be(0), u32be(0x00010000), u32be(0), u32be(0), u32be(0), u32be(0x40000000)]);
  const mvhd = makeAtom('mvhd', u32be(0), u32be(0), u32be(0), u32be(timescale), u32be(count), u32be(0x00010000), u16be(0x0100), Buffer.alloc(10), matrix, Buffer.alloc(24), u32be(2));
  const tkhd = makeAtom('tkhd', u32be(0x0f), u32be(0), u32be(0), u32be(1), u32be(0), u32be(count), Buffer.alloc(8), u16be(0), u16be(0), u16be(0), u16be(0), matrix, u32be(width << 16), u32be(height << 16));
  const mdhd = makeAtom('mdhd', u32be(0), u32be(0), u32be(0), u32be(timescale), u32be(count), u16be(0x55c4), u16be(0));
  const hname = Buffer.from('\x0cVideoHandler', 'ascii');
  const hdlr = makeAtom('hdlr', u32be(0), Buffer.from('mhlrvide', 'ascii'), Buffer.alloc(12), hname);
  const vmhd = makeAtom('vmhd', u32be(1), Buffer.alloc(8));
  const url = makeAtom('url ', u32be(1));
  const dref = makeAtom('dref', u32be(0), u32be(1), url);
  const dinf = makeAtom('dinf', dref);
  const cname = Buffer.alloc(32); cname[0] = 9; cname.write('Animation', 1, 'ascii');
  const rle = makeAtom('rle ', Buffer.alloc(6), u16be(1), u16be(0), u16be(0), Buffer.from('FFMP', 'ascii'), u32be(0), u32be(0x400), u16be(width), u16be(height), u32be(0x00480000), u32be(0x00480000), u32be(0), u16be(1), cname, u16be(32), u16be(0xffff));
  const stsd = makeAtom('stsd', u32be(0), u32be(1), rle);
  const stts = makeAtom('stts', u32be(0), u32be(1), u32be(count), u32be(1));
  const stsc = makeAtom('stsc', u32be(0), u32be(1), u32be(1), u32be(1), u32be(1));
  const stsz = makeAtom('stsz', u32be(0), u32be(0), u32be(count), ...sampleSizes.map(u32be));
  const stco = makeAtom('stco', u32be(0), u32be(count), ...chunkOffsets.map(u32be));
  const stbl = makeAtom('stbl', stsd, stts, stsc, stsz, stco);
  const minf = makeAtom('minf', vmhd, dinf, stbl);
  const mdia = makeAtom('mdia', mdhd, hdlr, minf);
  const trak = makeAtom('trak', tkhd, mdia);
  return makeAtom('moov', mvhd, trak);
}

function createJsSession({ outputPath, width, height, fps }) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const fd = fs.openSync(outputPath, 'w');
  const ftyp = Buffer.concat([u32be(20), Buffer.from('ftypqt  ', 'ascii'), u32be(0x20050300), Buffer.from('qt  ', 'ascii')]);
  fs.writeSync(fd, ftyp);
  const mdatStart = ftyp.length;
  const mdatHead = Buffer.concat([u32be(8), Buffer.from('mdat', 'ascii')]);
  fs.writeSync(fd, mdatHead);
  let pos = mdatStart + 8;
  const needBytes = width * height * 4;
  const sampleSizes = [];
  const chunkOffsets = [];
  let closed = false;
  return {
    writeFrame(bgraBuf) {
      if (closed) return false;
      if (!bgraBuf || bgraBuf.length < needBytes) return false;
      const sample = encodeQtrleArgbFrame(bgraBuf, width, height);
      fs.writeSync(fd, sample);
      sampleSizes.push(sample.length);
      chunkOffsets.push(pos);
      pos += sample.length;
      return true;
    },
    close() {
      if (closed) return true;
      closed = true;
      try {
        const mdatSize = pos - mdatStart;
        const sizeBuf = u32be(mdatSize);
        fs.writeSync(fd, sizeBuf, 0, 4, mdatStart);
        const moov = buildMoov(width, height, fps, sampleSizes, chunkOffsets);
        fs.writeSync(fd, moov, 0, moov.length, pos);
      } finally {
        try { fs.closeSync(fd); } catch (_) {}
      }
      return true;
    },
    abort() {
      if (!closed) {
        closed = true;
        try { fs.closeSync(fd); } catch (_) {}
      }
      try { fs.unlinkSync(outputPath); } catch (_) {}
    },
  };
}

function getStatus() {
  const nm = loadNative();
  if (nm) {
    try {
      const p = nm.probe();
      if (p && p.ok) {
        return {
          available: true,
          path: EMBED_PATH,
          version: p.version || DEFAULT_VERSION,
          formats: Array.isArray(p.formats) && p.formats.length ? p.formats : [...DEFAULT_FORMATS],
          backend: 'native-napi',
        };
      }
    } catch (_) {}
  }
  return {
    available: true,
    path: EMBED_PATH,
    version: DEFAULT_VERSION,
    formats: [...DEFAULT_FORMATS],
    backend: 'js-qtrle',
  };
}

function createSession({ outputPath, width, height, fps }) {
  const w = Math.max(2, Math.round(Number(width) || 320));
  const h = Math.max(2, Math.round(Number(height) || 180));
  const f = Math.max(1, Math.round(Number(fps) || 30));
  const nm = loadNative();
  if (nm) {
    try {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      if (nm.open(outputPath, w, h, f)) {
        const needBytes = w * h * 4;
        let closed = false;
        return {
          backend: 'native-napi',
          writeFrame(bgraBuf) {
            if (closed) return false;
            if (!bgraBuf || bgraBuf.length < needBytes) return false;
            return Boolean(nm.writeFrame(Buffer.from(bgraBuf)));
          },
          close() { if (closed) return true; closed = true; return Boolean(nm.close()); },
          abort() {
            if (!closed) { closed = true; try { nm.close(); } catch (_) {} }
            try { fs.unlinkSync(outputPath); } catch (_) {}
          },
        };
      }
    } catch (e) {
      console.warn('[ohos-ffmpeg] native session open failed, falling back to js-qtrle:', String(e));
    }
  }
  return Object.assign({ backend: 'js-qtrle' }, createJsSession({ outputPath, width: w, height: h, fps: f }));
}

function install() {
  const bridge = {
    EMBED_PATH,
    isAvailable: () => true,
    getStatus,
    createSession,
  };
  global.__ohosFfmpegBridge = bridge;
  const st = getStatus();
  console.info('[ohos-ffmpeg] bridge installed:', JSON.stringify(st));
  return bridge;
}

module.exports = { install, getStatus, createSession, EMBED_PATH };
