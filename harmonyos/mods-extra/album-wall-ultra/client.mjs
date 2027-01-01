// client.mjs — Cover Flow 3D 专辑墙（Folium 2 homeTab 整页）
//
// 基于 GitHub 高星开源项目 ashishgogula/coverflow (★155, MIT) 的弹簧物理与透视公式移植重构：
// - 纯 CSS 3D transform + GPU 合成，零 WebGL 上下文，彻底杜绝 GL_INVALID_OPERATION 与黑屏
// - 精确复刻上游弹簧参数 (stiffness=150, damping=30, mass=1)、位置/旋转/纵深/明暗与镜面倒影
// - DOM 虚拟化复用池：无论曲库有多少张专辑，同一时刻仅挂载中心附近最多 19 张卡片，120Hz 丝滑
// - 完整保留 Folia 多数据源（队列 / 本地 / Navidrome / 歌单）、实时队列同步、搜索排序、随机漫游、
//   全屏 (F3)、侧滑返回 (hostBack.ts)、可选立体声翻页音效（默认关闭避免干扰 HiFi）、鸿蒙微震动
// - 零 Bug 纯 CSS 黑胶唱片详情层：与原版 album-wall-folia 完全共存、互不修改

const PREFS_KEY = 'folia_awu_coverflow_prefs_v2';
const COVER_URL_RE = /^(https?|data|blob|file|[a-z][a-z0-9+.-]*-cover):/i;
const VIRTUAL_RADIUS = 9;
const label = (zh, en) => ({ 'zh-CN': zh, en });

const DEFAULT_PREFS = {
  source: 'queue',      // queue | local | navidrome | playlists
  sort: 'default',      // default | title | artist | year
  rotation: 50,         // 35 | 50 | 65
  enableReflection: true,
  enableAudio: false,   // default OFF so HiFi / USB DAC path is never touched
  haptics: true,
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const p = JSON.parse(raw);
    return {
      source: ['queue', 'local', 'navidrome', 'playlists'].includes(p.source) ? p.source : 'queue',
      sort: ['default', 'title', 'artist', 'year'].includes(p.sort) ? p.sort : 'default',
      rotation: [35, 50, 65].includes(Number(p.rotation)) ? Number(p.rotation) : 50,
      enableReflection: p.enableReflection !== false,
      enableAudio: p.enableAudio === true,
      haptics: p.haptics !== false,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(p) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch {}
}

function textOf(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join(' / ');
  if (typeof v === 'object') {
    for (const k of ['name', 'title', 'artist', 'text', 'value']) {
      if (v[k] != null) {
        const s = textOf(v[k]);
        if (s) return s;
      }
    }
  }
  return '';
}

function fmtDur(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '';
  const m = Math.floor(n / 60);
  const s = Math.floor(n % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function coverUrlOf(v) {
  if (!v) return '';
  if (typeof v === 'string') {
    const s = v.trim();
    return COVER_URL_RE.test(s) ? s : '';
  }
  if (Array.isArray(v)) {
    for (const x of v) {
      const s = coverUrlOf(x);
      if (s) return s;
    }
    return '';
  }
  for (const k of ['coverUrl', 'cover', 'artwork', 'artworkUrl', 'picture', 'image', 'url', 'picUrl']) {
    const s = coverUrlOf(v[k]);
    if (s) return s;
  }
  return '';
}

function seedOf(s) {
  let h = 2166136261 >>> 0;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function domFromHue(hue, sat = 0.42, lig = 0.36) {
  const a = sat * Math.min(lig, 1 - lig);
  const ch = (n) => {
    const k = (n + hue / 30) % 12;
    return Math.round((lig - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255);
  };
  const r = ch(0), g = ch(8), b = ch(4);
  return { r, g, b, hex: '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('') };
}

const domCache = new Map();
const placeholderCache = new Map();

function extractDominantFromImg(img, key) {
  if (domCache.has(key)) return domCache.get(key);
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 24;
    const x = c.getContext('2d');
    x.drawImage(img, 0, 0, 24, 24);
    const d = x.getImageData(0, 0, 24, 24).data;
    const bins = new Map();
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 128) continue;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
      const sat = mx > 0 ? (mx - mn) / mx : 0;
      const w = 0.35 + sat * 1.6 + (lum > 0.12 && lum < 0.86 ? 0.75 : 0);
      const k = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
      const cur = bins.get(k) || { w: 0, r: 0, g: 0, b: 0 };
      cur.w += w; cur.r += r * w; cur.g += g * w; cur.b += b * w;
      bins.set(k, cur);
    }
    let best = null;
    for (const v of bins.values()) { if (!best || v.w > best.w) best = v; }
    if (!best || best.w <= 0) throw new Error('empty');
    const out = {
      r: Math.round(best.r / best.w),
      g: Math.round(best.g / best.w),
      b: Math.round(best.b / best.w),
    };
    if (domCache.size > 200) domCache.clear();
    domCache.set(key, out);
    return out;
  } catch {
    const out = domFromHue(seedOf(key) % 360, 0.44, 0.38);
    domCache.set(key, out);
    return out;
  }
}

function makePlaceholderCover(title, artist) {
  const k = `${title}|${artist}`;
  if (placeholderCache.has(k)) return placeholderCache.get(k);
  try {
    const h = seedOf(k) % 360;
    const h2 = (h + 42) % 360;
    const c = document.createElement('canvas');
    c.width = c.height = 420;
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 420, 420);
    g.addColorStop(0, `hsl(${h}, 36%, 24%)`);
    g.addColorStop(0.65, `hsl(${h2}, 30%, 14%)`);
    g.addColorStop(1, '#0b0c10');
    x.fillStyle = g;
    x.fillRect(0, 0, 420, 420);
    x.strokeStyle = 'rgba(255,255,255,0.1)';
    x.lineWidth = 1;
    x.strokeRect(20, 20, 380, 380);
    x.fillStyle = 'rgba(255,255,255,0.82)';
    x.font = '600 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    x.fillText('COVER FLOW ARCHIVE', 38, 56);
    x.font = '700 32px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    const chars = Array.from(String(title || '未知专辑'));
    const lines = chars.length > 10 ? [chars.slice(0, 10).join(''), chars.slice(10, 20).join('')] : [chars.join('')];
    lines.forEach((ln, i) => x.fillText(ln, 38, 304 + i * 40, 344));
    x.fillStyle = 'rgba(255,255,255,0.56)';
    x.font = '500 15px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    x.fillText(String(artist || '').slice(0, 26), 38, lines.length > 1 ? 378 : 344, 344);
    const dataUrl = c.toDataURL('image/png');
    if (placeholderCache.size > 200) placeholderCache.clear();
    placeholderCache.set(k, dataUrl);
    return dataUrl;
  } catch {
    return '';
  }
}

let lastHapticAt = 0;
function triggerHaptic(enabled, ms = 5) {
  if (!enabled) return;
  const now = performance.now();
  if (now - lastHapticAt < 42) return;
  lastHapticAt = now;
  try {
    if (typeof window.__ohosHaptic === 'function') {
      window.__ohosHaptic(ms, 'tick');
      return;
    }
    if (window.foliaMobile && typeof window.foliaMobile.vibrate === 'function') {
      window.foliaMobile.vibrate(ms);
    }
  } catch {}
}

// Ported stereo acoustic tick from ashishgogula/coverflow (MIT), lazily initialized only when enabled.
function createTickAudio() {
  let ctx = null;
  const AudioCtx = typeof window !== 'undefined'
    ? (window.AudioContext || window.webkitAudioContext || null)
    : null;
  return {
    play(direction, velocity = 1, enabled = false) {
      if (!enabled || !AudioCtx) return;
      try {
        if (!ctx) ctx = new AudioCtx();
        const fire = () => {
          const t = ctx.currentTime;
          const vn = Math.min(Math.abs(velocity) / 300, 1);
          const peakGain = 0.22 * (0.55 + vn * 0.45);
          const freq = 1600 * (0.88 + vn * 0.24);
          const bodyDur = 0.022 - vn * 0.008;
          const clickDur = bodyDur * 0.3;
          const panStart = direction === 'left' ? 0.7 : -0.7;
          const panEnd = direction === 'left' ? -0.7 : 0.7;

          const panner = ctx.createStereoPanner();
          panner.pan.setValueAtTime(panStart, t);
          panner.pan.linearRampToValueAtTime(panEnd, t + bodyDur);
          panner.connect(ctx.destination);

          const bodyGain = ctx.createGain();
          bodyGain.gain.setValueAtTime(peakGain, t);
          bodyGain.gain.exponentialRampToValueAtTime(0.0001, t + bodyDur);
          bodyGain.connect(panner);

          const filter = ctx.createBiquadFilter();
          filter.type = 'bandpass';
          filter.frequency.value = freq;
          filter.Q.value = 6;
          filter.connect(bodyGain);

          const osc = ctx.createOscillator();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(freq * 1.25, t);
          osc.frequency.exponentialRampToValueAtTime(freq * 0.65, t + bodyDur);
          osc.connect(filter);
          osc.start(t);
          osc.stop(t + bodyDur);

          const nSamples = Math.max(1, Math.ceil(ctx.sampleRate * clickDur));
          const noiseBuf = ctx.createBuffer(1, nSamples, ctx.sampleRate);
          const d = noiseBuf.getChannelData(0);
          for (let i = 0; i < nSamples; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (nSamples * 0.2));

          const noiseGain = ctx.createGain();
          noiseGain.gain.setValueAtTime(peakGain * 0.35, t);
          noiseGain.gain.exponentialRampToValueAtTime(0.0001, t + clickDur);
          noiseGain.connect(panner);

          const noiseHp = ctx.createBiquadFilter();
          noiseHp.type = 'highpass';
          noiseHp.frequency.value = 2400;
          noiseHp.connect(noiseGain);

          const noise = ctx.createBufferSource();
          noise.buffer = noiseBuf;
          noise.connect(noiseHp);
          noise.start(t);
          noise.stop(t + clickDur);
        };
        if (ctx.state === 'suspended') ctx.resume().then(fire).catch(() => {});
        else fire();
      } catch {}
    },
    dispose() {
      try { if (ctx) ctx.close().catch(() => {}); } catch {}
      ctx = null;
    },
  };
}

// Local cover resolver (fallback when queue items lack direct coverUrl)
const MOUNT_HOST_RE = /(FoliumMountHost-[A-Za-z0-9_-]+\.js)/;
const EARLY_MOUNT_HOST_URL = (() => {
  try {
    if (typeof performance === 'undefined') return '';
    const hit = (performance.getEntriesByType?.('resource') || []).find(e => typeof e.name === 'string' && MOUNT_HOST_RE.test(e.name));
    return hit ? hit.name : '';
  } catch { return ''; }
})();
let localCoverBridgePromise = null;
function getLocalCoverBridge() {
  if (typeof window !== 'undefined' && typeof window.__foliaResolveSongRef === 'function') {
    return Promise.resolve(window.__foliaResolveSongRef);
  }
  if (localCoverBridgePromise) return localCoverBridgePromise;
  localCoverBridgePromise = (async () => {
    try {
      let url = EARLY_MOUNT_HOST_URL;
      if (!url) {
        const hit = (performance.getEntriesByType?.('resource') || []).find(e => typeof e.name === 'string' && MOUNT_HOST_RE.test(e.name));
        if (hit) url = hit.name;
      }
      if (!url) {
        const node = [...document.querySelectorAll('link[rel="modulepreload"], link[rel="preload"], script[src]')].find(n => MOUNT_HOST_RE.test(n.href || n.src || ''));
        if (node) url = node.href || node.src || '';
      }
      if (!url) { localCoverBridgePromise = null; return null; }
      const mod = await import(url);
      const fn = Object.values(mod).find(v => typeof v === 'function' && v.length === 1 && /ref/i.test(Function.prototype.toString.call(v).slice(0, 80)));
      return fn || null;
    } catch {
      localCoverBridgePromise = null;
      return null;
    }
  })();
  return localCoverBridgePromise;
}

const resolvedCoverCache = new Map();
async function resolveAlbumCoverUrl(folium, album) {
  if (album.cover && COVER_URL_RE.test(album.cover)) return album.cover;
  if (resolvedCoverCache.has(album.key)) return resolvedCoverCache.get(album.key);
  const s = album.sampleSong;
  if (s) {
    try {
      const omni = folium && folium.omni;
      if (omni && typeof omni.describeSong === 'function') {
        const dto = omni.describeSong(s);
        const u = coverUrlOf(dto && dto.album) || coverUrlOf(dto);
        if (u) { resolvedCoverCache.set(album.key, u); return u; }
      }
    } catch {}
    if (typeof s.ref === 'string') {
      try {
        const fn = await getLocalCoverBridge();
        const raw = fn ? fn(s.ref) : null;
        const assetId = raw && (raw.localCoverAssetId || (raw.local && raw.local.localCoverAssetId));
        if (assetId) {
          const u = `folia-cover://asset/${encodeURIComponent(assetId)}`;
          resolvedCoverCache.set(album.key, u);
          return u;
        }
        const deep = coverUrlOf(raw && raw.album) || coverUrlOf(raw);
        if (deep) { resolvedCoverCache.set(album.key, deep); return deep; }
      } catch {}
    }
  }
  return '';
}

function readQueueDtos(folium) {
  try {
    const pb = folium && folium.playback;
    if (!pb || typeof pb.getQueue !== 'function') return [];
    const PAGE = 200;
    const norm = (x) => {
      if (!x) return null;
      if (x.song && typeof x.song === 'object') {
        const s = x.song;
        return typeof x.ref === 'string' && !s.ref ? { ...s, ref: x.ref } : s;
      }
      return x;
    };
    const first = pb.getQueue({ offset: 0, limit: PAGE });
    if (!first) return [];
    const all = (first.items || []).map(norm).filter(Boolean);
    const total = Number(first.total) || all.length;
    for (let off = all.length; off < total && off < 2000; off += PAGE) {
      const page = pb.getQueue({ offset: off, limit: PAGE });
      const items = (page && page.items) || [];
      if (!items.length) break;
      for (const it of items) {
        const n = norm(it);
        if (n) all.push(n);
      }
    }
    return all;
  } catch { return []; }
}

function buildQueueAlbums(folium) {
  const queue = readQueueDtos(folium);
  const groups = new Map();
  const out = [];
  for (let qi = 0; qi < queue.length; qi++) {
    const s = queue[qi];
    const title = textOf(s.album && (typeof s.album === 'string' ? s.album : (s.album.name || s.album.title))) || '未知专辑';
    const key = `q:${title}`;
    const artist = textOf(s.artist || s.artists || '');
    const cover = coverUrlOf(s.album) || coverUrlOf(s);
    const dur = Number(s.durationMs > 0 ? s.durationMs / 1000 : (s.duration > 1000 ? s.duration / 1000 : s.duration)) || 0;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        title,
        artist,
        year: Number(s.year) || 0,
        songCount: 0,
        cover: cover || '',
        source: 'queue',
        sampleSong: s,
        tracks: [],
      };
      groups.set(key, g);
      out.push(g);
    }
    if (!g.cover && cover) g.cover = cover;
    if (!g.artist && artist) g.artist = artist;
    g.tracks.push({
      key: String(s.ref || s.id || `${key}:${qi}`),
      title: textOf(s.title || s.name) || '未知曲目',
      artist,
      album: title,
      duration: dur,
      cover: cover || g.cover,
      queueIndex: qi,
      songDto: s,
    });
    g.songCount = g.tracks.length;
  }
  return out;
}

function queueSignature(folium) {
  try {
    const pb = folium && folium.playback;
    if (!pb || typeof pb.getQueue !== 'function') return '';
    const first = pb.getQueue({ offset: 0, limit: 8 });
    if (!first) return '0';
    const items = first.items || [];
    const total = Number(first.total) || items.length;
    const head = items.map(x => {
      const s = (x && x.song) || x || {};
      return String(s.ref || s.id || s.title || '');
    }).join('|');
    return `${total}#${head}`;
  } catch { return ''; }
}

function sortAlbums(list, mode) {
  if (mode === 'default') return list;
  const copy = list.slice();
  if (mode === 'title') copy.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
  else if (mode === 'artist') copy.sort((a, b) => (a.artist || '').localeCompare(b.artist || '', 'zh-CN') || a.title.localeCompare(b.title, 'zh-CN'));
  else if (mode === 'year') copy.sort((a, b) => (b.year || 0) - (a.year || 0) || a.title.localeCompare(b.title, 'zh-CN'));
  return copy;
}

const CSS = `
.awu-root{
  --awu-top-safe:0px;
  position:relative;width:100%;height:100%;min-width:280px;min-height:240px;overflow:hidden;
  background:var(--bg-color,#070709);color:var(--text-primary,#f4f2ee);
  font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI","PingFang SC","HarmonyOS Sans SC","Microsoft YaHei",sans-serif;
  -webkit-user-select:none;user-select:none;isolation:isolate;outline:none;
}
.awu-root.awu-fs{--awu-top-safe:var(--safe-area-top,0px);position:fixed;inset:0;width:100vw;height:100vh;z-index:2147483000;}
.awu-ambience{
  position:absolute;inset:-16%;pointer-events:none;z-index:0;
  background:radial-gradient(54% 50% at 50% 46%, rgba(var(--ar,96),var(--ag,114),var(--ab,140),0.28) 0%, rgba(var(--ar,96),var(--ag,114),var(--ab,140),0.06) 46%, transparent 74%);
  transition:background .5s ease;
}
.awu-vignette{
  position:absolute;inset:0;pointer-events:none;z-index:1;
  background:radial-gradient(circle at 50% 44%, transparent 38%, color-mix(in srgb,var(--bg-color,#070709) 34%,transparent) 100%);
}

/* Minimal Editorial Top Bar (accessible on both tablet and phone) */
.awu-topbar{
  position:absolute;left:0;right:0;top:0;z-index:12;
  display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:calc(14px + var(--awu-top-safe,0px)) 18px 8px;
  pointer-events:none;
}
.awu-brand{display:flex;align-items:center;gap:8px;min-width:0;pointer-events:auto;}
.awu-title{font-size:13px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;white-space:nowrap;}
.awu-sources{
  display:flex;align-items:center;gap:2px;padding:3px;border-radius:999px;pointer-events:auto;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 14%,transparent);
  background:color-mix(in srgb,var(--bg-color,#09090b) 56%,transparent);
  backdrop-filter:blur(18px) saturate(1.3);
  overflow-x:auto;scrollbar-width:none;max-width:46vw;
}
.awu-sources::-webkit-scrollbar{display:none;}
.awu-seg{
  appearance:none;border:0;background:transparent;color:inherit;cursor:pointer;
  font:500 11.5px/1 inherit;letter-spacing:0.03em;padding:7px 11px;border-radius:999px;
  opacity:0.62;transition:opacity .16s,background .16s;white-space:nowrap;flex:none;
}
.awu-seg:hover{opacity:0.95;}
.awu-seg.active{
  opacity:1;font-weight:650;
  background:color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);
  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--text-primary,#fff) 22%,transparent);
}
.awu-tools{display:flex;align-items:center;gap:6px;pointer-events:auto;flex:none;}
.awu-ico{
  appearance:none;cursor:pointer;height:32px;min-width:32px;padding:0 9px;border-radius:999px;
  display:inline-flex;align-items:center;justify-content:center;gap:4px;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 15%,transparent);
  background:color-mix(in srgb,var(--bg-color,#09090b) 56%,transparent);
  color:inherit;font:500 12px/1 inherit;backdrop-filter:blur(16px);
  opacity:0.84;transition:opacity .16s,background .16s,border-color .16s;
}
.awu-ico:hover{opacity:1;background:color-mix(in srgb,var(--text-primary,#fff) 12%,transparent);}
.awu-ico.on{opacity:1;border-color:color-mix(in srgb,var(--text-accent,#9adbc0) 58%,transparent);}

/* Cover Flow 3D Stage (ported from ashishgogula/coverflow MIT) */
.awu-stage-cf{
  position:absolute;left:0;right:0;top:54px;bottom:140px;z-index:2;
  display:flex;align-items:center;justify-content:center;
  perspective:1000px;perspective-origin:50% 48%;
  touch-action:pan-y;cursor:grab;overflow:hidden;
  transition:bottom .26s cubic-bezier(.32,.72,0,1);
}
.awu-stage-cf.is-dragging{cursor:grabbing;}
.awu-track-3d{
  position:relative;width:100%;height:100%;
  display:flex;align-items:center;justify-content:center;
  transform-style:preserve-3d;pointer-events:none;
}
.awu-card{
  position:absolute;top:50%;left:50%;
  transform-style:preserve-3d;will-change:transform,filter;
  pointer-events:auto;cursor:pointer;
}
.awu-stage-cf.is-dragging .awu-card{cursor:grabbing;}
.awu-card-face{
  position:relative;width:100%;height:100%;border-radius:12px;background:var(--bg-color,#0a0a0d);
  box-shadow:0 26px 56px rgba(0,0,0,0.46),0 8px 20px rgba(0,0,0,0.28);
}
.awu-card-border{
  position:absolute;inset:0;border-radius:12px;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);z-index:3;pointer-events:none;
}
.awu-card-inner{
  position:relative;width:100%;height:100%;overflow:hidden;border-radius:12px;
}
.awu-card-inner img{
  width:100%;height:100%;object-fit:cover;display:block;pointer-events:none;
  -webkit-user-drag:none;
}
.awu-card-sheen{
  position:absolute;inset:0;z-index:2;pointer-events:none;
  background:linear-gradient(135deg,rgba(255,255,255,0.18) 0%,rgba(255,255,255,0.03) 38%,transparent 62%);
}
.awu-card-refl{
  position:absolute;left:0;top:100%;height:42%;width:100%;
  margin-top:2px;pointer-events:none;overflow:hidden;
  transform-origin:top center;transform:rotateX(12deg) translateZ(0);
  will-change:transform;
  -webkit-mask-image:linear-gradient(to bottom, rgba(0,0,0,0.48) 0%, rgba(0,0,0,0.16) 48%, transparent 100%);
  mask-image:linear-gradient(to bottom, rgba(0,0,0,0.48) 0%, rgba(0,0,0,0.16) 48%, transparent 100%);
}
.awu-card-refl-inner{
  width:100%;height:100%;transform:scaleY(-1);border-radius:12px;overflow:hidden;
  background:transparent;
}
.awu-card-refl-inner img{
  width:100%;height:100%;object-fit:cover;display:block;pointer-events:none;
}

/* Side nudge arrows */
.awu-arrow{
  position:absolute;top:46%;transform:translateY(-50%);z-index:8;
  width:38px;height:56px;border-radius:999px;border:0;cursor:pointer;
  background:transparent;color:inherit;opacity:0.28;font-size:28px;line-height:1;
  transition:opacity .18s,background .18s;display:flex;align-items:center;justify-content:center;
}
.awu-arrow:hover{opacity:0.92;background:color-mix(in srgb,var(--text-primary,#fff) 9%,transparent);}
.awu-arrow.prev{left:10px;}
.awu-arrow.next{right:10px;}

/* Search & Settings Popovers */
.awu-search-bar{
  position:absolute;top:calc(56px + var(--awu-top-safe,0px));right:18px;z-index:16;
  display:none;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;width:min(300px,calc(100vw - 36px));
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 20%,transparent);
  background:color-mix(in srgb,var(--bg-color,#09090b) 84%,transparent);
  backdrop-filter:blur(22px) saturate(1.4);box-shadow:0 16px 40px rgba(0,0,0,0.44);
}
.awu-search-bar.awu-open{display:flex;}
.awu-search-bar input{
  flex:1;min-width:0;border:0;outline:0;background:transparent;color:inherit;font:500 13px/1.2 inherit;
}
.awu-search-bar input::placeholder{opacity:0.45;}

.awu-popover{
  position:absolute;top:calc(56px + var(--awu-top-safe,0px));right:18px;z-index:16;
  display:none;flex-direction:column;gap:14px;width:min(312px,calc(100vw - 32px));max-height:70vh;overflow-y:auto;
  padding:16px;border-radius:18px;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);
  background:color-mix(in srgb,var(--bg-color,#0b0b0e) 86%,transparent);
  backdrop-filter:blur(26px) saturate(1.5);box-shadow:0 24px 60px rgba(0,0,0,0.52);
}
.awu-popover.awu-open{display:flex;}
.awu-pop-sec{display:flex;flex-direction:column;gap:7px;}
.awu-pop-lbl{font-size:10.5px;font-weight:650;letter-spacing:0.12em;text-transform:uppercase;opacity:0.5;}
.awu-pop-grid{display:flex;flex-wrap:wrap;gap:5px;}
.awu-chip{
  appearance:none;cursor:pointer;border:1px solid color-mix(in srgb,var(--text-primary,#fff) 14%,transparent);
  background:color-mix(in srgb,var(--text-primary,#fff) 4%,transparent);
  color:inherit;font:500 11.5px/1 inherit;padding:7px 11px;border-radius:999px;opacity:0.78;transition:all .15s;
}
.awu-chip:hover{opacity:1;background:color-mix(in srgb,var(--text-primary,#fff) 10%,transparent);}
.awu-chip.active{
  opacity:1;font-weight:650;
  border-color:color-mix(in srgb,var(--text-accent,#9adbc0) 60%,transparent);
  background:color-mix(in srgb,var(--text-accent,#9adbc0) 18%,transparent);
}
.awu-trow{display:flex;align-items:center;justify-content:space-between;font-size:12.5px;padding:2px 0;cursor:pointer;}
.awu-switch{
  position:relative;width:36px;height:20px;border-radius:999px;
  background:color-mix(in srgb,var(--text-primary,#fff) 18%,transparent);transition:background .18s;
}
.awu-switch::after{
  content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;
  background:#fff;transition:transform .18s cubic-bezier(.2,.8,.2,1);box-shadow:0 1px 3px rgba(0,0,0,0.35);
}
.awu-switch.on{background:var(--text-accent,#72d6ab);}
.awu-switch.on::after{transform:translateX(16px);}

/* Bottom Caption & Scrubber (dynamically clears Folia floating capsule) */
.awu-dock{
  position:absolute;left:50%;transform:translateX(-50%);z-index:10;
  bottom:calc(12px + var(--folia-home-bar-clearance,0px) + var(--safe-area-bottom,0px));
  width:min(540px,calc(100vw - 32px));
  display:flex;flex-direction:column;align-items:center;gap:6px;pointer-events:none;
  transition:bottom .26s cubic-bezier(.32,.72,0,1);
}
.awu-root.awu-fs .awu-dock{bottom:calc(18px + var(--safe-area-bottom,0px));}
.awu-cap{text-align:center;max-width:100%;padding:0 8px;pointer-events:auto;cursor:pointer;transition:opacity .2s,transform .2s;}
.awu-cap.swap{opacity:0;transform:translateY(5px);}
.awu-cap-title{
  font-size:clamp(16px,2.2vw,22px);font-weight:700;letter-spacing:-0.01em;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  text-shadow:0 2px 16px rgba(0,0,0,0.45);
}
.awu-cap-meta{
  margin-top:3px;font-size:12px;opacity:0.64;letter-spacing:0.04em;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums;
}
.awu-scrub-wrap{
  position:relative;width:min(360px,86%);display:flex;align-items:center;gap:10px;pointer-events:auto;
}
.awu-idx{font-size:10.5px;font-variant-numeric:tabular-nums;opacity:0.54;letter-spacing:0.08em;min-width:44px;}
.awu-idx.right{text-align:right;}
.awu-scrub{flex:1;-webkit-appearance:none;appearance:none;height:18px;background:transparent;cursor:pointer;margin:0;}
.awu-scrub::-webkit-slider-runnable-track{
  height:2px;border-radius:999px;background:color-mix(in srgb,var(--text-primary,#fff) 22%,transparent);
}
.awu-scrub::-webkit-slider-thumb{
  -webkit-appearance:none;appearance:none;width:12px;height:12px;border-radius:50%;margin-top:-5px;
  background:var(--text-primary,#fff);box-shadow:0 0 12px rgba(var(--ar,180),var(--ag,200),var(--ab,220),0.7);
  transition:transform .12s;
}
.awu-scrub:active::-webkit-slider-thumb{transform:scale(1.3);}
.awu-scrub-tip{
  position:absolute;bottom:24px;left:50%;transform:translateX(-50%);
  padding:4px 10px;border-radius:999px;font-size:11px;white-space:nowrap;max-width:260px;overflow:hidden;text-overflow:ellipsis;
  background:color-mix(in srgb,var(--bg-color,#0b0b0e) 88%,transparent);
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);
  backdrop-filter:blur(12px);opacity:0;pointer-events:none;transition:opacity .15s;
}
.awu-scrub-tip.show{opacity:1;}

.awu-load{
  position:absolute;inset:0;z-index:9;display:flex;align-items:center;justify-content:center;
  text-align:center;font-size:13px;letter-spacing:0.06em;opacity:0.68;padding:28px;line-height:1.9;
  pointer-events:none;white-space:pre-wrap;
}
.awu-load.interactive{pointer-events:auto;}
.awu-empty-actions{margin-top:14px;display:flex;flex-wrap:wrap;justify-content:center;gap:8px;}

.awu-toast{
  position:absolute;left:50%;top:calc(58px + var(--awu-top-safe,0px));transform:translateX(-50%) translateY(-6px);
  z-index:30;padding:6px 14px;border-radius:999px;font-size:11.5px;letter-spacing:0.03em;
  background:color-mix(in srgb,var(--bg-color,#09090b) 88%,transparent);
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 18%,transparent);
  backdrop-filter:blur(16px);opacity:0;pointer-events:none;transition:opacity .2s,transform .2s;
}
.awu-toast.show{opacity:1;transform:translateX(-50%) translateY(0);}

/* Pure-CSS Bug-Free Album Detail Overlay (.awu-page.awu-open for hostBack.ts) */
.awu-page{
  position:absolute;inset:0;z-index:22;display:none;align-items:stretch;justify-content:center;
  background:color-mix(in srgb,var(--bg-color,#070709) 93%,transparent);
  backdrop-filter:blur(28px) saturate(1.25);
}
.awu-page.awu-open{display:flex;}
.awu-page-inner{
  display:flex;width:100%;height:100%;min-height:0;box-sizing:border-box;gap:28px;
  padding:calc(22px + var(--awu-top-safe,0px)) 28px calc(20px + var(--folia-home-bar-clearance,0px) + var(--safe-area-bottom,0px));
}
.awu-root.awu-fs .awu-page-inner{padding-bottom:calc(24px + var(--safe-area-bottom,0px));}
.awu-page-stage{
  width:min(44%,460px);flex:none;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;
}
.awu-back{
  align-self:flex-start;appearance:none;border:0;background:transparent;color:inherit;cursor:pointer;
  padding:4px 8px 4px 0;font:500 12.5px/1 inherit;letter-spacing:0.06em;opacity:0.6;
  display:inline-flex;align-items:center;gap:6px;transition:opacity .16s;
}
.awu-back:hover{opacity:1;}
.awu-vinyl-wrap{
  position:relative;width:min(100%,340px);aspect-ratio:1/1;display:flex;align-items:center;justify-content:flex-start;
}
.awu-v-sleeve{
  position:relative;z-index:2;width:72%;aspect-ratio:1/1;border-radius:10px;overflow:hidden;
  box-shadow:0 26px 56px rgba(0,0,0,0.62);border:1px solid rgba(255,255,255,0.18);
  transition:transform .6s cubic-bezier(.22,.7,.24,1);
}
.awu-v-sleeve img{width:100%;height:100%;object-fit:cover;display:block;}
.awu-v-disc-carrier{
  position:absolute;right:0;top:50%;width:68%;aspect-ratio:1/1;margin-top:-34%;z-index:1;
  transform:translateX(-28%);opacity:0.4;
  transition:transform .75s cubic-bezier(.22,.7,.24,1),opacity .45s ease;
}
.awu-vinyl-wrap.out .awu-v-disc-carrier{transform:translateX(0);opacity:1;}
.awu-v-disc{
  position:relative;width:100%;height:100%;border-radius:50%;
  background:radial-gradient(circle at 50% 50%,
    rgba(var(--vr,120),var(--vg,130),var(--vb,150),0.95) 0 18%,
    #111216 19% 100%);
  box-shadow:0 22px 48px rgba(0,0,0,0.58),inset 0 0 0 1px rgba(255,255,255,0.2);
  animation:awu-spin 18s linear infinite;
}
.awu-vinyl-wrap.paused .awu-v-disc,.awu-vinyl-wrap:not(.out) .awu-v-disc{animation-play-state:paused;}
.awu-v-disc::before{
  content:'';position:absolute;inset:0;border-radius:50%;
  background:repeating-radial-gradient(circle at center,rgba(255,255,255,0.06) 0 1px,rgba(0,0,0,0.08) 1px 3px,transparent 3px 6px);
}
.awu-v-disc::after{
  content:'';position:absolute;inset:0;border-radius:50%;
  background:conic-gradient(from 200deg,transparent 0 14%,rgba(255,255,255,0.26) 20%,transparent 28% 58%,rgba(255,255,255,0.16) 66%,transparent 75%);
  mix-blend-mode:screen;
}
.awu-v-spindle{
  position:absolute;left:50%;top:50%;width:12px;height:12px;border-radius:50%;transform:translate(-50%,-50%);
  background:#09090c;box-shadow:0 0 0 2px rgba(255,255,255,0.55);z-index:3;
}
@keyframes awu-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}

.awu-p-info{width:100%;text-align:left;}
.awu-p-name{font-size:clamp(20px,2.6vw,28px);font-weight:750;line-height:1.22;letter-spacing:-0.01em;}
.awu-p-meta{margin-top:6px;font-size:12.5px;opacity:0.62;letter-spacing:0.03em;}
.awu-p-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;}
.awu-btn{
  appearance:none;cursor:pointer;padding:8px 14px;border-radius:999px;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 20%,transparent);
  background:color-mix(in srgb,var(--text-primary,#fff) 6%,transparent);
  color:inherit;font:600 12px/1 inherit;transition:all .15s;
}
.awu-btn:hover{background:color-mix(in srgb,var(--text-primary,#fff) 14%,transparent);}
.awu-btn.primary{background:var(--text-primary,#fff);color:var(--bg-color,#09090b);border-color:transparent;}
.awu-p-status{min-height:18px;margin-top:8px;font-size:11.5px;opacity:0.65;}

.awu-page-list{
  flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;
  padding-left:24px;border-left:1px solid color-mix(in srgb,var(--text-primary,#fff) 10%,transparent);
}
.awu-list-hdr{font-size:11px;font-weight:650;letter-spacing:0.12em;text-transform:uppercase;opacity:0.46;margin-bottom:8px;}
.awu-tracks{flex:1;min-height:0;overflow-y:auto;padding-right:4px;}
.awu-tracks::-webkit-scrollbar{width:5px;}
.awu-tracks::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);border-radius:4px;}
.awu-track{
  display:flex;align-items:center;gap:12px;padding:12px 10px;border-radius:10px;cursor:pointer;
  font-size:13.5px;transition:background .14s;
}
.awu-track:hover{background:color-mix(in srgb,var(--text-primary,#fff) 7%,transparent);}
.awu-track.cur{color:var(--text-accent,#8ee2be);background:color-mix(in srgb,var(--text-accent,#8ee2be) 10%,transparent);}
.awu-track .n{width:22px;flex:none;text-align:right;font-size:11.5px;opacity:0.46;font-variant-numeric:tabular-nums;}
.awu-track .t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.awu-track .d{flex:none;font-size:11.5px;opacity:0.46;font-variant-numeric:tabular-nums;}

@media (max-width:720px){
  .awu-title{display:none;}
  .awu-sources{max-width:60vw;}
  .awu-seg{padding:6px 9px;font-size:11px;}
  .awu-arrow{display:none;}
  .awu-topbar{padding:calc(10px + var(--awu-top-safe,0px)) 12px 6px;gap:6px;}
  .awu-ico{height:30px;min-width:30px;padding:0 7px;}
  .awu-dock{width:calc(100vw - 24px);}
  .awu-page-inner{flex-direction:column;overflow-y:auto;padding:calc(12px + var(--awu-top-safe,0px)) 16px calc(20px + var(--folia-home-bar-clearance,0px) + var(--safe-area-bottom,0px));gap:12px;}
  .awu-page-stage{width:100%;flex:none;gap:10px;}
  .awu-vinyl-wrap{width:168px;align-self:center;}
  .awu-p-name{font-size:18px;}
  .awu-page-list{padding-left:0;border-left:0;border-top:1px solid color-mix(in srgb,var(--text-primary,#fff) 10%,transparent);padding-top:10px;}
}
@media (max-height:540px){
  .awu-page-inner{overflow-y:auto;}
}
`;

let activeSession = null;

export default function activate(folium) {
  folium.registries.homeTabs.register({
    id: 'wall-ultra',
    label: label('Cover Flow 3D 专辑墙', 'Cover Flow 3D'),
    order: 905,
    mount: (container) => {
      if (activeSession) {
        activeSession.cancelled = true;
        try { (activeSession.dispose || (() => {}))(); } catch {}
        activeSession = null;
      }
      try { container.querySelectorAll('[data-album-wall-ultra="1"]').forEach(n => n.remove()); } catch {}
      const session = { cancelled: false, dispose: null };
      activeSession = session;
      const dispose = mountCoverFlow(folium, container, session);
      session.dispose = dispose;
      return () => {
        session.cancelled = true;
        if (activeSession === session) activeSession = null;
        try { dispose(); } catch {}
      };
    },
  });

  try {
    folium.registries.commands.register({
      id: 'open-album-wall-ultra',
      label: label('打开 Cover Flow 3D 专辑墙', 'Open Cover Flow 3D Album Wall'),
      keywords: ['album', 'wall', 'coverflow', 'cover', 'flow', '专辑', '专辑墙', '3d', '黑胶'],
      run() {
        try { folium.ui.openHomeTab('wall-ultra'); return '正在打开 Cover Flow 3D 专辑墙'; }
        catch (e) { return `打开失败：${String((e && e.message) || e)}`; }
      },
    });
  } catch {}
  folium.log.info('album-wall-ultra (ashishgogula/coverflow MIT port) ready');
}

function mountCoverFlow(folium, container) {
  const prefs = loadPrefs();
  const isCoarsePointer = (() => {
    try { return window.matchMedia('(max-width: 768px), (pointer: coarse)').matches; } catch { return false; }
  })();
  const isSafari = (() => {
    try { return /^((?!chrome|android).)*safari/i.test(window.navigator.userAgent || ''); } catch { return false; }
  })();
  const prefersReducedMotion = (() => {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
  })();
  const useSvgRipple = !isCoarsePointer && !isSafari;
  const rippleId = `awu-rf-${Math.random().toString(36).slice(2, 9)}`;

  const style = document.createElement('style');
  style.textContent = CSS;
  const root = document.createElement('div');
  root.className = 'awu-root';
  root.setAttribute('data-album-wall-ultra', '1');
  root.tabIndex = -1;

  const svgFilterHtml = useSvgRipple ? `
    <svg aria-hidden="true" focusable="false" style="position:absolute;width:0;height:0;overflow:hidden">
      <defs>
        <filter id="${rippleId}" x="-3%" y="-3%" width="106%" height="106%" color-interpolation-filters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency="0.018 0.065" numOctaves="3" seed="8" result="noise"/>
          <feDisplacementMap in="SourceGraphic" in2="noise" scale="5" xChannelSelector="R" yChannelSelector="G" result="displaced"/>
          <feGaussianBlur in="displaced" stdDeviation="0.4 1.8"/>
        </filter>
      </defs>
    </svg>
  ` : '';

  root.innerHTML = `
    ${svgFilterHtml}
    <div class="awu-ambience"></div>
    <div class="awu-vignette"></div>
    <div class="awu-topbar">
      <div class="awu-brand">
        <div class="awu-title">COVER FLOW</div>
      </div>
      <div class="awu-sources" id="awu-sources">
        <button class="awu-seg" data-src="queue">队列</button>
        <button class="awu-seg" data-src="local">本地</button>
        <button class="awu-seg" data-src="navidrome">Navidrome</button>
        <button class="awu-seg" data-src="playlists">歌单</button>
      </div>
      <div class="awu-tools">
        <button class="awu-ico" id="awu-btn-search" title="搜索专辑 / 艺人">⌕</button>
        <button class="awu-ico" id="awu-btn-rand" title="随机跳转">⚄</button>
        <button class="awu-ico" id="awu-btn-autohide-bar" title="自动隐藏底部播放条">⇳</button>
        <button class="awu-ico" id="awu-btn-cfg" title="Cover Flow 设置">⚙</button>
        <button class="awu-ico" id="awu-btn-fs" title="全屏 (F3)">⛶</button>
      </div>
    </div>
    <div class="awu-search-bar" id="awu-search-bar">
      <span style="opacity:.55;font-size:13px">⌕</span>
      <input id="awu-search-input" type="text" placeholder="搜索专辑或艺人…" autocomplete="off" />
      <button class="awu-ico" id="awu-search-clear" style="height:24px;min-width:24px;padding:0 6px;border:0">✕</button>
    </div>
    <div class="awu-popover" id="awu-popover">
      <div class="awu-pop-sec">
        <div class="awu-pop-lbl">排序</div>
        <div class="awu-pop-grid">
          <button class="awu-chip" data-sort="default">默认</button>
          <button class="awu-chip" data-sort="title">名称</button>
          <button class="awu-chip" data-sort="artist">艺人</button>
          <button class="awu-chip" data-sort="year">年份</button>
        </div>
      </div>
      <div class="awu-pop-sec">
        <div class="awu-pop-lbl">侧翼倾角</div>
        <div class="awu-pop-grid">
          <button class="awu-chip" data-rot="35">35°</button>
          <button class="awu-chip" data-rot="50">50° 经典</button>
          <button class="awu-chip" data-rot="65">65°</button>
        </div>
      </div>
      <div class="awu-pop-sec">
        <div class="awu-pop-lbl">视觉与触感</div>
        <div class="awu-trow" data-toggle="enableReflection"><span>镜面倒影</span><div class="awu-switch" id="awu-sw-refl"></div></div>
        <div class="awu-trow" data-toggle="haptics"><span>鸿蒙翻页微震动</span><div class="awu-switch" id="awu-sw-haptic"></div></div>
        <div class="awu-trow" data-toggle="enableAudio"><span>立体声机械刻度音</span><div class="awu-switch" id="awu-sw-audio"></div></div>
        <div class="awu-trow" id="awu-row-autohide-bar"><span>自动隐藏底部播放条</span><div class="awu-switch" id="awu-sw-autohide-bar"></div></div>
      </div>
      <div style="font-size:10.5px;opacity:.42;line-height:1.5;border-top:1px solid color-mix(in srgb,var(--text-primary,#fff) 10%,transparent);padding-top:10px;">
        引擎移植自 ashishgogula/coverflow (MIT) · 零 WebGL 纯 GPU 弹簧合成
      </div>
    </div>
    <div class="awu-stage-cf" id="awu-stage">
      <div class="awu-track-3d" id="awu-track"></div>
    </div>
    <button class="awu-arrow prev" id="awu-prev" aria-label="上一张">‹</button>
    <button class="awu-arrow next" id="awu-next" aria-label="下一张">›</button>
    <div class="awu-dock">
      <div class="awu-cap" id="awu-cap" title="点击打开专辑详情">
        <div class="awu-cap-title" id="awu-cap-title"></div>
        <div class="awu-cap-meta" id="awu-cap-meta"></div>
      </div>
      <div class="awu-scrub-wrap">
        <span class="awu-idx" id="awu-idx-cur">01</span>
        <div class="awu-scrub-tip" id="awu-scrub-tip"></div>
        <input class="awu-scrub" id="awu-scrub" type="range" min="0" max="0" step="1" value="0" />
        <span class="awu-idx right" id="awu-idx-all">00</span>
      </div>
    </div>
    <div class="awu-load" id="awu-load">正在载入专辑…</div>
    <div class="awu-toast" id="awu-toast"></div>
    <div class="awu-page" id="awu-page">
      <div class="awu-page-inner">
        <div class="awu-page-stage">
          <button class="awu-back" id="awu-back">← 返回 Cover Flow</button>
          <div class="awu-vinyl-wrap" id="awu-vinyl-wrap">
            <div class="awu-v-sleeve"><img id="awu-v-img" alt="" /></div>
            <div class="awu-v-disc-carrier"><div class="awu-v-disc"><div class="awu-v-spindle"></div></div></div>
          </div>
          <div class="awu-p-info">
            <div class="awu-p-name" id="awu-p-name"></div>
            <div class="awu-p-meta" id="awu-p-meta"></div>
            <div class="awu-p-actions">
              <button class="awu-btn primary" id="awu-act-play">▶ 播放全部</button>
              <button class="awu-btn" id="awu-act-shuf">随机播放</button>
              <button class="awu-btn" id="awu-act-enq">加入队列</button>
            </div>
            <div class="awu-p-status" id="awu-p-status"></div>
          </div>
        </div>
        <div class="awu-page-list">
          <div class="awu-list-hdr">曲目列表</div>
          <div class="awu-tracks" id="awu-tracks"></div>
        </div>
      </div>
    </div>
  `;

  root.prepend(style);
  container.appendChild(root);

  const $ = (s) => root.querySelector(s);
  const stageEl = $('#awu-stage');
  const trackEl = $('#awu-track');
  const dockEl = $('.awu-dock');
  const loadEl = $('#awu-load');
  const toastEl = $('#awu-toast');
  const capEl = $('#awu-cap');
  const capTitleEl = $('#awu-cap-title');
  const capMetaEl = $('#awu-cap-meta');
  const idxCurEl = $('#awu-idx-cur');
  const idxAllEl = $('#awu-idx-all');
  const scrubEl = $('#awu-scrub');
  const scrubTipEl = $('#awu-scrub-tip');
  const searchBarEl = $('#awu-search-bar');
  const searchInputEl = $('#awu-search-input');
  const popoverEl = $('#awu-popover');
  const pageEl = $('#awu-page');
  const vinylWrapEl = $('#awu-vinyl-wrap');
  const vImgEl = $('#awu-v-img');
  const pNameEl = $('#awu-p-name');
  const pMetaEl = $('#awu-p-meta');
  const pStatusEl = $('#awu-p-status');
  const tracksEl = $('#awu-tracks');

  const sourceLabelMap = { queue: '队列', local: '本地', navidrome: 'Navidrome', playlists: '歌单' };
  const tickAudio = createTickAudio();
  const cleanups = [];
  let disposed = false;
  let toastTimer = 0;

  let rawAlbums = [];
  let albums = [];
  let searchQuery = '';
  let lastQueueSig = '';
  let loadGen = 0;
  let detailIdx = -1;
  let detailTracks = [];

  // Responsive Cover Flow geometry bounded strictly between top bar and dock + live Folia bottom bar clearance
  let cardW = 300, cardH = 300, centerGap = 190, stackSpacing = 75;
  function readCssPx(name) {
    try {
      const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      const n = parseFloat(raw);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch { return 0; }
  }
  function measure() {
    const cw = Math.max(260, root.clientWidth || 360);
    const ch = Math.max(280, root.clientHeight || 520);
    const isFs = root.classList.contains('awu-fs');
    const safeTop = isFs ? readCssPx('--safe-area-top') : 0;
    const safeBottom = readCssPx('--safe-area-bottom');
    const clearancePx = isFs ? 0 : readCssPx('--folia-home-bar-clearance');
    const topReserve = (cw <= 720 ? 48 : 54) + safeTop;
    const dockH = Math.max(58, (dockEl && dockEl.offsetHeight) || 68);
    const bottomReserve = clearancePx + safeBottom + dockH + (isFs ? 22 : 18);

    stageEl.style.top = `${topReserve}px`;
    stageEl.style.bottom = `${bottomReserve}px`;

    const availH = Math.max(150, ch - topReserve - bottomReserve);
    const nextSize = Math.round(Math.max(140, Math.min(340, cw * 0.70, availH * (prefs.enableReflection ? 0.62 : 0.78))));
    cardW = nextSize;
    cardH = nextSize;
    centerGap = Math.round(cardW * 0.63);
    stackSpacing = Math.round(cardW * 0.25);
    trackEl.style.transform = prefs.enableReflection ? `translateY(${-Math.round(cardH * 0.12)}px)` : 'translateY(0px)';
    layoutCards();
  }

  // Exact ashishgogula/coverflow spring state: stiffness=150, damping=30, mass=1
  const STIFFNESS = 150;
  const DAMPING = 30;
  let targetX = 0;
  let currentX = 0;
  let velocityX = 0;
  let activeIndex = 0;
  let rafId = 0;
  let lastTs = 0;
  let dragging = false;

  // Virtualized DOM card pool keyed by album index
  const cardNodes = new Map();

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800);
  }

  function readAutoHideBarEnabled() {
    const api = window.__foliaHomeBarAutoHide;
    if (api && typeof api.get === 'function') {
      return Boolean(api.get());
    }
    try { return localStorage.getItem('auto_hide_home_progress_bar') === 'true'; } catch { return false; }
  }

  function toggleAutoHideBar() {
    const next = !readAutoHideBarEnabled();
    const api = window.__foliaHomeBarAutoHide;
    if (api && typeof api.set === 'function') {
      api.set(next);
    } else {
      try { localStorage.setItem('auto_hide_home_progress_bar', next ? 'true' : 'false'); } catch {}
      window.dispatchEvent(new CustomEvent('folia:toggle-home-bar-autohide', { detail: { enable: next } }));
    }
    syncAutoHideBarUi();
    showToast(next ? '已开启底部进度条自动隐藏' : '已关闭底部进度条自动隐藏');
    measure();
  }

  function syncAutoHideBarUi() {
    const on = readAutoHideBarEnabled();
    const row = $('#awu-row-autohide-bar');
    const sw = $('#awu-sw-autohide-bar');
    const btn = $('#awu-btn-autohide-bar');
    if (row) row.style.display = 'flex';
    if (sw) sw.classList.toggle('on', on);
    if (btn) btn.classList.toggle('on', on);
  }

  function syncUiControls() {
    root.querySelectorAll('[data-src]').forEach(el => el.classList.toggle('active', el.dataset.src === prefs.source));
    root.querySelectorAll('[data-sort]').forEach(el => el.classList.toggle('active', el.dataset.sort === prefs.sort));
    root.querySelectorAll('[data-rot]').forEach(el => el.classList.toggle('active', Number(el.dataset.rot) === prefs.rotation));
    $('#awu-sw-refl').classList.toggle('on', prefs.enableReflection);
    $('#awu-sw-haptic').classList.toggle('on', prefs.haptics);
    $('#awu-sw-audio').classList.toggle('on', prefs.enableAudio);
    syncAutoHideBarUi();
  }
  syncUiControls();

  function applyAmbientFromAlbum(album, imgEl) {
    if (!album) return;
    let dom = domCache.get(album.key);
    if (!dom && imgEl && imgEl.complete && imgEl.naturalWidth > 2) {
      dom = extractDominantFromImg(imgEl, album.key);
    }
    if (!dom) dom = domFromHue(seedOf(album.title) % 360, 0.42, 0.36);
    root.style.setProperty('--ar', String(dom.r));
    root.style.setProperty('--ag', String(dom.g));
    root.style.setProperty('--ab', String(dom.b));
  }

  function updateCaption(animate = false) {
    const n = albums.length;
    if (!n) {
      capTitleEl.textContent = '';
      capMetaEl.textContent = '';
      idxCurEl.textContent = '00';
      idxAllEl.textContent = '00';
      scrubEl.max = '0';
      scrubEl.value = '0';
      return;
    }
    const idx = Math.max(0, Math.min(n - 1, activeIndex));
    const a = albums[idx];
    const applyText = () => {
      capTitleEl.textContent = a.title || '未知专辑';
      const meta = [a.artist];
      if (a.year > 0) meta.push(String(a.year));
      if (a.songCount > 0) meta.push(`${a.songCount} 首`);
      capMetaEl.textContent = meta.filter(Boolean).join('  ·  ');
    };
    if (animate && !prefersReducedMotion) {
      capEl.classList.add('swap');
      setTimeout(() => { if (!disposed) { applyText(); capEl.classList.remove('swap'); } }, 90);
    } else {
      applyText();
    }
    idxCurEl.textContent = String(idx + 1).padStart(2, '0');
    idxAllEl.textContent = String(n).padStart(2, '0');
    scrubEl.max = String(Math.max(0, n - 1));
    if (document.activeElement !== scrubEl) scrubEl.value = String(idx);
    const entry = cardNodes.get(idx);
    applyAmbientFromAlbum(a, entry ? entry.img : null);
  }

  function setActiveIndex(nextIdx, velocity = 0, explicitDir) {
    const n = albums.length;
    if (!n) return;
    const clamped = Math.max(0, Math.min(n - 1, nextIdx));
    if (clamped === activeIndex) return;
    const dir = explicitDir || (clamped > activeIndex ? 'right' : 'left');
    activeIndex = clamped;
    updateCaption(true);
    triggerHaptic(prefs.haptics, 5);
    tickAudio.play(dir, velocity, prefs.enableAudio);
  }

  function jumpToIndex(nextIdx, velocity = 120, explicitDir) {
    const n = albums.length;
    if (!n) return;
    const clamped = Math.max(0, Math.min(n - 1, nextIdx));
    const dir = explicitDir || (clamped >= activeIndex ? 'right' : 'left');
    targetX = clamped;
    if (clamped !== activeIndex) setActiveIndex(clamped, velocity, dir);
    ensureLoop();
  }

  function createCardEntry(idx) {
    const album = albums[idx];
    const el = document.createElement('div');
    el.className = 'awu-card';
    el.dataset.idx = String(idx);

    const ph = makePlaceholderCover(album.title, album.artist);
    const reflFilterStyle = useSvgRipple ? `filter:url(#${rippleId});` : '';

    el.innerHTML = `
      <div class="awu-card-face">
        <div class="awu-card-border"></div>
        <div class="awu-card-inner">
          <img alt="" draggable="false" />
          <div class="awu-card-sheen"></div>
        </div>
      </div>
      <div class="awu-card-refl" aria-hidden="true">
        <div class="awu-card-refl-inner" style="${reflFilterStyle}">
          <img alt="" draggable="false" />
        </div>
      </div>
    `;
    const img = el.querySelector('.awu-card-inner img');
    const reflImg = el.querySelector('.awu-card-refl-inner img');
    const reflEl = el.querySelector('.awu-card-refl');
    img.src = (album.cover && COVER_URL_RE.test(album.cover)) ? album.cover : ph;
    reflImg.src = img.src;
    img.alt = album.title || '';

    img.addEventListener('load', () => {
      if (disposed) return;
      if (img.src !== ph && idx === activeIndex) applyAmbientFromAlbum(album, img);
    });
    img.addEventListener('error', () => {
      if (img.src !== ph) { img.src = ph; reflImg.src = ph; }
    });

    if (!album.cover || !COVER_URL_RE.test(album.cover)) {
      resolveAlbumCoverUrl(folium, album).then((u) => {
        if (disposed || !u || cardNodes.get(idx)?.el !== el) return;
        album.cover = u;
        img.src = u;
        reflImg.src = u;
      }).catch(() => {});
    }

    trackEl.appendChild(el);
    return { el, img, reflImg, reflEl, album };
  }

  function clearCards() {
    for (const entry of cardNodes.values()) entry.el.remove();
    cardNodes.clear();
  }

  function layoutCards() {
    const n = albums.length;
    if (!n) { clearCards(); return; }
    const center = Math.round(currentX);
    const minIdx = Math.max(0, center - VIRTUAL_RADIUS);
    const maxIdx = Math.min(n - 1, center + VIRTUAL_RADIUS);

    for (const [k, entry] of cardNodes.entries()) {
      if (k < minIdx || k > maxIdx) {
        entry.el.remove();
        cardNodes.delete(k);
      }
    }

    const rotDeg = Number(prefs.rotation) || 50;
    for (let i = minIdx; i <= maxIdx; i++) {
      let entry = cardNodes.get(i);
      if (!entry) {
        entry = createCardEntry(i);
        cardNodes.set(i, entry);
      }
      const pos = i - currentX;
      const absPos = Math.abs(pos);

      // Exact ashishgogula/coverflow transform formulas
      const x = absPos < 1
        ? pos * centerGap
        : (pos < 0 ? -centerGap - (absPos - 1) * stackSpacing : centerGap + (absPos - 1) * stackSpacing);
      const z = prefersReducedMotion ? 0 : (absPos > 0.5 ? -200 : absPos * -400);
      const ry = prefersReducedMotion ? 0 : (absPos < 0.5 ? -pos * (rotDeg * 2) : (pos < 0 ? rotDeg : -rotDeg));
      const zIndex = Math.round(1000 - absPos * 10);
      const bright = absPos < 0.5 ? 1 - absPos * 0.14 : Math.max(0.46, 0.56 - Math.min(0.1, (absPos - 0.5) * 0.02));

      const s = entry.el.style;
      s.width = `${cardW}px`;
      s.height = `${cardH}px`;
      s.marginLeft = `${-cardW / 2}px`;
      s.marginTop = `${-cardH / 2}px`;
      s.transform = `translate3d(${x.toFixed(1)}px, 0px, ${z.toFixed(1)}px) rotateY(${ry.toFixed(2)}deg)`;
      s.zIndex = String(zIndex);
      s.filter = `brightness(${bright.toFixed(3)})`;
      entry.reflEl.style.display = prefs.enableReflection ? 'block' : 'none';
    }
  }

  function stepSpring(ts) {
    rafId = 0;
    if (disposed) return;
    const dt = lastTs ? Math.min(0.033, Math.max(0.001, (ts - lastTs) / 1000)) : 0.016;
    lastTs = ts;

    if (prefersReducedMotion || dragging) {
      currentX += (targetX - currentX) * (prefersReducedMotion ? 1 : 0.55);
      velocityX = 0;
    } else {
      // Critically damped spring solver matching motion/react stiffness=150, damping=30, mass=1
      const force = -STIFFNESS * (currentX - targetX) - DAMPING * velocityX;
      velocityX += force * dt;
      currentX += velocityX * dt;
    }

    layoutCards();

    const settled = !dragging && Math.abs(currentX - targetX) < 0.0015 && Math.abs(velocityX) < 0.005;
    if (settled) {
      currentX = targetX;
      velocityX = 0;
      lastTs = 0;
      layoutCards();
    } else {
      rafId = requestAnimationFrame(stepSpring);
    }
  }

  function ensureLoop() {
    if (rafId || disposed) return;
    lastTs = 0;
    rafId = requestAnimationFrame(stepSpring);
  }

  function applyFilterAndSort(preserveKey = '') {
    clearCards();
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? rawAlbums.filter(a => (a.title || '').toLowerCase().includes(q) || (a.artist || '').toLowerCase().includes(q))
      : rawAlbums.slice();
    albums = sortAlbums(filtered, prefs.sort);

    let nextIdx = 0;
    if (preserveKey) {
      const found = albums.findIndex(a => a.key === preserveKey);
      if (found >= 0) nextIdx = found;
    } else {
      nextIdx = Math.max(0, Math.min(Math.max(0, albums.length - 1), activeIndex));
    }
    activeIndex = nextIdx;
    targetX = currentX = nextIdx;
    velocityX = 0;

    if (albums.length === 0) {
      loadEl.classList.add('interactive');
      if (q) {
        loadEl.textContent = `未找到匹配 “${q}” 的专辑`;
      } else if (prefs.source === 'queue') {
        loadEl.innerHTML = `<div>当前播放队列为空<div class="awu-empty-actions"><button class="awu-chip" data-empty-src="local">切换本地曲库</button><button class="awu-chip" data-empty-src="navidrome">切换 Navidrome</button><button class="awu-chip" data-empty-src="playlists">切换歌单</button></div></div>`;
        loadEl.querySelectorAll('[data-empty-src]').forEach(btn => {
          btn.addEventListener('click', () => { prefs.source = btn.dataset.emptySrc; savePrefs(prefs); syncUiControls(); loadSource(); });
        });
      } else {
        loadEl.innerHTML = `<div>当前数据源暂无可显示的专辑<div class="awu-empty-actions"><button class="awu-chip" id="awu-empty-reload">重试载入</button></div></div>`;
        const rl = loadEl.querySelector('#awu-empty-reload');
        if (rl) rl.addEventListener('click', () => loadSource());
      }
    } else {
      loadEl.classList.remove('interactive');
      loadEl.textContent = '';
    }
    layoutCards();
    updateCaption(false);
  }

  async function loadSource(keepSelection = false) {
    const myGen = ++loadGen;
    const prevKey = keepSelection && albums[activeIndex] ? albums[activeIndex].key : '';
    if (!keepSelection) {
      loadEl.classList.remove('interactive');
      loadEl.textContent = `正在载入${sourceLabelMap[prefs.source] || ''}专辑…`;
    }
    const bridge = window.__foliaAlbumWallData;
    let next = [];
    try {
      if (prefs.source === 'queue') {
        next = buildQueueAlbums(folium);
        lastQueueSig = queueSignature(folium);
      } else if (prefs.source === 'local') {
        next = bridge ? await bridge.getLocalAlbums() : buildQueueAlbums(folium);
      } else if (prefs.source === 'navidrome') {
        if (!bridge) showToast('当前宿主未开启 Navidrome 数据桥');
        else if (!bridge.getAvailableSources().navidrome) showToast('请先在设置中启用并连接 Navidrome');
        else next = await bridge.getNavidromeAlbums();
      } else if (prefs.source === 'playlists') {
        next = bridge ? await bridge.getPlaylistAlbums() : buildQueueAlbums(folium);
      }
    } catch (e) {
      folium.log.warn('coverflow loadSource err', String(e));
      next = [];
    }
    if (disposed || myGen !== loadGen) return;
    rawAlbums = Array.isArray(next) ? next : [];
    applyFilterAndSort(prevKey);
  }

  // Pointer drag + velocity projection + click-to-snap / click-center-to-open
  // Defer setPointerCapture until horizontal drag slop is crossed so pointerup retains clicked card target.
  let ptrId = null;
  let ptrActive = false;
  let downCardIdx = -1;
  let startX = 0, startY = 0, lastX = 0, lastMoveTs = 0, vxPx = 0;

  stageEl.addEventListener('pointerdown', (e) => {
    popoverEl.classList.remove('awu-open');
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (ptrId !== null) return;
    ptrId = e.pointerId;
    ptrActive = true;
    dragging = false;
    const hitCard = e.target && e.target.closest ? e.target.closest('.awu-card') : null;
    downCardIdx = hitCard ? Number(hitCard.dataset.idx) : -1;
    if (!Number.isInteger(downCardIdx)) downCardIdx = -1;
    startX = lastX = e.clientX;
    startY = e.clientY;
    lastMoveTs = performance.now();
    vxPx = 0;
  });

  stageEl.addEventListener('pointermove', (e) => {
    if (!ptrActive || e.pointerId !== ptrId || !albums.length) return;
    const dxTotal = e.clientX - startX;
    const dyTotal = e.clientY - startY;
    if (!dragging) {
      if (Math.abs(dxTotal) > 6 && Math.abs(dxTotal) >= Math.abs(dyTotal) * 0.75) {
        dragging = true;
        stageEl.classList.add('is-dragging');
        try { stageEl.setPointerCapture(e.pointerId); } catch {}
      } else {
        return;
      }
    }
    const dx = e.clientX - lastX;
    const now = performance.now();
    const dtMs = Math.max(4, now - lastMoveTs);
    lastX = e.clientX;
    lastMoveTs = now;
    vxPx = (dx / dtMs) * 1000;
    const step = dx / Math.max(110, centerGap * 0.8);
    targetX = Math.max(-0.35, Math.min(albums.length - 0.65, targetX - step));
    const approx = Math.max(0, Math.min(albums.length - 1, Math.round(targetX)));
    if (approx !== activeIndex) setActiveIndex(approx, Math.abs(vxPx));
    ensureLoop();
  });

  const endDrag = (e) => {
    if (!ptrActive || e.pointerId !== ptrId) return;
    const wasDragging = dragging;
    const savedCardIdx = downCardIdx;
    ptrActive = false;
    dragging = false;
    ptrId = null;
    downCardIdx = -1;
    stageEl.classList.remove('is-dragging');
    try { stageEl.releasePointerCapture(e.pointerId); } catch {}
    if (!albums.length) return;

    if (e.type === 'pointercancel') {
      jumpToIndex(activeIndex, 0);
      return;
    }

    const moved = Math.hypot(e.clientX - startX, e.clientY - startY);
    if (!wasDragging || moved < 9) {
      let hitIdx = savedCardIdx;
      if (hitIdx < 0 && e.target && e.target.closest) {
        const cardEl = e.target.closest('.awu-card');
        if (cardEl) {
          const parsed = Number(cardEl.dataset.idx);
          if (Number.isInteger(parsed)) hitIdx = parsed;
        }
      }
      if (hitIdx >= 0 && hitIdx < albums.length) {
        if (hitIdx === activeIndex) openDetail(hitIdx);
        else jumpToIndex(hitIdx, 120);
      }
      return;
    }
    // Upstream velocity projection formula
    const projected = targetX - vxPx * 0.002;
    const clamped = Math.max(0, Math.min(albums.length - 1, Math.round(projected)));
    jumpToIndex(clamped, Math.abs(vxPx));
  };
  stageEl.addEventListener('pointerup', endDrag);
  stageEl.addEventListener('pointercancel', endDrag);

  // Wheel support for BOTH vertical and horizontal mouse wheels
  let wheelAcc = 0, wheelLastTs = 0, wheelLastJump = 0;
  stageEl.addEventListener('wheel', (e) => {
    if (!albums.length) return;
    e.preventDefault();
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const now = Date.now();
    if (now - wheelLastTs > 200) wheelAcc = 0;
    wheelLastTs = now;
    wheelAcc += delta;
    if ((wheelAcc > 42 || wheelAcc < -42) && now - wheelLastJump > 120) {
      const dir = wheelAcc > 0 ? 'right' : 'left';
      jumpToIndex(activeIndex + (dir === 'right' ? 1 : -1), Math.abs(delta) * 2, dir);
      wheelAcc = 0;
      wheelLastJump = now;
    }
  }, { passive: false });

  // Scrubber
  scrubEl.addEventListener('input', () => {
    const idx = Number(scrubEl.value) || 0;
    jumpToIndex(idx, 60);
    const a = albums[idx];
    if (a) {
      scrubTipEl.textContent = `${String(idx + 1).padStart(2, '0')} · ${a.title}${a.artist ? ` — ${a.artist}` : ''}`;
      scrubTipEl.classList.add('show');
    }
  });
  const hideTip = () => scrubTipEl.classList.remove('show');
  scrubEl.addEventListener('pointerup', hideTip);
  scrubEl.addEventListener('change', hideTip);

  // Pure-CSS Album Detail Overlay
  function readIsPlaying() {
    try {
      const st = folium.playback && folium.playback.getState && folium.playback.getState();
      return Boolean(st && (st.state === 'playing' || st.state === 'buffering'));
    } catch { return false; }
  }

  function syncVinylState() {
    const playing = readIsPlaying();
    vinylWrapEl.classList.toggle('paused', !playing);
  }

  function renderTracks() {
    tracksEl.innerHTML = '';
    if (!detailTracks.length) {
      tracksEl.innerHTML = '<div style="padding:18px 8px;font-size:12.5px;opacity:.5">暂无曲目信息</div>';
      return;
    }
    const curTitle = (() => {
      try {
        const st = folium.playback.getState();
        return st && st.song ? textOf(st.song.title || st.song.name) : '';
      } catch { return ''; }
    })();
    detailTracks.forEach((tr, i) => {
      const row = document.createElement('div');
      row.className = 'awu-track' + (curTitle && tr.title === curTitle ? ' cur' : '');
      row.innerHTML = `<span class="n">${String(i + 1).padStart(2, '0')}</span><span class="t"></span><span class="d">${fmtDur(tr.duration)}</span>`;
      row.querySelector('.t').textContent = tr.title || '未知曲目';
      row.addEventListener('click', () => playTrackAt(i, false));
      tracksEl.appendChild(row);
    });
  }

  async function playTrackAt(i, shuffle) {
    const a = albums[detailIdx];
    if (!a) return;
    try {
      if (a.source === 'queue') {
        const list = shuffle ? detailTracks.slice().sort(() => Math.random() - 0.5) : detailTracks;
        const chosen = list[shuffle ? 0 : i];
        if (!chosen) return;
        const ok = await folium.playback.playQueueItem(chosen.queueIndex, chosen.songDto && chosen.songDto.ref);
        if (!ok && chosen.songDto && chosen.songDto.ref) await folium.playback.playSongRef(chosen.songDto.ref);
      } else {
        const bridge = window.__foliaAlbumWallData;
        if (!bridge) return;
        const ok = await bridge.playAlbum(a.key, i, shuffle);
        if (!ok) { pStatusEl.textContent = '播放失败：音源暂不可用'; return; }
      }
      pStatusEl.textContent = shuffle ? '已随机播放本专辑' : `正在播放：${detailTracks[i]?.title || a.title}`;
      vinylWrapEl.classList.add('out');
      vinylWrapEl.classList.remove('paused');
      setTimeout(renderTracks, 260);
    } catch (err) {
      pStatusEl.textContent = `播放失败：${String((err && err.message) || err)}`;
    }
  }

  async function openDetail(idx) {
    const a = albums[idx];
    if (!a) return;
    detailIdx = idx;
    const dom = domCache.get(a.key) || domFromHue(seedOf(a.title) % 360, 0.42, 0.36);
    vinylWrapEl.style.setProperty('--vr', String(dom.r));
    vinylWrapEl.style.setProperty('--vg', String(dom.g));
    vinylWrapEl.style.setProperty('--vb', String(dom.b));
    const ph = makePlaceholderCover(a.title, a.artist);
    vImgEl.onerror = () => {
      if (vImgEl.src !== ph) vImgEl.src = ph;
    };
    vImgEl.src = (a.cover && COVER_URL_RE.test(a.cover)) ? a.cover : ph;
    if (!a.cover || !COVER_URL_RE.test(a.cover)) {
      resolveAlbumCoverUrl(folium, a).then((u) => {
        if (!disposed && detailIdx === idx && u) {
          a.cover = u;
          vImgEl.src = u;
        }
      }).catch(() => {});
    }
    pNameEl.textContent = a.title || '未知专辑';
    pMetaEl.textContent = [a.artist, a.year > 0 ? String(a.year) : '', sourceLabelMap[a.source] || a.source].filter(Boolean).join('  ·  ');
    pStatusEl.textContent = '';
    detailTracks = Array.isArray(a.tracks) ? a.tracks.slice() : [];
    renderTracks();
    vinylWrapEl.classList.remove('out');
    syncVinylState();
    pageEl.classList.add('awu-open');
    setTimeout(() => { if (!disposed && detailIdx === idx) vinylWrapEl.classList.add('out'); }, 120);

    if (!detailTracks.length && a.source === 'navidrome' && window.__foliaAlbumWallData) {
      pStatusEl.textContent = '正在读取专辑曲目…';
      try {
        const fetched = await window.__foliaAlbumWallData.getNavidromeAlbumTracks(a.albumId || a.key.replace(/^nd:/, ''));
        if (!disposed && detailIdx === idx) {
          detailTracks = fetched || [];
          a.tracks = detailTracks;
          pStatusEl.textContent = '';
          renderTracks();
        }
      } catch {
        if (!disposed && detailIdx === idx) pStatusEl.textContent = '读取曲目失败';
      }
    }
  }

  function closeDetail() {
    if (detailIdx < 0) return;
    detailIdx = -1;
    pageEl.classList.remove('awu-open');
    vinylWrapEl.classList.remove('out');
  }

  $('#awu-back').addEventListener('click', closeDetail);
  $('#awu-act-play').addEventListener('click', () => playTrackAt(0, false));
  $('#awu-act-shuf').addEventListener('click', () => playTrackAt(0, true));
  $('#awu-act-enq').addEventListener('click', async () => {
    const a = albums[detailIdx];
    if (!a) return;
    if (a.source === 'queue') { showToast('本专辑已在当前播放队列中'); return; }
    const ok = window.__foliaAlbumWallData ? await window.__foliaAlbumWallData.enqueueAlbum(a.key) : false;
    showToast(ok ? `已将《${a.title}》加入播放队列` : '加入队列失败');
  });

  // UI Control bindings
  root.querySelectorAll('[data-src]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (prefs.source === btn.dataset.src) return;
      prefs.source = btn.dataset.src;
      savePrefs(prefs);
      syncUiControls();
      popoverEl.classList.remove('awu-open');
      loadSource(false);
    });
  });
  root.querySelectorAll('[data-sort]').forEach(btn => {
    btn.addEventListener('click', () => {
      prefs.sort = btn.dataset.sort;
      savePrefs(prefs);
      syncUiControls();
      applyFilterAndSort(albums[activeIndex]?.key || '');
    });
  });
  root.querySelectorAll('[data-rot]').forEach(btn => {
    btn.addEventListener('click', () => {
      prefs.rotation = Number(btn.dataset.rot) || 50;
      savePrefs(prefs);
      syncUiControls();
      layoutCards();
    });
  });
  root.querySelectorAll('[data-toggle]').forEach(row => {
    row.addEventListener('click', () => {
      const k = row.dataset.toggle;
      prefs[k] = !prefs[k];
      if (k === 'enableAudio' && !prefs.enableAudio) {
        tickAudio.dispose();
      }
      savePrefs(prefs);
      syncUiControls();
      measure();
    });
  });
  const autoHideRow = $('#awu-row-autohide-bar');
  if (autoHideRow) {
    autoHideRow.addEventListener('click', toggleAutoHideBar);
  }
  const autoHideBtn = $('#awu-btn-autohide-bar');
  if (autoHideBtn) {
    autoHideBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleAutoHideBar();
    });
  }
  const onHomeBarState = () => {
    if (disposed) return;
    syncAutoHideBarUi();
    measure();
  };
  window.addEventListener('folia:home-bar-state', onHomeBarState);
  cleanups.push(() => window.removeEventListener('folia:home-bar-state', onHomeBarState));
  $('#awu-prev').addEventListener('click', () => jumpToIndex(activeIndex - 1, 120, 'left'));
  $('#awu-next').addEventListener('click', () => jumpToIndex(activeIndex + 1, 120, 'right'));
  capEl.addEventListener('click', () => { if (albums.length) openDetail(activeIndex); });
  $('#awu-btn-rand').addEventListener('click', () => {
    if (albums.length < 2) return;
    let next = Math.floor(Math.random() * albums.length);
    if (next === activeIndex) next = (next + 1) % albums.length;
    jumpToIndex(next, 240);
    showToast(`漫游至《${albums[next].title}》`);
  });
  const searchBtnEl = $('#awu-btn-search');
  $('#awu-btn-cfg').addEventListener('click', (e) => {
    e.stopPropagation();
    searchBarEl.classList.remove('awu-open');
    if (searchBtnEl) searchBtnEl.classList.remove('on');
    popoverEl.classList.toggle('awu-open');
  });
  searchBtnEl.addEventListener('click', (e) => {
    e.stopPropagation();
    popoverEl.classList.remove('awu-open');
    const isOpen = searchBarEl.classList.toggle('awu-open');
    searchBtnEl.classList.toggle('on', isOpen);
    if (isOpen) setTimeout(() => searchInputEl.focus(), 40);
  });
  searchInputEl.addEventListener('input', () => {
    searchQuery = searchInputEl.value || '';
    applyFilterAndSort('');
  });
  $('#awu-search-clear').addEventListener('click', () => {
    searchInputEl.value = '';
    searchQuery = '';
    searchBarEl.classList.remove('awu-open');
    if (searchBtnEl) searchBtnEl.classList.remove('on');
    applyFilterAndSort('');
  });

  function toggleFullscreen() {
    const fs = !root.classList.contains('awu-fs');
    root.classList.toggle('awu-fs', fs);
    $('#awu-btn-fs').classList.toggle('on', fs);
    document.documentElement.dataset.foliaModFullscreen = fs ? '1' : '0';
    window.dispatchEvent(new CustomEvent('folia:home-bar-state'));
    measure();
  }
  $('#awu-btn-fs').addEventListener('click', toggleFullscreen);

  // Window-scoped keyboard navigation guarded cleanly against ShadowDOM inputs, dialogs, and hidden tabs
  const onKeyDown = (e) => {
    if (disposed || !root.isConnected || root.getClientRects().length === 0) return;
    const tgt = (typeof e.composedPath === 'function' ? e.composedPath()[0] : null) || e.target;
    const isTyping = tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'SELECT' || tgt.isContentEditable);
    if (e.key === 'Escape') {
      if (e.defaultPrevented || document.querySelector('[role="dialog"], [data-folia-keyboard-window="true"]:not([data-folium-home-page])')) {
        return;
      }
      if (popoverEl.classList.contains('awu-open')) { popoverEl.classList.remove('awu-open'); e.preventDefault(); e.stopPropagation(); return; }
      if (searchBarEl.classList.contains('awu-open')) {
        searchBarEl.classList.remove('awu-open');
        if (searchBtnEl) searchBtnEl.classList.remove('on');
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (detailIdx >= 0) { closeDetail(); e.preventDefault(); e.stopPropagation(); return; }
      if (root.classList.contains('awu-fs')) { toggleFullscreen(); e.preventDefault(); e.stopPropagation(); return; }
      return;
    }
    if (isTyping) return;
    if (document.querySelector('[role="dialog"], [data-folia-keyboard-window="true"]:not([data-folium-home-page])')) return;
    if (e.key === 'F3') { e.preventDefault(); toggleFullscreen(); return; }
    if (detailIdx >= 0 || !albums.length) return;
    if (e.key === 'ArrowLeft') { jumpToIndex(activeIndex - 1, 120, 'left'); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { jumpToIndex(activeIndex + 1, 120, 'right'); e.preventDefault(); }
    else if (e.key === 'Enter') { openDetail(activeIndex); e.preventDefault(); }
  };
  window.addEventListener('keydown', onKeyDown);
  cleanups.push(() => window.removeEventListener('keydown', onKeyDown));

  // Subscribe to queue & playback state events + lightweight fallback queue poll
  let queueDebounceTimer = 0;
  cleanups.push(() => clearTimeout(queueDebounceTimer));
  try {
    const u1 = folium.events && folium.events.on && folium.events.on('playback.stateChanged', () => {
      if (detailIdx >= 0) { syncVinylState(); renderTracks(); }
    });
    if (typeof u1 === 'function') cleanups.push(u1);
    const u2 = folium.events && folium.events.on && folium.events.on('playback.queueChanged', () => {
      if (prefs.source === 'queue') {
        clearTimeout(queueDebounceTimer);
        queueDebounceTimer = setTimeout(() => {
          if (!disposed && prefs.source === 'queue') loadSource(true);
        }, 150);
      }
    });
    if (typeof u2 === 'function') cleanups.push(u2);
  } catch {}

  const syncTimer = setInterval(() => {
    if (disposed || !root.isConnected) return;
    if (prefs.source === 'queue') {
      const sig = queueSignature(folium);
      if (sig && sig !== lastQueueSig) {
        lastQueueSig = sig;
        loadSource(true);
      }
    }
    if (detailIdx >= 0) syncVinylState();
  }, 3000);
  cleanups.push(() => clearInterval(syncTimer));

  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
  if (ro) { ro.observe(root); cleanups.push(() => ro.disconnect()); }

  measure();
  loadSource(false);

  return () => {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(rafId);
    clearTimeout(toastTimer);
    for (const fn of cleanups) { try { fn(); } catch {} }
    delete document.documentElement.dataset.foliaModFullscreen;
    window.dispatchEvent(new CustomEvent('folia:home-bar-state'));
    tickAudio.dispose();
    clearCards();
    root.remove();
    style.remove();
  };
}
