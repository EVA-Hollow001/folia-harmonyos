// client.mjs — 3D 专辑墙 Ultra（Folium 2 homeTab 整页）
//
// 独立的旗舰级 3D 听音画廊模组，与原版 album-wall-folia 完全共存、互不修改。
// - 五形态平滑变形：圆弧 / CoverFlow 镜像流 / 唱片店翻箱 / 3D 螺旋星环 / 巨幕展墙
// - 多数据源突破队列限制：播放队列 / 本地曲库 / Navidrome / 歌单（经宿主只读桥 window.__foliaAlbumWallData）
// - 物理材质切换：黑胶纸套（哑光缎面+背面曲目） / CD 宝石盒（高光聚碳酸酯+银边脊）
// - 视觉氛围：镜面反射地板（零额外 RenderPass）、封面主色柔光环境晕、音频实时呼吸律动
// - 双模详情舞台：黑胶+可拖拽3D唱臂 / 360°可拖拽宝石盒开盖（含全息旋转CD）与背面曲目翻转
// - 马良 GPU 友好：LRU 纹理池上限 48 + 视锥距离剔除 + 双指捏合景深 + 鸿蒙微震动棘轮手感

const PREFS_KEY = 'folia_awu_prefs_v1';
const MAX_GPU_TEXTURES = 48;
const COVER_URL_RE = /^(https?|data|blob|file|[a-z][a-z0-9+.-]*-cover):/i;
const label = (zh, en) => ({ 'zh-CN': zh, en });

const DEFAULT_PREFS = {
  layout: 'arc',        // arc | coverflow | crate | helix | wall
  material: 'sleeve',   // sleeve | jewel
  source: 'queue',      // queue | local | navidrome | playlists
  sort: 'default',      // default | title | artist | year
  reflectiveFloor: true,
  audioReactive: true,
  haptics: true,
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    return {
      layout: ['arc', 'coverflow', 'crate', 'helix', 'wall'].includes(parsed.layout) ? parsed.layout : 'arc',
      material: ['sleeve', 'jewel'].includes(parsed.material) ? parsed.material : 'sleeve',
      source: ['queue', 'local', 'navidrome', 'playlists'].includes(parsed.source) ? parsed.source : 'queue',
      sort: ['default', 'title', 'artist', 'year'].includes(parsed.sort) ? parsed.sort : 'default',
      reflectiveFloor: parsed.reflectiveFloor !== false,
      audioReactive: parsed.audioReactive !== false,
      haptics: parsed.haptics !== false,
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

function domFromHue(hue, sat, lig) {
  const a = sat * Math.min(lig, 1 - lig);
  const ch = (n) => {
    const k = (n + hue / 30) % 12;
    return Math.round((lig - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255);
  };
  const r = ch(0), g = ch(8), b = ch(4);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  return {
    r, g, b,
    hex: '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join(''),
    lum: (r * 0.299 + g * 0.587 + b * 0.114) / 255,
    sat: mx ? (mx - mn) / mx : 0,
  };
}

function extractDominant(img, fallbackSeed) {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 36;
    const x = c.getContext('2d');
    x.drawImage(img, 0, 0, 36, 36);
    const d = x.getImageData(0, 0, 36, 36).data;
    const bins = new Map();
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 128) continue;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
      const sat = Math.max(r, g, b) > 0 ? (Math.max(r, g, b) - Math.min(r, g, b)) / Math.max(r, g, b) : 0;
      const weight = 0.4 + sat * 1.4 + (lum > 0.12 && lum < 0.88 ? 0.8 : 0);
      const k = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
      const cur = bins.get(k) || { w: 0, r: 0, g: 0, b: 0 };
      cur.w += weight; cur.r += r * weight; cur.g += g * weight; cur.b += b * weight;
      bins.set(k, cur);
    }
    let best = null;
    for (const v of bins.values()) {
      if (!best || v.w > best.w) best = v;
    }
    if (!best || best.w <= 0) throw new Error('empty');
    const r = Math.round(best.r / best.w), g = Math.round(best.g / best.w), b = Math.round(best.b / best.w);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    return {
      r, g, b,
      hex: '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join(''),
      lum: (r * 0.299 + g * 0.587 + b * 0.114) / 255,
      sat: mx ? (mx - mn) / mx : 0,
    };
  } catch {
    return domFromHue(seedOf(fallbackSeed) % 360, 0.42, 0.36);
  }
}

function makeEditorialPlaceholder(title, artist) {
  try {
    const h = seedOf(`${title}|${artist}`) % 360;
    const h2 = (h + 44) % 360;
    const c = document.createElement('canvas');
    c.width = c.height = 512;
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 512, 512);
    g.addColorStop(0, `hsl(${h}, 34%, 24%)`);
    g.addColorStop(0.6, `hsl(${h2}, 28%, 14%)`);
    g.addColorStop(1, '#0d0e11');
    x.fillStyle = g;
    x.fillRect(0, 0, 512, 512);
    x.strokeStyle = 'rgba(255,255,255,0.08)';
    x.lineWidth = 1;
    x.strokeRect(24, 24, 464, 464);
    const rg = x.createRadialGradient(380, 120, 10, 380, 120, 220);
    rg.addColorStop(0, `hsla(${h}, 55%, 64%, 0.22)`);
    rg.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = rg;
    x.fillRect(0, 0, 512, 512);
    x.fillStyle = 'rgba(255,255,255,0.88)';
    x.textAlign = 'left';
    x.font = '600 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    x.fillText('ARCHIVE EDITION', 46, 70);
    x.font = '700 40px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    const chars = Array.from(String(title || '未知专辑'));
    const lines = chars.length > 10 ? [chars.slice(0, 10).join(''), chars.slice(10, 20).join('')] : [chars.join('')];
    lines.forEach((ln, i) => x.fillText(ln, 46, 368 + i * 50, 420));
    x.fillStyle = 'rgba(255,255,255,0.58)';
    x.font = '500 18px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    x.fillText(String(artist || '').slice(0, 30), 46, lines.length > 1 ? 456 : 412, 420);
    return c.toDataURL('image/png');
  } catch {
    return '';
  }
}

let lastHapticAt = 0;
function triggerHaptic(enabled, ms = 5) {
  if (!enabled) return;
  const now = performance.now();
  if (now - lastHapticAt < 45) return;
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

let threePromise = null;
function loadThree() {
  if (!threePromise) threePromise = import('./vendor/three.module.js');
  return threePromise;
}

const MOUNT_HOST_RE = /(FoliumMountHost-[A-Za-z0-9_-]+\.js)/;
const EARLY_MOUNT_HOST_URL = (() => {
  try {
    if (typeof performance === 'undefined') return '';
    if (typeof performance.setResourceTimingBufferSize === 'function') {
      performance.setResourceTimingBufferSize(8000);
    }
    const hit = (performance.getEntriesByType?.('resource') || []).find(e => typeof e.name === 'string' && MOUNT_HOST_RE.test(e.name));
    return hit ? hit.name : '';
  } catch {
    return '';
  }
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
      if (!url) {
        localCoverBridgePromise = null;
        return null;
      }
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
  } catch {
    return [];
  }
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

function sortAlbums(list, mode) {
  if (mode === 'default') return list;
  const copy = list.slice();
  if (mode === 'title') {
    copy.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
  } else if (mode === 'artist') {
    copy.sort((a, b) => (a.artist || '').localeCompare(b.artist || '', 'zh-CN') || a.title.localeCompare(b.title, 'zh-CN'));
  } else if (mode === 'year') {
    copy.sort((a, b) => (b.year || 0) - (a.year || 0) || a.title.localeCompare(b.title, 'zh-CN'));
  }
  return copy;
}

function coverBlobUrl(url, timeoutMs = 8000) {
  if (typeof fetch !== 'function') return Promise.resolve('');
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => { try { ctrl && ctrl.abort(); } catch {} }, timeoutMs);
  return fetch(url, { mode: 'cors', credentials: 'omit', signal: ctrl ? ctrl.signal : undefined })
    .then(r => { if (!r || !r.ok) throw new Error('http'); return r.blob(); })
    .then(b => (b && b.size > 0 ? URL.createObjectURL(b) : ''))
    .catch(() => '')
    .finally(() => clearTimeout(timer));
}

function fetchImage(url) {
  const load = (src) => new Promise((resolve) => {
    let done = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const fin = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(ok ? img : null);
    };
    const t = setTimeout(() => fin(false), 8500);
    img.onload = () => fin(img.naturalWidth > 2);
    img.onerror = () => fin(false);
    img.src = src;
  });
  if (!url) return Promise.resolve(null);
  if (/^(data:|blob:)/i.test(url)) return load(url);
  return coverBlobUrl(url).then(bu => (bu ? load(bu) : load(url)));
}

async function resolveAlbumCoverUrl(folium, album) {
  if (album.cover && COVER_URL_RE.test(album.cover)) return album.cover;
  const s = album.sampleSong;
  if (s) {
    try {
      const omni = folium && folium.omni;
      if (omni && typeof omni.describeSong === 'function') {
        const dto = omni.describeSong(s);
        const u = coverUrlOf(dto && dto.album) || coverUrlOf(dto);
        if (u) return u;
      }
      if (omni && typeof omni.getAlbum === 'function') {
        const col = await Promise.race([omni.getAlbum(s), new Promise(r => setTimeout(() => r(null), 2600))]);
        const u = coverUrlOf(col);
        if (u) return u;
      }
    } catch {}
    if (typeof s.ref === 'string') {
      try {
        const fn = await getLocalCoverBridge();
        const raw = fn ? fn(s.ref) : null;
        const assetId = raw && (raw.localCoverAssetId || (raw.local && raw.local.localCoverAssetId));
        if (assetId) return `folia-cover://asset/${encodeURIComponent(assetId)}`;
        const deep = coverUrlOf(raw && raw.album) || coverUrlOf(raw);
        if (deep) return deep;
      } catch {}
    }
  }
  return '';
}

function createReflectionAlphaTexture(THREE) {
  const c = document.createElement('canvas');
  c.width = 16;
  c.height = 256;
  const x = c.getContext('2d');
  const g = x.createLinearGradient(0, 0, 0, 256);
  g.addColorStop(0.0, 'rgba(255,255,255,0.42)');
  g.addColorStop(0.32, 'rgba(255,255,255,0.16)');
  g.addColorStop(0.75, 'rgba(255,255,255,0.03)');
  g.addColorStop(1.0, 'rgba(255,255,255,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 16, 256);
  const t = new THREE.CanvasTexture(c);
  t.needsUpdate = true;
  return t;
}

function createFloorGlowTexture(THREE) {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(256, 256, 12, 256, 256, 256);
  g.addColorStop(0.0, 'rgba(255,255,255,0.18)');
  g.addColorStop(0.36, 'rgba(255,255,255,0.07)');
  g.addColorStop(0.75, 'rgba(255,255,255,0.015)');
  g.addColorStop(1.0, 'rgba(255,255,255,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 512, 512);
  const t = new THREE.CanvasTexture(c);
  t.needsUpdate = true;
  return t;
}

function createShadowDiscTexture(THREE) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(64, 64, 6, 64, 64, 62);
  g.addColorStop(0.0, 'rgba(0,0,0,0.62)');
  g.addColorStop(0.5, 'rgba(0,0,0,0.22)');
  g.addColorStop(1.0, 'rgba(0,0,0,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.needsUpdate = true;
  return t;
}

function createSpineTexture(THREE, renderer, artist, title, dom, isJewel) {
  const Wd = 64, Hd = 512;
  const c = document.createElement('canvas');
  c.width = Wd; c.height = Hd;
  const x = c.getContext('2d');
  if (isJewel) {
    const bg = x.createLinearGradient(0, 0, Wd, 0);
    bg.addColorStop(0, '#cfd4dc');
    bg.addColorStop(0.14, '#7d838e');
    bg.addColorStop(0.24, `rgb(${dom.r},${dom.g},${dom.b})`);
    bg.addColorStop(0.78, `rgb(${dom.r},${dom.g},${dom.b})`);
    bg.addColorStop(0.9, '#9ba2ae');
    bg.addColorStop(1, '#dce0e6');
    x.fillStyle = bg;
  } else {
    x.fillStyle = `rgb(${dom.r},${dom.g},${dom.b})`;
  }
  x.fillRect(0, 0, Wd, Hd);
  const shade = x.createLinearGradient(0, 0, Wd, 0);
  shade.addColorStop(0, 'rgba(0,0,0,0.38)');
  shade.addColorStop(0.18, 'rgba(0,0,0,0)');
  shade.addColorStop(0.82, 'rgba(0,0,0,0)');
  shade.addColorStop(1, 'rgba(0,0,0,0.34)');
  x.fillStyle = shade;
  x.fillRect(0, 0, Wd, Hd);
  x.save();
  x.translate(Wd / 2, Hd / 2);
  x.rotate(-Math.PI / 2);
  x.textAlign = 'center';
  x.textBaseline = 'middle';
  x.fillStyle = dom.lum > 0.56 ? 'rgba(18,18,22,0.88)' : 'rgba(255,255,255,0.92)';
  x.font = '600 20px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  x.fillText(`${artist || ''}  ·  ${title || ''}`.replace(/^\s*·\s*/, '').slice(0, 38), 0, 0);
  x.restore();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  try { t.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy() || 1, 8); } catch {}
  return t;
}

function createBackCoverTexture(THREE, renderer, album, dom, tracks) {
  const S = 512;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const x = c.getContext('2d');
  // Rich deep-tinted editorial liner-note sleeve
  const r = Math.round(dom.r * 0.24 + 10);
  const g = Math.round(dom.g * 0.24 + 11);
  const b = Math.round(dom.b * 0.24 + 14);
  const bg = x.createLinearGradient(0, 0, S, S);
  bg.addColorStop(0, `rgb(${r + 8},${g + 8},${b + 10})`);
  bg.addColorStop(1, `rgb(${Math.max(8, r - 6)},${Math.max(8, g - 6)},${Math.max(10, b - 4)})`);
  x.fillStyle = bg;
  x.fillRect(0, 0, S, S);

  // Subtle accent edge bar
  x.fillStyle = `rgba(${dom.r},${dom.g},${dom.b},0.65)`;
  x.fillRect(0, 0, 6, S);

  // Header metadata
  x.fillStyle = 'rgba(255,255,255,0.92)';
  x.font = '700 25px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  x.fillText(String(album.title || '未知专辑').slice(0, 22), 34, 52, 444);

  x.fillStyle = 'rgba(255,255,255,0.58)';
  x.font = '500 14px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  const sub = [album.artist, album.year > 0 ? String(album.year) : '', tracks.length ? `${tracks.length} 首曲目` : ''].filter(Boolean).join('  ·  ');
  x.fillText(sub.slice(0, 44), 34, 78, 444);

  x.strokeStyle = 'rgba(255,255,255,0.14)';
  x.lineWidth = 1;
  x.beginPath(); x.moveTo(34, 96); x.lineTo(478, 96); x.stroke();

  // Tracklist
  const maxRows = 12;
  const shown = tracks.slice(0, maxRows);
  if (shown.length === 0) {
    x.fillStyle = 'rgba(255,255,255,0.42)';
    x.font = '500 14px -apple-system, sans-serif';
    x.fillText('曲目列表将在展开专辑详情后载入', 34, 140);
  } else {
    shown.forEach((tr, i) => {
      const y = 126 + i * 26;
      x.fillStyle = 'rgba(255,255,255,0.38)';
      x.font = '500 12px ui-monospace, SFMono-Regular, monospace';
      x.textAlign = 'right';
      x.fillText(String(i + 1).padStart(2, '0'), 56, y);
      x.textAlign = 'left';
      x.fillStyle = 'rgba(255,255,255,0.88)';
      x.font = '500 14px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
      x.fillText(String(tr.title || '').slice(0, 28), 68, y, 344);
      x.textAlign = 'right';
      x.fillStyle = 'rgba(255,255,255,0.42)';
      x.font = '500 12px ui-monospace, SFMono-Regular, monospace';
      x.fillText(fmtDur(tr.duration), 478, y);
      x.textAlign = 'left';
    });
    if (tracks.length > maxRows) {
      x.fillStyle = 'rgba(255,255,255,0.42)';
      x.font = '500 12px -apple-system, sans-serif';
      x.fillText(`+ 其余 ${tracks.length - maxRows} 首曲目`, 68, 126 + maxRows * 26);
    }
  }

  // Footer studio mark + minimalist barcode
  x.strokeStyle = 'rgba(255,255,255,0.12)';
  x.beginPath(); x.moveTo(34, 444); x.lineTo(478, 444); x.stroke();
  x.fillStyle = 'rgba(255,255,255,0.45)';
  x.font = '600 10px ui-monospace, SFMono-Regular, monospace';
  x.fillText('FOLIA ARCHIVE EDITION · ULTRA GALLERY', 34, 474);
  const codeSeed = seedOf(album.key || album.title);
  let bx = 372;
  x.fillStyle = 'rgba(255,255,255,0.68)';
  for (let i = 0; i < 24 && bx < 476; i++) {
    const bit = ((codeSeed >> (i % 24)) ^ (i * 7)) & 3;
    const w = bit === 0 ? 1.5 : bit === 1 ? 3 : 2;
    x.fillRect(bx, 456, w, 24);
    bx += w + 2.2;
  }

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  try { t.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy() || 1, 8); } catch {}
  return t;
}

function createCdDiscTexture(THREE, album, dom) {
  const S = 512;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const x = c.getContext('2d');
  const cx = S / 2, cy = S / 2;

  x.clearRect(0, 0, S, S);
  x.save();
  x.beginPath();
  x.arc(cx, cy, 246, 0, Math.PI * 2);
  x.arc(cx, cy, 38, 0, Math.PI * 2, true);
  x.clip('evenodd');

  // Metallic silver base
  const base = x.createRadialGradient(cx, cy, 36, cx, cy, 246);
  base.addColorStop(0.0, '#c8cdd4');
  base.addColorStop(0.24, '#f0f3f7');
  base.addColorStop(0.25, '#89909b');
  base.addColorStop(0.96, '#d9dfe6');
  base.addColorStop(1.0, '#969da8');
  x.fillStyle = base;
  x.fillRect(0, 0, S, S);

  // Iridescent holographic rainbow conic bands
  const conic = x.createConicGradient(0.4, cx, cy);
  conic.addColorStop(0.0, 'rgba(255,255,255,0)');
  conic.addColorStop(0.08, 'rgba(130,220,255,0.58)');
  conic.addColorStop(0.14, 'rgba(255,190,235,0.52)');
  conic.addColorStop(0.20, 'rgba(255,245,160,0.44)');
  conic.addColorStop(0.27, 'rgba(255,255,255,0)');
  conic.addColorStop(0.54, 'rgba(255,255,255,0)');
  conic.addColorStop(0.62, 'rgba(155,255,215,0.54)');
  conic.addColorStop(0.69, 'rgba(165,195,255,0.58)');
  conic.addColorStop(0.75, 'rgba(255,205,215,0.44)');
  conic.addColorStop(0.84, 'rgba(255,255,255,0)');
  conic.addColorStop(1.0, 'rgba(255,255,255,0)');
  x.globalCompositeOperation = 'screen';
  x.fillStyle = conic;
  x.fillRect(0, 0, S, S);

  // Subtle concentric data track rings
  x.globalCompositeOperation = 'source-over';
  x.strokeStyle = 'rgba(255,255,255,0.16)';
  x.lineWidth = 1;
  for (let r = 90; r < 240; r += 3.5) {
    x.beginPath();
    x.arc(cx, cy, r, 0, Math.PI * 2);
    x.stroke();
  }

  // Printed label band in album accent
  x.beginPath();
  x.arc(cx, cy, 118, 0, Math.PI * 2);
  x.arc(cx, cy, 74, 0, Math.PI * 2, true);
  x.fillStyle = `rgba(${dom.r},${dom.g},${dom.b},0.9)`;
  x.fill('evenodd');

  x.fillStyle = dom.lum > 0.56 ? 'rgba(14,14,18,0.88)' : 'rgba(255,255,255,0.94)';
  x.textAlign = 'center';
  x.font = '700 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  x.fillText(String(album.title || '').slice(0, 16), cx, cy - 88, 120);
  x.font = '500 10px -apple-system, sans-serif';
  x.fillText(String(album.artist || '').slice(0, 18), cx, cy + 98, 116);

  // Inner clear polycarbonate clamping hub ring
  x.beginPath();
  x.arc(cx, cy, 74, 0, Math.PI * 2);
  x.strokeStyle = 'rgba(255,255,255,0.6)';
  x.lineWidth = 2;
  x.stroke();
  x.restore();

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const CSS = `
.awu-root{
  position:relative;width:100%;height:100%;min-width:300px;min-height:240px;overflow:hidden;
  background:var(--bg-color,#070709);color:var(--text-primary,#f4f2ee);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","HarmonyOS Sans SC","Microsoft YaHei",sans-serif;
  -webkit-user-select:none;user-select:none;isolation:isolate;
}
.awu-root.awu-fs{position:fixed;inset:0;width:100vw;height:100vh;z-index:2147483000;}
.awu-ambience{
  position:absolute;inset:-18%;pointer-events:none;z-index:0;
  background:radial-gradient(56% 52% at 50% 48%, rgba(var(--ar,90),var(--ag,110),var(--ab,135),0.26) 0%, rgba(var(--ar,90),var(--ag,110),var(--ab,135),0.06) 46%, transparent 74%);
  transition:opacity .45s ease, transform .18s linear;
  transform:scale(var(--pulse,1));
}
.awu-vignette{
  position:absolute;inset:0;pointer-events:none;z-index:1;
  background:radial-gradient(circle at 50% 44%, transparent 38%, rgba(0,0,0,0.44) 100%);
}
.awu-wall{position:absolute;inset:0;z-index:2;}
.awu-wall>canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;}

/* Minimal Editorial Top Bar */
.awu-topbar{
  position:absolute;left:0;right:0;top:0;z-index:8;
  display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:calc(16px + var(--safe-area-top,0px)) 20px 10px;
  pointer-events:none;
}
.awu-brand{display:flex;align-items:center;gap:10px;min-width:0;pointer-events:auto;}
.awu-title{font-size:14px;font-weight:650;letter-spacing:0.14em;text-transform:uppercase;white-space:nowrap;}
.awu-src-badge{
  font-size:10.5px;font-weight:600;letter-spacing:0.08em;padding:3px 9px;border-radius:999px;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);
  background:color-mix(in srgb,var(--bg-color,#09090b) 52%,transparent);
  backdrop-filter:blur(12px);opacity:0.78;white-space:nowrap;
}
.awu-layouts{
  display:flex;align-items:center;gap:2px;padding:3px;border-radius:999px;pointer-events:auto;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 14%,transparent);
  background:color-mix(in srgb,var(--bg-color,#09090b) 52%,transparent);
  backdrop-filter:blur(18px) saturate(1.3);
}
.awu-seg{
  appearance:none;border:0;background:transparent;color:inherit;cursor:pointer;
  font:500 11.5px/1 inherit;letter-spacing:0.04em;padding:7px 11px;border-radius:999px;
  opacity:0.64;transition:opacity .18s,background .18s,color .18s;white-space:nowrap;
}
.awu-seg:hover{opacity:0.95;}
.awu-seg.active{
  opacity:1;font-weight:650;
  background:color-mix(in srgb,var(--text-primary,#fff) 15%,transparent);
  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--text-primary,#fff) 22%,transparent);
}
.awu-tools{display:flex;align-items:center;gap:6px;pointer-events:auto;}
.awu-ico{
  appearance:none;cursor:pointer;height:32px;min-width:32px;padding:0 10px;border-radius:999px;
  display:inline-flex;align-items:center;justify-content:center;gap:5px;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 15%,transparent);
  background:color-mix(in srgb,var(--bg-color,#09090b) 52%,transparent);
  color:inherit;font:500 11.5px/1 inherit;backdrop-filter:blur(16px);
  opacity:0.82;transition:opacity .18s,background .18s,border-color .18s;
}
.awu-ico:hover{opacity:1;background:color-mix(in srgb,var(--text-primary,#fff) 12%,transparent);}
.awu-ico.on{opacity:1;border-color:color-mix(in srgb,var(--text-accent,#9adbc0) 55%,transparent);}
.awu-search-bar{
  position:absolute;top:calc(58px + var(--safe-area-top,0px));right:20px;z-index:10;
  display:none;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;width:min(300px,calc(100vw - 40px));
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 20%,transparent);
  background:color-mix(in srgb,var(--bg-color,#09090b) 78%,transparent);
  backdrop-filter:blur(22px) saturate(1.4);box-shadow:0 16px 40px rgba(0,0,0,0.42);
}
.awu-search-bar.awu-open{display:flex;}
.awu-search-bar input{
  flex:1;min-width:0;border:0;outline:0;background:transparent;color:inherit;font:500 12.5px/1.2 inherit;
}
.awu-search-bar input::placeholder{opacity:0.45;}

/* Gallery Settings Popover */
.awu-popover{
  position:absolute;top:calc(58px + var(--safe-area-top,0px));right:20px;z-index:14;
  display:none;flex-direction:column;gap:14px;width:min(316px,calc(100vw - 32px));max-height:70vh;overflow-y:auto;
  padding:16px 16px 14px;border-radius:18px;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);
  background:color-mix(in srgb,var(--bg-color,#0b0b0e) 82%,transparent);
  backdrop-filter:blur(26px) saturate(1.5);box-shadow:0 24px 60px rgba(0,0,0,0.5);
}
.awu-popover.awu-open{display:flex;}
.awu-pop-sec{display:flex;flex-direction:column;gap:7px;}
.awu-pop-lbl{font-size:10.5px;font-weight:650;letter-spacing:0.12em;text-transform:uppercase;opacity:0.48;}
.awu-pop-grid{display:flex;flex-wrap:wrap;gap:5px;}
.awu-chip{
  appearance:none;cursor:pointer;border:1px solid color-mix(in srgb,var(--text-primary,#fff) 14%,transparent);
  background:color-mix(in srgb,var(--text-primary,#fff) 4%,transparent);
  color:inherit;font:500 11.5px/1 inherit;padding:7px 11px;border-radius:999px;opacity:0.75;
  transition:all .16s ease;
}
.awu-chip:hover{opacity:1;background:color-mix(in srgb,var(--text-primary,#fff) 10%,transparent);}
.awu-chip.active{
  opacity:1;font-weight:650;
  border-color:color-mix(in srgb,var(--text-accent,#9adbc0) 60%,transparent);
  background:color-mix(in srgb,var(--text-accent,#9adbc0) 18%,transparent);
}
.awu-trow{display:flex;align-items:center;justify-content:space-between;font-size:12px;padding:2px 0;cursor:pointer;}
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

/* Side Nudge Arrows */
.awu-arrow{
  position:absolute;top:50%;transform:translateY(-50%);z-index:6;
  width:38px;height:56px;border-radius:999px;border:0;cursor:pointer;
  background:transparent;color:inherit;opacity:0.28;font-size:26px;line-height:1;
  transition:opacity .2s,background .2s;display:flex;align-items:center;justify-content:center;
}
.awu-arrow:hover{opacity:0.9;background:color-mix(in srgb,var(--text-primary,#fff) 8%,transparent);}
.awu-arrow.prev{left:10px;}
.awu-arrow.next{right:10px;}

/* Bottom Editorial Caption & Scrubber (clears Folia floating capsule) */
.awu-dock{
  position:absolute;left:50%;transform:translateX(-50%);z-index:7;
  bottom:calc(92px + var(--safe-area-bottom,0px));
  width:min(540px,calc(100vw - 36px));
  display:flex;flex-direction:column;align-items:center;gap:10px;pointer-events:none;
  transition:bottom .25s ease,opacity .25s ease;
}
.awu-root.awu-fs .awu-dock{bottom:calc(28px + var(--safe-area-bottom,0px));}
.awu-cap{text-align:center;max-width:100%;padding:0 8px;pointer-events:auto;cursor:pointer;}
.awu-cap-title{
  font-size:clamp(15px,2.1vw,19px);font-weight:700;letter-spacing:0.02em;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  text-shadow:0 2px 16px rgba(0,0,0,0.45);
}
.awu-cap-meta{
  margin-top:3px;font-size:11.5px;opacity:0.62;letter-spacing:0.06em;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums;
}
.awu-scrub-wrap{
  position:relative;width:min(360px,84%);display:flex;align-items:center;gap:10px;pointer-events:auto;
}
.awu-idx{font-size:10.5px;font-variant-numeric:tabular-nums;opacity:0.52;letter-spacing:0.08em;min-width:48px;}
.awu-idx.right{text-align:right;}
.awu-scrub{
  flex:1;-webkit-appearance:none;appearance:none;height:18px;background:transparent;cursor:pointer;margin:0;
}
.awu-scrub::-webkit-slider-runnable-track{
  height:2px;border-radius:999px;background:color-mix(in srgb,var(--text-primary,#fff) 22%,transparent);
}
.awu-scrub::-webkit-slider-thumb{
  -webkit-appearance:none;appearance:none;width:12px;height:12px;border-radius:50%;margin-top:-5px;
  background:var(--text-primary,#fff);box-shadow:0 0 12px rgba(var(--ar,180),var(--ag,200),var(--ab,220),0.65);
  transition:transform .12s ease;
}
.awu-scrub:active::-webkit-slider-thumb{transform:scale(1.32);}
.awu-scrub-tip{
  position:absolute;bottom:24px;left:50%;transform:translateX(-50%);
  padding:4px 10px;border-radius:999px;font-size:11px;white-space:nowrap;max-width:260px;overflow:hidden;text-overflow:ellipsis;
  background:color-mix(in srgb,var(--bg-color,#0b0b0e) 86%,transparent);
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);
  backdrop-filter:blur(12px);opacity:0;pointer-events:none;transition:opacity .15s;
}
.awu-scrub-tip.show{opacity:1;}

.awu-load{
  position:absolute;inset:0;z-index:9;display:flex;align-items:center;justify-content:center;
  text-align:center;font-size:12.5px;letter-spacing:0.08em;opacity:0.65;padding:28px;line-height:1.9;
  pointer-events:none;white-space:pre-wrap;
}
.awu-load.interactive{pointer-events:auto;}
.awu-empty-actions{margin-top:14px;display:flex;flex-wrap:wrap;justify-content:center;gap:8px;}

/* Toast */
.awu-toast{
  position:absolute;left:50%;top:calc(62px + var(--safe-area-top,0px));transform:translateX(-50%) translateY(-6px);
  z-index:30;padding:6px 14px;border-radius:999px;font-size:11.5px;letter-spacing:0.04em;
  background:color-mix(in srgb,var(--bg-color,#09090b) 86%,transparent);
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 18%,transparent);
  backdrop-filter:blur(16px);opacity:0;pointer-events:none;transition:opacity .2s,transform .2s;
}
.awu-toast.show{opacity:1;transform:translateX(-50%) translateY(0);}

/* Detail Stage */
.awu-page{
  position:absolute;inset:0;z-index:20;display:none;align-items:stretch;justify-content:center;
  background:color-mix(in srgb,var(--bg-color,#070709) 92%,transparent);
  backdrop-filter:blur(28px) saturate(1.25);
}
.awu-page.awu-open{display:flex;}
.awu-page-inner{
  display:flex;width:100%;height:100%;min-height:0;box-sizing:border-box;gap:24px;
  padding:calc(22px + var(--safe-area-top,0px)) 28px calc(86px + var(--safe-area-bottom,0px));
}
.awu-root.awu-fs .awu-page-inner{padding-bottom:calc(24px + var(--safe-area-bottom,0px));}
.awu-page-list{
  width:min(34%,360px);flex:none;display:flex;flex-direction:column;min-height:0;
  padding-right:22px;border-right:1px solid color-mix(in srgb,var(--text-primary,#fff) 10%,transparent);
}
.awu-back{
  align-self:flex-start;appearance:none;border:0;background:transparent;color:inherit;cursor:pointer;
  padding:4px 8px 4px 0;margin-bottom:10px;font:500 12px/1 inherit;letter-spacing:0.08em;opacity:0.55;
  display:inline-flex;align-items:center;gap:6px;transition:opacity .18s;
}
.awu-back:hover{opacity:1;}
.awu-p-name{font-size:clamp(22px,2.8vw,30px);font-weight:750;line-height:1.22;letter-spacing:-0.01em;}
.awu-p-meta{margin-top:8px;font-size:12.5px;opacity:0.6;letter-spacing:0.04em;}
.awu-p-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px;}
.awu-btn{
  appearance:none;cursor:pointer;padding:8px 14px;border-radius:999px;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 20%,transparent);
  background:color-mix(in srgb,var(--text-primary,#fff) 6%,transparent);
  color:inherit;font:600 12px/1 inherit;letter-spacing:0.03em;transition:all .16s ease;
}
.awu-btn:hover{background:color-mix(in srgb,var(--text-primary,#fff) 14%,transparent);}
.awu-btn.primary{
  background:var(--text-primary,#fff);color:var(--bg-color,#09090b);border-color:transparent;
}
.awu-btn.primary:hover{opacity:0.9;}
.awu-p-status{min-height:18px;margin-top:10px;font-size:11.5px;opacity:0.65;}
.awu-tracks{flex:1;min-height:0;overflow-y:auto;margin-top:10px;padding-right:4px;}
.awu-tracks::-webkit-scrollbar{width:5px;}
.awu-tracks::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);border-radius:4px;}
.awu-track{
  display:flex;align-items:center;gap:12px;padding:12px 10px;border-radius:10px;cursor:pointer;
  font-size:13.5px;transition:background .14s;
}
.awu-track:hover{background:color-mix(in srgb,var(--text-primary,#fff) 7%,transparent);}
.awu-track.cur{color:var(--text-accent,#8ee2be);background:color-mix(in srgb,var(--text-accent,#8ee2be) 10%,transparent);}
.awu-track .n{width:22px;flex:none;text-align:right;font-size:11.5px;opacity:0.45;font-variant-numeric:tabular-nums;}
.awu-track .t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.awu-track .d{flex:none;font-size:11.5px;opacity:0.45;font-variant-numeric:tabular-nums;}

/* Right Interactive Stage */
.awu-stage{position:relative;flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;}
.awu-stage-mode{
  position:absolute;top:0;right:0;z-index:12;display:flex;gap:2px;padding:3px;border-radius:999px;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);
  background:color-mix(in srgb,var(--bg-color,#09090b) 55%,transparent);backdrop-filter:blur(14px);
}
.awu-vinyl-stage{
  position:relative;width:min(100%,680px);height:min(100%,460px);display:flex;align-items:center;justify-content:center;
}
.awu-v-aura{
  position:absolute;left:50%;top:50%;width:70%;aspect-ratio:1/1;border-radius:50%;transform:translate(-40%,-50%) scale(var(--pulse,1));
  background:radial-gradient(circle,rgba(var(--vr,140),var(--vg,150),var(--vb,170),0.32) 0%,transparent 68%);
  pointer-events:none;filter:blur(12px);
}
.awu-v-sleeve{
  position:absolute;left:8%;top:50%;width:52%;aspect-ratio:1/1;border-radius:4px;overflow:hidden;
  transform:translateY(-50%) rotate(-3deg);z-index:2;box-shadow:0 26px 64px rgba(0,0,0,0.62);
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 18%,transparent);
  transition:transform .85s cubic-bezier(.22,.7,.24,1);
}
.awu-vinyl-stage.out .awu-v-sleeve{transform:translateY(-50%) translateX(-11%) rotate(-3deg);}
.awu-v-sleeve img{width:100%;height:100%;object-fit:cover;display:block;}
.awu-v-disc-wrap{
  position:absolute;left:42%;top:50%;width:50%;aspect-ratio:1/1;z-index:3;
  transform:translateY(-50%) translateX(-72%) scale(0.9);opacity:0;cursor:pointer;
  transition:transform .9s cubic-bezier(.22,.7,.24,1),opacity .45s ease;
}
.awu-vinyl-stage.out .awu-v-disc-wrap{transform:translateY(-50%) translateX(0) scale(1);opacity:1;}
.awu-v-disc{
  position:absolute;inset:0;border-radius:50%;animation:awu-spin 22s linear infinite;will-change:transform;
  background:radial-gradient(circle at 50% 50%,
    rgba(var(--vr,42),var(--vg,44),var(--vb,50),0.96) 0%,
    rgba(16,17,20,0.98) 46%,
    rgba(var(--vr,42),var(--vg,44),var(--vb,50),0.88) 100%);
  box-shadow:0 28px 68px rgba(0,0,0,0.6),inset 0 0 0 1px rgba(255,255,255,0.22);
}
.awu-v-disc::before{
  content:'';position:absolute;inset:0;border-radius:50%;
  background:repeating-radial-gradient(circle at center,rgba(255,255,255,0.065) 0 1px,rgba(0,0,0,0.08) 1px 3px,transparent 3px 6px);
}
.awu-v-disc::after{
  content:'';position:absolute;inset:0;border-radius:50%;
  background:conic-gradient(from 195deg,transparent 0 12%,rgba(255,255,255,0.34) 19%,transparent 28% 56%,rgba(255,255,255,0.2) 64%,transparent 73%);
  mix-blend-mode:screen;opacity:0.6;
}
.awu-vinyl-stage.paused .awu-v-disc{animation-play-state:paused;}
.awu-v-label{
  position:absolute;left:50%;top:50%;width:35%;aspect-ratio:1/1;border-radius:50%;transform:translate(-50%,-50%);
  background:rgb(var(--vr,180),var(--vg,180),var(--vb,180));
  display:flex;align-items:center;justify-content:center;text-align:center;padding:9%;box-sizing:border-box;
  border:2px solid rgba(255,255,255,0.78);color:#0b0b0e;font-weight:750;overflow:hidden;
  box-shadow:0 0 0 6px rgba(0,0,0,0.24);
}
.awu-v-label span{font-size:clamp(8px,1.05vw,12px);line-height:1.2;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;}
.awu-v-spindle{
  position:absolute;left:50%;top:50%;width:9px;height:9px;border-radius:50%;transform:translate(-50%,-50%);
  background:#0a0a0c;box-shadow:0 0 0 2px rgba(255,255,255,0.55);z-index:4;
}
.awu-arm-svg{
  position:absolute;right:4%;top:6%;width:34%;height:84%;z-index:5;cursor:grab;touch-action:none;
  transform-origin:66% 18%;transition:transform .45s cubic-bezier(.22,.7,.24,1);
  filter:drop-shadow(0 12px 20px rgba(0,0,0,0.55));
}
.awu-arm-svg.dragging{transition:none;cursor:grabbing;}
.awu-arm-hint{
  position:absolute;bottom:4px;font-size:11px;opacity:0.48;letter-spacing:0.06em;pointer-events:none;
}
@keyframes awu-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}

/* 360° Inspect Viewport */
.awu-inspect-wrap{
  position:relative;width:100%;height:100%;display:none;flex-direction:column;align-items:center;justify-content:center;
}
.awu-inspect-wrap.awu-open{display:flex;}
.awu-inspect-canvas{width:100%;height:100%;display:block;touch-action:none;cursor:grab;}
.awu-inspect-canvas:active{cursor:grabbing;}
.awu-inspect-bar{
  position:absolute;bottom:6px;display:flex;align-items:center;gap:8px;padding:4px 6px;border-radius:999px;
  border:1px solid color-mix(in srgb,var(--text-primary,#fff) 16%,transparent);
  background:color-mix(in srgb,var(--bg-color,#09090b) 64%,transparent);backdrop-filter:blur(16px);
}

@media (max-width:720px){
  .awu-layouts{display:none;}
  .awu-arrow{display:none;}
  .awu-topbar{padding:calc(12px + var(--safe-area-top,0px)) 14px 8px;}
  .awu-title{font-size:12.5px;letter-spacing:0.1em;}
  .awu-dock{bottom:calc(104px + var(--safe-area-bottom,0px));width:calc(100vw - 24px);}
  .awu-page-inner{flex-direction:column-reverse;padding:calc(14px + var(--safe-area-top,0px)) 14px calc(108px + var(--safe-area-bottom,0px));gap:10px;}
  .awu-page-list{width:100%;flex:1;padding-right:0;border-right:0;border-top:1px solid color-mix(in srgb,var(--text-primary,#fff) 10%,transparent);padding-top:10px;}
  .awu-stage{flex:none;height:44%;}
  .awu-stage-mode{top:-2px;right:0;}
  .awu-p-name{font-size:18px;}
  .awu-p-actions{margin-top:10px;}
}
`;

let activeSession = null;

export default function activate(folium) {
  folium.registries.homeTabs.register({
    id: 'wall-ultra',
    label: label('3D 专辑墙 Ultra', '3D Wall Ultra'),
    order: 905,
    mount: (container) => {
      if (activeSession) {
        activeSession.cancelled = true;
        try { (activeSession.dispose || activeSession.abort || (() => {}))(); } catch {}
        activeSession = null;
      }
      try { container.querySelectorAll('[data-album-wall-ultra="1"]').forEach(n => n.remove()); } catch {}
      const session = { cancelled: false, dispose: null, abort: null };
      activeSession = session;
      mountUltraWall(folium, container, session).then(
        (d) => {
          session.dispose = d;
          if (session.cancelled) d();
        },
        (e) => {
          folium.log.error('album-wall-ultra mount failed', String(e));
        }
      );
      return () => {
        session.cancelled = true;
        if (activeSession === session) activeSession = null;
        try { if (session.dispose) session.dispose(); else if (session.abort) session.abort(); } catch {}
      };
    },
  });

  try {
    folium.registries.commands.register({
      id: 'open-album-wall-ultra',
      label: label('打开 3D 专辑墙 Ultra', 'Open 3D Album Wall Ultra'),
      keywords: ['album', 'wall', 'ultra', '专辑', '专辑墙', '3d', 'coverflow', '翻箱', 'cd'],
      run() {
        try { folium.ui.openHomeTab('wall-ultra'); return '正在打开 3D 专辑墙 Ultra'; }
        catch (e) { return `打开失败：${String((e && e.message) || e)}`; }
      },
    });
  } catch {}
  folium.log.info('album-wall-ultra ready');
}

async function mountUltraWall(folium, container, session) {
  const prefs = loadPrefs();
  const style = document.createElement('style');
  style.textContent = CSS;
  const root = document.createElement('div');
  root.className = 'awu-root';
  root.setAttribute('data-album-wall-ultra', '1');
  root.tabIndex = -1;

  root.innerHTML = `
    <div class="awu-ambience"></div>
    <div class="awu-vignette"></div>
    <div class="awu-wall"></div>
    <div class="awu-topbar">
      <div class="awu-brand">
        <div class="awu-title">ALBUM WALL ULTRA</div>
        <div class="awu-src-badge" id="awu-src-badge">队列</div>
      </div>
      <div class="awu-layouts" id="awu-layouts">
        <button class="awu-seg" data-layout="arc">圆弧</button>
        <button class="awu-seg" data-layout="coverflow">镜像流</button>
        <button class="awu-seg" data-layout="crate">翻箱</button>
        <button class="awu-seg" data-layout="helix">星环</button>
        <button class="awu-seg" data-layout="wall">巨幕墙</button>
      </div>
      <div class="awu-tools">
        <button class="awu-ico" id="awu-btn-search" title="搜索专辑 / 艺人">⌕</button>
        <button class="awu-ico" id="awu-btn-rand" title="随机漫游一张专辑">⚄</button>
        <button class="awu-ico" id="awu-btn-cfg" title="画廊设置与数据源">⚙</button>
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
        <div class="awu-pop-lbl">数据源</div>
        <div class="awu-pop-grid" id="awu-pop-src">
          <button class="awu-chip" data-src="queue">播放队列</button>
          <button class="awu-chip" data-src="local">本地曲库</button>
          <button class="awu-chip" data-src="navidrome">Navidrome</button>
          <button class="awu-chip" data-src="playlists">歌单</button>
        </div>
      </div>
      <div class="awu-pop-sec">
        <div class="awu-pop-lbl">3D 布局</div>
        <div class="awu-pop-grid" id="awu-pop-layout">
          <button class="awu-chip" data-layout="arc">圆弧</button>
          <button class="awu-chip" data-layout="coverflow">镜像流</button>
          <button class="awu-chip" data-layout="crate">翻箱</button>
          <button class="awu-chip" data-layout="helix">星环</button>
          <button class="awu-chip" data-layout="wall">巨幕墙</button>
        </div>
      </div>
      <div class="awu-pop-sec">
        <div class="awu-pop-lbl">排序</div>
        <div class="awu-pop-grid" id="awu-pop-sort">
          <button class="awu-chip" data-sort="default">默认</button>
          <button class="awu-chip" data-sort="title">名称</button>
          <button class="awu-chip" data-sort="artist">艺人</button>
          <button class="awu-chip" data-sort="year">年份</button>
        </div>
      </div>
      <div class="awu-pop-sec">
        <div class="awu-pop-lbl">唱片盒材质</div>
        <div class="awu-pop-grid" id="awu-pop-mat">
          <button class="awu-chip" data-mat="sleeve">黑胶纸套</button>
          <button class="awu-chip" data-mat="jewel">CD 宝石盒</button>
        </div>
      </div>
      <div class="awu-pop-sec">
        <div class="awu-pop-lbl">视觉与触感</div>
        <div class="awu-trow" data-toggle="reflectiveFloor"><span>镜面反射地板</span><div class="awu-switch" id="awu-sw-floor"></div></div>
        <div class="awu-trow" data-toggle="audioReactive"><span>音频实时呼吸光晕</span><div class="awu-switch" id="awu-sw-audio"></div></div>
        <div class="awu-trow" data-toggle="haptics"><span>鸿蒙翻箱微震动</span><div class="awu-switch" id="awu-sw-haptic"></div></div>
      </div>
    </div>
    <button class="awu-arrow prev" id="awu-prev" aria-label="上一张">‹</button>
    <button class="awu-arrow next" id="awu-next" aria-label="下一张">›</button>
    <div class="awu-dock" id="awu-dock">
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
    <div class="awu-load" id="awu-load">正在唤醒 3D 听音画廊…</div>
    <div class="awu-toast" id="awu-toast"></div>
    <div class="awu-page" id="awu-page">
      <div class="awu-page-inner">
        <div class="awu-page-list">
          <button class="awu-back" id="awu-back">← 返回画廊</button>
          <div class="awu-p-name" id="awu-p-name"></div>
          <div class="awu-p-meta" id="awu-p-meta"></div>
          <div class="awu-p-actions">
            <button class="awu-btn primary" id="awu-act-play">▶ 播放全部</button>
            <button class="awu-btn" id="awu-act-shuf">随机播放</button>
            <button class="awu-btn" id="awu-act-enq">加入队列</button>
          </div>
          <div class="awu-p-status" id="awu-p-status"></div>
          <div class="awu-tracks" id="awu-tracks"></div>
        </div>
        <div class="awu-stage">
          <div class="awu-stage-mode">
            <button class="awu-seg active" id="awu-mode-vinyl">黑胶唱片机</button>
            <button class="awu-seg" id="awu-mode-inspect">360° 检视</button>
          </div>
          <div class="awu-vinyl-stage" id="awu-vinyl-stage">
            <div class="awu-v-aura"></div>
            <div class="awu-v-sleeve"><img id="awu-v-img" alt="" /></div>
            <div class="awu-v-disc-wrap" id="awu-v-disc-wrap" title="点击抽出或收回唱片">
              <div class="awu-v-disc">
                <div class="awu-v-label"><span id="awu-v-lbl"></span></div>
                <div class="awu-v-spindle"></div>
              </div>
            </div>
            <svg class="awu-arm-svg" id="awu-arm" viewBox="0 0 120 260" title="拖动唱臂到唱片上播放，移出暂停">
              <defs>
                <linearGradient id="awuSilver" x1="0" x2="1" y1="0" y2="0">
                  <stop offset="0%" stop-color="#8b929d"/><stop offset="42%" stop-color="#f2f4f7"/><stop offset="68%" stop-color="#b8bfc9"/><stop offset="100%" stop-color="#6e7580"/>
                </linearGradient>
              </defs>
              <circle cx="80" cy="46" r="22" fill="#18191d" stroke="rgba(255,255,255,0.22)" stroke-width="2"/>
              <circle cx="80" cy="46" r="11" fill="#2c2f36" stroke="rgba(255,255,255,0.3)" stroke-width="1"/>
              <path d="M80 46 L72 178 Q71 196 58 212" fill="none" stroke="url(#awuSilver)" stroke-width="6.5" stroke-linecap="round"/>
              <g transform="translate(54 204) rotate(22)">
                <rect x="-9" y="0" width="18" height="28" rx="3" fill="#16171a" stroke="rgba(255,255,255,0.26)" stroke-width="1"/>
                <rect x="-5" y="23" width="10" height="7" rx="1" fill="#cfd5de"/>
              </g>
            </svg>
            <div class="awu-arm-hint" id="awu-arm-hint">拖动唱臂落盘播放 · 抬起暂停</div>
          </div>
          <div class="awu-inspect-wrap" id="awu-inspect-wrap">
            <canvas class="awu-inspect-canvas" id="awu-inspect-canvas"></canvas>
            <div class="awu-inspect-bar">
              <button class="awu-btn" id="awu-ins-lid">开盖看 CD</button>
              <button class="awu-btn" id="awu-ins-flip">翻转背面</button>
              <button class="awu-btn" id="awu-ins-reset">复位视角</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  root.prepend(style);
  container.appendChild(root);

  const $ = (sel) => root.querySelector(sel);
  const wallEl = $('.awu-wall');
  const loadEl = $('#awu-load');
  const toastEl = $('#awu-toast');
  const srcBadgeEl = $('#awu-src-badge');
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
  const pNameEl = $('#awu-p-name');
  const pMetaEl = $('#awu-p-meta');
  const pStatusEl = $('#awu-p-status');
  const tracksEl = $('#awu-tracks');
  const vinylStageEl = $('#awu-vinyl-stage');
  const vImgEl = $('#awu-v-img');
  const vLblEl = $('#awu-v-lbl');
  const armEl = $('#awu-arm');
  const inspectWrapEl = $('#awu-inspect-wrap');
  const inspectCanvas = $('#awu-inspect-canvas');

  let disposed = false;
  let rafId = 0;
  let toastTimer = 0;
  const cleanups = [];

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800);
  }

  let inspectDispose = () => {};
  const disposeAll = () => {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(rafId);
    clearTimeout(toastTimer);
    try { inspectDispose(); } catch {}
    for (const fn of cleanups) { try { fn(); } catch {} }
    root.remove();
    style.remove();
  };
  session.abort = disposeAll;
  if (session.cancelled) { disposeAll(); return disposeAll; }

  let THREE;
  try {
    THREE = await loadThree();
  } catch (e) {
    loadEl.textContent = `3D 引擎加载失败\n${String((e && e.message) || e)}`;
    return disposeAll;
  }
  if (disposed) return disposeAll;

  // Main gallery renderer
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch (e) {
    loadEl.textContent = `WebGL 初始化失败：${String((e && e.message) || e)}`;
    return disposeAll;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  wallEl.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 120);
  const ambientLight = new THREE.AmbientLight(0xffffff, 1.1);
  scene.add(ambientLight);
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.9);
  keyLight.position.set(-4, 6, 9);
  scene.add(keyLight);
  const fillLight = new THREE.DirectionalLight(0xaec2de, 0.85);
  fillLight.position.set(5, -1, 5);
  scene.add(fillLight);
  const rimLight = new THREE.PointLight(0x88b4aa, 1.8, 32);
  rimLight.position.set(0, 1.8, 5.2);
  scene.add(rimLight);

  const W = 2.55, H = 2.55, T = 0.11;
  const boxGeo = new THREE.BoxGeometry(W, H, T);
  const reflGeo = new THREE.PlaneGeometry(W, H);
  const jewelRimGeo = new THREE.BoxGeometry(0.06, H + 0.04, T + 0.03);
  const floorGeo = new THREE.PlaneGeometry(36, 26);
  const shadowGeo = new THREE.PlaneGeometry(3.8, 1.6);

  const reflAlphaTex = createReflectionAlphaTexture(THREE);
  const floorGlowTex = createFloorGlowTexture(THREE);
  const shadowDiscTex = createShadowDiscTexture(THREE);

  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x0b0c10,
    roughness: 0.24,
    metalness: 0.55,
    transparent: true,
    opacity: 0.65,
    alphaMap: floorGlowTex,
  });
  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.rotation.x = -Math.PI / 2;
  floorMesh.position.set(0, -H / 2 - 0.05, 0);
  scene.add(floorMesh);

  const shadowMat = new THREE.MeshBasicMaterial({
    map: shadowDiscTex,
    transparent: true,
    opacity: 0.5,
    depthWrite: false,
  });
  const heroShadow = new THREE.Mesh(shadowGeo, shadowMat);
  heroShadow.rotation.x = -Math.PI / 2;
  heroShadow.position.set(0, -H / 2 - 0.04, 1.1);
  scene.add(heroShadow);

  const edgeMat = new THREE.MeshStandardMaterial({ color: 0x15161a, roughness: 0.65, metalness: 0.1 });
  const silverRimMat = new THREE.MeshStandardMaterial({ color: 0xd0d5dd, roughness: 0.22, metalness: 0.85 });

  // Gallery state
  let rawAlbums = [];
  let albums = [];
  let items = [];
  let targetPos = 0;
  let curPos = 0;
  let velPos = 0;
  let zoomFactor = 1.0;
  let lastCenterIdx = -1;
  let frameCount = 0;
  let loadingCovers = 0;
  let gpuTexCount = 0;
  let detailIdx = -1;
  let detailTracks = [];
  let detailMode = 'vinyl'; // vinyl | inspect
  let loadGen = 0;
  let bassEnv = 0, midEnv = 0, powerEnv = 0;
  let activeDom = { r: 100, g: 120, b: 145 };
  let curAmbRgb = [100, 120, 145];
  let sourceLabelMap = { queue: '队列', local: '本地', navidrome: 'Navidrome', playlists: '歌单' };
  let searchQuery = '';

  function syncUiControls() {
    srcBadgeEl.textContent = sourceLabelMap[prefs.source] || prefs.source;
    root.querySelectorAll('[data-layout]').forEach(el => el.classList.toggle('active', el.dataset.layout === prefs.layout));
    root.querySelectorAll('[data-src]').forEach(el => el.classList.toggle('active', el.dataset.src === prefs.source));
    root.querySelectorAll('[data-sort]').forEach(el => el.classList.toggle('active', el.dataset.sort === prefs.sort));
    root.querySelectorAll('[data-mat]').forEach(el => el.classList.toggle('active', el.dataset.mat === prefs.material));
    $('#awu-sw-floor').classList.toggle('on', prefs.reflectiveFloor);
    $('#awu-sw-audio').classList.toggle('on', prefs.audioReactive);
    $('#awu-sw-haptic').classList.toggle('on', prefs.haptics);
  }
  syncUiControls();

  function disposeItemGpu(it) {
    if (it.frontTex) {
      try { it.frontTex.dispose(); } catch {}
      it.frontTex = null;
      gpuTexCount = Math.max(0, gpuTexCount - 1);
    }
    if (it.spineTex) {
      try { it.spineTex.dispose(); } catch {}
      it.spineTex = null;
    }
    if (it.reflMat) {
      it.reflMat.map = null;
      it.reflMat.opacity = 0;
      it.reflMat.needsUpdate = true;
    }
    it.frontMat.map = null;
    it.frontMat.color.set(it.dom.hex);
    it.frontMat.needsUpdate = true;
    it.spineMat.map = null;
    it.spineMat.color.set(it.dom.hex);
    it.spineMat.needsUpdate = true;
    it.hasCover = false;
    it.loading = false;
    it.tried = false;
  }

  function clearMeshes() {
    for (const it of items) {
      disposeItemGpu(it);
      try {
        it.frontMat.dispose();
        it.spineMat.dispose();
        it.backMat.dispose();
        it.reflMat.dispose();
      } catch {}
      scene.remove(it.group);
    }
    items = [];
    gpuTexCount = 0;
  }

  function applyMaterialStyle() {
    const isJewel = prefs.material === 'jewel';
    for (const it of items) {
      it.frontMat.clearcoat = isJewel ? 0.94 : 0.24;
      it.frontMat.clearcoatRoughness = isJewel ? 0.06 : 0.36;
      it.frontMat.roughness = isJewel ? 0.14 : 0.42;
      it.frontMat.needsUpdate = true;
      it.rim.visible = isJewel;
      if (it.hasCover && it.dom) {
        if (it.spineTex) { try { it.spineTex.dispose(); } catch {} }
        it.spineTex = createSpineTexture(THREE, renderer, it.album.artist, it.album.title, it.dom, isJewel);
        it.spineMat.map = it.spineTex;
        it.spineMat.color.set(0xffffff);
        it.spineMat.needsUpdate = true;
      }
    }
  }

  function buildMeshes() {
    clearMeshes();
    const isJewel = prefs.material === 'jewel';
    for (let i = 0; i < albums.length; i++) {
      const a = albums[i];
      const dom = domFromHue(seedOf(a.title) % 360, 0.36, 0.34);
      const frontMat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(dom.hex),
        roughness: isJewel ? 0.14 : 0.42,
        metalness: 0.03,
        clearcoat: isJewel ? 0.94 : 0.24,
        clearcoatRoughness: isJewel ? 0.06 : 0.36,
      });
      const spineMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(dom.hex), roughness: 0.55, metalness: 0.06 });
      const backMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(domFromHue(seedOf(a.title) % 360, 0.24, 0.14).hex), roughness: 0.65, metalness: 0.05 });
      const mesh = new THREE.Mesh(boxGeo, [spineMat, spineMat, edgeMat, edgeMat, frontMat, backMat]);
      mesh.userData.idx = i;

      const rim = new THREE.Mesh(jewelRimGeo, silverRimMat);
      rim.position.set(-W / 2 - 0.025, 0, 0);
      rim.visible = isJewel;

      const reflMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(dom.hex),
        alphaMap: reflAlphaTex,
        transparent: true,
        opacity: 0.18,
        depthWrite: false,
      });
      const refl = new THREE.Mesh(reflGeo, reflMat);
      refl.scale.y = -1;
      refl.position.set(0, -H - 0.09, 0);

      const group = new THREE.Group();
      group.add(mesh);
      group.add(rim);
      group.add(refl);
      scene.add(group);
      items.push({
        group, mesh, rim, refl, reflMat, frontMat, spineMat, backMat,
        frontTex: null, spineTex: null, album: a, dom, img: null,
        hasCover: false, tried: false, loading: false, lastUsed: 0,
      });
    }
    targetPos = Math.min(Math.max(0, targetPos), Math.max(0, albums.length - 1));
    curPos = targetPos;
    lastCenterIdx = -1;
    updateCaption();
    scrubEl.max = String(Math.max(0, albums.length - 1));
    scrubEl.value = String(Math.round(targetPos));
    idxAllEl.textContent = String(albums.length).padStart(2, '0');
  }

  function applyFilterAndSort() {
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? rawAlbums.filter(a => (a.title || '').toLowerCase().includes(q) || (a.artist || '').toLowerCase().includes(q))
      : rawAlbums.slice();
    albums = sortAlbums(filtered, prefs.sort);
    buildMeshes();
    if (albums.length === 0) {
      loadEl.classList.add('interactive');
      if (q) {
        loadEl.innerHTML = `未找到匹配 “${q.replace(/[<>&]/g, '')}” 的专辑`;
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
      capTitleEl.textContent = '';
      capMetaEl.textContent = '';
    } else {
      loadEl.classList.remove('interactive');
      loadEl.textContent = '';
    }
  }

  async function loadSource() {
    const myGen = ++loadGen;
    loadEl.classList.remove('interactive');
    loadEl.textContent = `正在载入${sourceLabelMap[prefs.source] || ''}专辑…`;
    const bridge = window.__foliaAlbumWallData;
    let next = [];
    try {
      if (prefs.source === 'queue') {
        next = buildQueueAlbums(folium);
      } else if (prefs.source === 'local') {
        next = bridge ? await bridge.getLocalAlbums() : buildQueueAlbums(folium);
      } else if (prefs.source === 'navidrome') {
        if (!bridge) {
          showToast('当前宿主未开启 Navidrome 数据桥');
        } else {
          const info = bridge.getAvailableSources();
          if (!info.navidrome) showToast('请先在设置中启用并连接 Navidrome');
          else next = await bridge.getNavidromeAlbums();
        }
      } else if (prefs.source === 'playlists') {
        next = bridge ? await bridge.getPlaylistAlbums() : buildQueueAlbums(folium);
      }
    } catch (e) {
      folium.log.warn('album-wall-ultra loadSource err', String(e));
      next = [];
    }
    if (disposed || myGen !== loadGen) return;
    rawAlbums = Array.isArray(next) ? next : [];
    applyFilterAndSort();
    pumpCovers();
  }

  function evictLruIfNeeded(center) {
    if (gpuTexCount <= MAX_GPU_TEXTURES) return;
    const candidates = items
      .map((it, i) => ({ it, i, dist: Math.abs(i - center) }))
      .filter(x => x.it.hasCover && x.i !== detailIdx && x.dist > 8)
      .sort((a, b) => (a.it.lastUsed - b.it.lastUsed) || (b.dist - a.dist));
    while (gpuTexCount > MAX_GPU_TEXTURES - 6 && candidates.length) {
      disposeItemGpu(candidates.shift().it);
    }
  }

  function requestCoverFor(idx) {
    const it = items[idx];
    if (!it || it.hasCover || it.loading || it.tried || loadingCovers >= 4) return;
    it.loading = true;
    it.tried = true;
    loadingCovers++;
    (async () => {
      const url = await resolveAlbumCoverUrl(folium, it.album);
      let img = url ? await fetchImage(url) : null;
      if (!img) {
        const ph = makeEditorialPlaceholder(it.album.title, it.album.artist);
        if (ph) img = await fetchImage(ph);
      }
      if (disposed || !items[idx] || items[idx] !== it) return;
      it.loading = false;
      if (img) {
        const dom = extractDominant(img, it.album.title);
        it.dom = dom;
        it.img = img;
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        try { tex.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy() || 1, 8); } catch {}
        tex.needsUpdate = true;
        it.frontTex = tex;
        it.frontMat.map = tex;
        it.frontMat.color.set(0xffffff);
        it.frontMat.needsUpdate = true;
        it.spineTex = createSpineTexture(THREE, renderer, it.album.artist, it.album.title, dom, prefs.material === 'jewel');
        it.spineMat.map = it.spineTex;
        it.spineMat.color.set(0xffffff);
        it.spineMat.needsUpdate = true;
        it.reflMat.map = tex;
        it.reflMat.color.set(0xffffff);
        it.reflMat.needsUpdate = true;
        it.hasCover = true;
        it.lastUsed = frameCount;
        gpuTexCount++;
        if (Math.round(targetPos) === idx) activeDom = dom;
        if (detailIdx === idx && vImgEl) {
          vImgEl.src = img.src;
          setVinylDom(dom);
        }
        evictLruIfNeeded(Math.round(curPos));
      }
    })().finally(() => {
      loadingCovers = Math.max(0, loadingCovers - 1);
    });
  }

  function pumpCovers() {
    if (!items.length || loadingCovers >= 4) return;
    const c = Math.max(0, Math.min(items.length - 1, Math.round(curPos)));
    const order = [];
    for (let d = 0; d <= 16 && order.length < 24; d++) {
      if (c + d < items.length) order.push(c + d);
      if (d > 0 && c - d >= 0) order.push(c - d);
    }
    for (const idx of order) {
      if (loadingCovers >= 4) break;
      if (!items[idx].hasCover && !items[idx].loading && !items[idx].tried) requestCoverFor(idx);
    }
  }

  function updateCaption() {
    const n = albums.length;
    if (!n) return;
    const idx = Math.max(0, Math.min(n - 1, Math.round(targetPos)));
    const a = albums[idx];
    capTitleEl.textContent = a.title || '未知专辑';
    const parts = [a.artist];
    if (a.year > 0) parts.push(String(a.year));
    if (a.songCount > 0) parts.push(`${a.songCount} 首`);
    capMetaEl.textContent = parts.filter(Boolean).join('  ·  ');
    idxCurEl.textContent = String(idx + 1).padStart(2, '0');
    if (items[idx] && items[idx].dom) activeDom = items[idx].dom;
    if (document.activeElement !== scrubEl) scrubEl.value = String(idx);
  }

  function setVinylDom(dom) {
    vinylStageEl.style.setProperty('--vr', String(dom.r));
    vinylStageEl.style.setProperty('--vg', String(dom.g));
    vinylStageEl.style.setProperty('--vb', String(dom.b));
  }

  function fitViewport() {
    const w = Math.max(1, root.clientWidth || 1);
    const h = Math.max(1, root.clientHeight || 1);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }
  fitViewport();
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(fitViewport) : null;
  if (ro) { ro.observe(root); cleanups.push(() => ro.disconnect()); }

  // ---------- 5-Layout Pure Target Pose Solver ----------
  function targetPoseFor(idx, center) {
    const off = idx - center;
    const absOff = Math.abs(off);
    const sgn = off >= 0 ? 1 : -1;
    const lay = prefs.layout;
    if (lay === 'coverflow') {
      if (absOff < 0.99) {
        const t = absOff;
        return {
          x: off * 2.35,
          y: 0.08 * (1 - t),
          z: 1.55 * (1 - t) - 0.55 * t,
          rx: 0,
          ry: -sgn * 1.12 * t,
          rz: 0,
          s: 1.14 - 0.16 * t,
          reflOpacity: 0.25 * (1 - t * 0.4),
        };
      }
      return {
        x: sgn * (2.35 + (absOff - 1) * 0.68),
        y: 0,
        z: -0.55 - (absOff - 1) * 0.16,
        rx: 0,
        ry: -sgn * 1.12,
        rz: 0,
        s: 0.98,
        reflOpacity: Math.max(0.04, 0.22 - absOff * 0.025),
      };
    }
    if (lay === 'crate') {
      const lift = Math.max(0, 1 - absOff * 1.1);
      return {
        x: off * 0.18,
        y: -0.34 + lift * 1.05 - Math.max(0, off) * 0.03,
        z: 1.5 - off * 0.58 + lift * 0.42,
        rx: -0.22 + lift * 0.12,
        ry: off * 0.04,
        rz: 0,
        s: 1.0 + lift * 0.08,
        reflOpacity: lift * 0.18,
      };
    }
    if (lay === 'helix') {
      const ang = off * 0.48;
      const rad = 6.2;
      return {
        x: Math.sin(ang) * rad,
        y: off * 0.54,
        z: Math.cos(ang) * rad - rad + 1.2,
        rx: 0,
        ry: ang * 0.92,
        rz: 0,
        s: absOff < 1 ? 1.08 - absOff * 0.1 : 0.96,
        reflOpacity: 0,
      };
    }
    if (lay === 'wall') {
      const rows = 3;
      const col = Math.floor(idx / rows) - Math.floor(center / rows);
      const row = (idx % rows) - 1;
      const arcA = col * 0.26;
      const R = 10.6;
      const isHero = absOff < 0.55;
      return {
        x: Math.sin(arcA) * R,
        y: -row * 2.86 + (isHero ? 0.06 : 0),
        z: Math.cos(arcA) * R - R + (isHero ? 1.25 : 0),
        rx: 0,
        ry: -arcA * 0.85,
        rz: 0,
        s: isHero ? 1.05 : 0.88,
        reflOpacity: 0,
      };
    }
    // Default: 'arc' (Museum Arc — spacious classic elegance)
    const ang = off * 0.24;
    const R = 10.2;
    const hero = Math.max(0, 1 - absOff * 1.15);
    return {
      x: Math.sin(ang) * R,
      y: 0.04 + hero * 0.08,
      z: (Math.cos(ang) - 1) * R + hero * 1.15,
      rx: 0,
      ry: -ang * 0.72 + (hero < 0.99 ? -sgn * 0.16 * (1 - hero) : 0),
      rz: 0,
      s: 0.98 + hero * 0.12,
      reflOpacity: Math.max(0.04, 0.26 - absOff * 0.028),
    };
  }

  function cameraTargetFor() {
    const narrow = camera.aspect < 0.85;
    const baseDist = narrow ? 10.6 : 7.8;
    const zMul = Math.max(0.76, Math.min(1.38, zoomFactor));
    if (prefs.layout === 'crate') return { y: 1.48, z: (baseDist + 0.5) * zMul, ly: 0.12 };
    if (prefs.layout === 'helix') return { y: 0.25, z: (baseDist + 1.8) * zMul, ly: 0.0 };
    if (prefs.layout === 'wall') return { y: 0.0, z: (baseDist + 2.6) * zMul, ly: 0.0 };
    if (prefs.layout === 'coverflow') return { y: 0.12, z: (baseDist - 0.15) * zMul, ly: -0.06 };
    return { y: 0.08, z: baseDist * zMul, ly: -0.05 };
  }

  // ---------- Main RAF Loop ----------
  let lastTs = performance.now();
  function tick(ts) {
    if (disposed) return;
    rafId = requestAnimationFrame(tick);
    const dt = Math.min(0.05, Math.max(0.004, (ts - lastTs) / 1000));
    lastTs = ts;
    frameCount++;

    // Audio-reactive envelope follower
    let rawBass = 0, rawMid = 0, rawPower = 0;
    if (prefs.audioReactive) {
      try {
        const audioApi = folium && folium.audio;
        if (audioApi && typeof audioApi.getBands === 'function') {
          const b = audioApi.getBands();
          rawBass = Number(b && b.bass) || 0;
          rawMid = Number(b && b.mid) || 0;
          rawPower = Number(audioApi.getPower && audioApi.getPower()) || 0;
        }
      } catch {}
    }
    const kA = 1 - Math.exp(-dt * 12);
    bassEnv += (rawBass - bassEnv) * kA;
    midEnv += (rawMid - midEnv) * kA;
    powerEnv += (rawPower - powerEnv) * kA;

    const pulse = prefs.audioReactive ? (1 + bassEnv * 0.08) : 1;
    root.style.setProperty('--pulse', pulse.toFixed(3));
    curAmbRgb[0] += (activeDom.r - curAmbRgb[0]) * Math.min(1, dt * 4);
    curAmbRgb[1] += (activeDom.g - curAmbRgb[1]) * Math.min(1, dt * 4);
    curAmbRgb[2] += (activeDom.b - curAmbRgb[2]) * Math.min(1, dt * 4);
    root.style.setProperty('--ar', String(Math.round(curAmbRgb[0])));
    root.style.setProperty('--ag', String(Math.round(curAmbRgb[1])));
    root.style.setProperty('--ab', String(Math.round(curAmbRgb[2])));
    rimLight.color.setRGB(curAmbRgb[0] / 255, curAmbRgb[1] / 255, curAmbRgb[2] / 255);
    rimLight.intensity = 1.65 + bassEnv * 1.45 + midEnv * 0.5;

    // Inertia & snap
    if (!dragging && albums.length > 0) {
      if (Math.abs(velPos) > 0.002) {
        targetPos += velPos * dt * 60;
        velPos *= Math.pow(0.88, dt * 60);
      }
      const clamped = Math.max(0, Math.min(albums.length - 1, targetPos));
      if (clamped !== targetPos) {
        targetPos += (clamped - targetPos) * 0.22;
        velPos *= 0.5;
      }
      const snap = Math.round(Math.max(0, Math.min(albums.length - 1, targetPos)));
      if (Math.abs(velPos) < 0.03) targetPos += (snap - targetPos) * Math.min(1, dt * 8);
    }
    curPos += (targetPos - curPos) * Math.min(1, dt * 11);

    const centerIdx = albums.length ? Math.max(0, Math.min(albums.length - 1, Math.round(curPos))) : -1;
    if (centerIdx !== lastCenterIdx && centerIdx >= 0) {
      if (lastCenterIdx >= 0) triggerHaptic(prefs.haptics, 5);
      lastCenterIdx = centerIdx;
      updateCaption();
      pumpCovers();
    }

    // Camera morph
    const ct = cameraTargetFor();
    camera.position.y += (ct.y - camera.position.y) * Math.min(1, dt * 6);
    camera.position.z += (ct.z - camera.position.z) * Math.min(1, dt * 6);
    camera.lookAt(0, ct.ly, 0);

    const showFloor = prefs.reflectiveFloor && (prefs.layout === 'arc' || prefs.layout === 'coverflow' || prefs.layout === 'crate');
    floorMesh.visible = showFloor;
    heroShadow.visible = showFloor && albums.length > 0;

    // Animate visible albums (with distance culling)
    const cullWindow = prefs.layout === 'wall' ? 27 : 16;
    const damp = Math.min(1, dt * 9.5);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const vis = Math.abs(i - curPos) <= cullWindow;
      it.group.visible = vis;
      if (!vis) continue;
      it.lastUsed = frameCount;
      const p = targetPoseFor(i, curPos);
      const zBreath = (prefs.audioReactive && i === centerIdx) ? bassEnv * 0.14 : 0;
      it.group.position.x += (p.x - it.group.position.x) * damp;
      it.group.position.y += (p.y - it.group.position.y) * damp;
      it.group.position.z += ((p.z + zBreath) - it.group.position.z) * damp;
      it.group.rotation.x += (p.rx - it.group.rotation.x) * damp;
      it.group.rotation.y += (p.ry - it.group.rotation.y) * damp;
      it.group.rotation.z += (p.rz - it.group.rotation.z) * damp;
      const sc = it.group.scale.x + (p.s - it.group.scale.x) * damp;
      it.group.scale.setScalar(sc);
      it.refl.visible = showFloor && p.reflOpacity > 0.02;
      if (it.refl.visible) it.reflMat.opacity = p.reflOpacity;
    }

    if (detailIdx < 0) renderer.render(scene, camera);
    if (frameCount % 20 === 0) pumpCovers();
    if (detailIdx >= 0 && detailMode === 'inspect') renderInspect(dt);
  }
  rafId = requestAnimationFrame(tick);

  // ---------- Pointer Drag, Click, Wheel & Pinch ----------
  let dragging = false;
  let dragX = 0, dragStartX = 0, dragStartY = 0, lastDx = 0, lastMoveTs = 0;
  const activePtrs = new Map();
  let lastPinchDist = 0;
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();

  function hitAlbumIndex(ev) {
    const rect = renderer.domElement.getBoundingClientRect();
    pointerNdc.x = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    pointerNdc.y = -((ev.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, camera);
    const meshes = items.filter(it => it.group.visible).map(it => it.mesh);
    const hits = raycaster.intersectObjects(meshes, false);
    return hits.length ? hits[0].object.userData.idx : -1;
  }

  renderer.domElement.addEventListener('pointerdown', (e) => {
    popoverEl.classList.remove('awu-open');
    activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePtrs.size === 2) {
      const [a, b] = [...activePtrs.values()];
      lastPinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      dragging = false;
      return;
    }
    dragging = true;
    dragX = dragStartX = e.clientX;
    dragStartY = e.clientY;
    lastDx = 0;
    lastMoveTs = performance.now();
    velPos = 0;
    try { renderer.domElement.setPointerCapture(e.pointerId); } catch {}
  });

  renderer.domElement.addEventListener('pointermove', (e) => {
    if (!activePtrs.has(e.pointerId)) return;
    activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePtrs.size === 2) {
      const [a, b] = [...activePtrs.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (lastPinchDist > 0) {
        zoomFactor = Math.max(0.76, Math.min(1.38, zoomFactor * (lastPinchDist / Math.max(1, d))));
      }
      lastPinchDist = d;
      return;
    }
    if (!dragging) return;
    const dx = e.clientX - dragX;
    dragX = e.clientX;
    const now = performance.now();
    const scale = prefs.layout === 'wall' ? 0.015 : (prefs.layout === 'coverflow' ? 0.0095 : 0.0075);
    targetPos -= dx * scale;
    targetPos = Math.max(-0.4, Math.min(Math.max(0, albums.length - 0.6), targetPos));
    lastDx = -dx * scale * (16 / Math.max(6, now - lastMoveTs));
    lastMoveTs = now;
  });

  const endPtr = (e) => {
    activePtrs.delete(e.pointerId);
    if (activePtrs.size < 2) lastPinchDist = 0;
    if (!dragging) return;
    dragging = false;
    try { renderer.domElement.releasePointerCapture(e.pointerId); } catch {}
    const moved = Math.hypot(e.clientX - dragStartX, e.clientY - dragStartY);
    if (moved < 8 && albums.length > 0) {
      const hit = hitAlbumIndex(e);
      if (hit >= 0) {
        if (Math.round(targetPos) === hit) openDetail(hit);
        else { targetPos = hit; triggerHaptic(prefs.haptics, 5); }
      }
    } else {
      velPos = Math.max(-0.7, Math.min(0.7, lastDx * 0.65));
    }
  };
  renderer.domElement.addEventListener('pointerup', endPtr);
  renderer.domElement.addEventListener('pointercancel', endPtr);

  renderer.domElement.addEventListener('wheel', (e) => {
    if (!albums.length) return;
    e.preventDefault();
    if (e.ctrlKey) {
      zoomFactor = Math.max(0.76, Math.min(1.38, zoomFactor + e.deltaY * 0.0012));
      return;
    }
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    targetPos = Math.max(0, Math.min(albums.length - 1, targetPos + delta * 0.0042));
  }, { passive: false });

  // Scrubber
  scrubEl.addEventListener('input', () => {
    const idx = Number(scrubEl.value) || 0;
    targetPos = Math.max(0, Math.min(albums.length - 1, idx));
    const a = albums[idx];
    if (a) {
      scrubTipEl.textContent = `${String(idx + 1).padStart(2, '0')} · ${a.title}${a.artist ? ` — ${a.artist}` : ''}`;
      scrubTipEl.classList.add('show');
    }
  });
  const hideScrubTip = () => scrubTipEl.classList.remove('show');
  scrubEl.addEventListener('pointerup', hideScrubTip);
  scrubEl.addEventListener('change', hideScrubTip);

  // ---------- 360° Inspect Viewport (Jewel Case Lid + Spinning Holographic CD + Back Tracklist) ----------
  let insRenderer = null, insScene = null, insCamera = null;
  let insPivot = null, insLidPivot = null, insCdMesh = null;
  let insYaw = -0.25, insPitch = 0.08, insTargetYaw = -0.25, insTargetPitch = 0.08;
  let insLidOpen = false, insLidAngle = 0;
  let insFlipped = false;
  let insDragging = false, insDx = 0, insDy = 0;
  let insOwned = [];

  function clearInspectResources() {
    for (const r of insOwned) { try { r.dispose(); } catch {} }
    insOwned = [];
    if (insScene && insPivot) {
      insScene.remove(insPivot);
      insPivot = null; insLidPivot = null; insCdMesh = null;
    }
  }

  function ensureInspectRenderer() {
    if (insRenderer) return true;
    try {
      insRenderer = new THREE.WebGLRenderer({ canvas: inspectCanvas, antialias: true, alpha: true });
      insRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      insRenderer.outputColorSpace = THREE.SRGBColorSpace;
      insRenderer.toneMapping = THREE.ACESFilmicToneMapping;
      insRenderer.toneMappingExposure = 1.15;
      insScene = new THREE.Scene();
      insCamera = new THREE.PerspectiveCamera(34, 1, 0.1, 40);
      insCamera.position.set(0, 0.1, 6.2);
      insScene.add(new THREE.AmbientLight(0xffffff, 1.0));
      const k = new THREE.DirectionalLight(0xffffff, 2.2); k.position.set(3, 5, 6); insScene.add(k);
      const f = new THREE.DirectionalLight(0xaad0ff, 1.1); f.position.set(-4, -2, 4); insScene.add(f);
      const r = new THREE.PointLight(0xffffff, 1.4, 18); r.position.set(0, 2, -4); insScene.add(r);
      inspectDispose = () => {
        clearInspectResources();
        try { insRenderer.dispose(); } catch {}
        insRenderer = null;
      };
      return true;
    } catch {
      return false;
    }
  }

  function buildInspectAlbum(idx) {
    if (!ensureInspectRenderer()) return;
    clearInspectResources();
    const it = items[idx];
    if (!it) return;
    const S = 2.6, D = 0.22;
    insPivot = new THREE.Group();

    // Back tray + high-DPI printed tracklist liner
    const backTex = createBackCoverTexture(THREE, insRenderer, it.album, it.dom, detailTracks);
    const frontTex = it.frontTex || null;
    const trayGeo = new THREE.BoxGeometry(S, S, D * 0.52);
    const trayBackMat = new THREE.MeshStandardMaterial({ map: backTex, roughness: 0.45, metalness: 0.05 });
    const trayDarkMat = new THREE.MeshStandardMaterial({ color: 0x1a1c22, roughness: 0.36, metalness: 0.35 });
    const tray = new THREE.Mesh(trayGeo, [trayDarkMat, trayDarkMat, trayDarkMat, trayDarkMat, trayDarkMat, trayBackMat]);
    tray.position.z = -D * 0.24;
    insPivot.add(tray);

    // Spinning holographic CD inside the tray
    const cdTex = createCdDiscTexture(THREE, it.album, it.dom);
    const cdGeo = new THREE.RingGeometry(0.18, 1.18, 64);
    const cdMat = new THREE.MeshStandardMaterial({
      map: cdTex, roughness: 0.14, metalness: 0.88, side: THREE.DoubleSide, transparent: true,
    });
    insCdMesh = new THREE.Mesh(cdGeo, cdMat);
    insCdMesh.position.set(0.02, 0, D * 0.05);
    insPivot.add(insCdMesh);

    // Hinged polycarbonate front lid + cover booklet
    insLidPivot = new THREE.Group();
    insLidPivot.position.set(-S / 2, 0, D * 0.08);
    const lidGeo = new THREE.BoxGeometry(S, S, 0.045);
    const lidFrontMat = new THREE.MeshPhysicalMaterial({
      map: frontTex,
      color: frontTex ? 0xffffff : new THREE.Color(it.dom.hex),
      roughness: 0.08,
      metalness: 0.04,
      clearcoat: 1.0,
      clearcoatRoughness: 0.04,
      transparent: true,
      opacity: 0.96,
    });
    const lidGlassMat = new THREE.MeshPhysicalMaterial({
      color: 0xe8edf5,
      roughness: 0.05,
      metalness: 0.1,
      transparent: true,
      opacity: 0.28,
      clearcoat: 1.0,
    });
    const lidMesh = new THREE.Mesh(lidGeo, [lidGlassMat, lidGlassMat, lidGlassMat, lidGlassMat, lidFrontMat, lidGlassMat]);
    lidMesh.position.set(S / 2, 0, 0.022);
    insLidPivot.add(lidMesh);
    insPivot.add(insLidPivot);

    insScene.add(insPivot);
    insOwned.push(backTex, cdTex, trayGeo, trayBackMat, trayDarkMat, cdGeo, cdMat, lidGeo, lidFrontMat, lidGlassMat);
    insLidOpen = false; insLidAngle = 0; insFlipped = false;
    insTargetYaw = -0.25; insTargetPitch = 0.08;
    $('#awu-ins-lid').textContent = '开盖看 CD';
    $('#awu-ins-flip').textContent = '翻转背面';
  }

  function renderInspect(dt) {
    if (!insRenderer || !insPivot) return;
    const w = Math.max(1, inspectCanvas.clientWidth || 1);
    const h = Math.max(1, inspectCanvas.clientHeight || 1);
    if (inspectCanvas.width !== Math.round(w * insRenderer.getPixelRatio()) || inspectCanvas.height !== Math.round(h * insRenderer.getPixelRatio())) {
      insCamera.aspect = w / h;
      insCamera.updateProjectionMatrix();
      insRenderer.setSize(w, h, false);
    }
    insYaw += (insTargetYaw - insYaw) * Math.min(1, dt * 8);
    insPitch += (insTargetPitch - insPitch) * Math.min(1, dt * 8);
    insPivot.rotation.set(insPitch, insYaw, 0);
    const wantLid = insLidOpen ? -2.05 : 0;
    insLidAngle += (wantLid - insLidAngle) * Math.min(1, dt * 7);
    if (insLidPivot) insLidPivot.rotation.y = insLidAngle;
    if (insCdMesh && readIsPlaying()) insCdMesh.rotation.z -= dt * 1.15;
    insRenderer.render(insScene, insCamera);
  }

  inspectCanvas.addEventListener('pointerdown', (e) => {
    insDragging = true; insDx = e.clientX; insDy = e.clientY;
    try { inspectCanvas.setPointerCapture(e.pointerId); } catch {}
  });
  inspectCanvas.addEventListener('pointermove', (e) => {
    if (!insDragging) return;
    insTargetYaw += (e.clientX - insDx) * 0.011;
    insTargetPitch = Math.max(-0.85, Math.min(0.85, insTargetPitch + (e.clientY - insDy) * 0.009));
    insDx = e.clientX; insDy = e.clientY;
  });
  const endIns = (e) => { insDragging = false; try { inspectCanvas.releasePointerCapture(e.pointerId); } catch {} };
  inspectCanvas.addEventListener('pointerup', endIns);
  inspectCanvas.addEventListener('pointercancel', endIns);

  $('#awu-ins-lid').addEventListener('click', () => {
    insLidOpen = !insLidOpen;
    if (insLidOpen && insFlipped) { insFlipped = false; insTargetYaw = 0.25; $('#awu-ins-flip').textContent = '翻转背面'; }
    $('#awu-ins-lid').textContent = insLidOpen ? '合上宝石盒' : '开盖看 CD';
    triggerHaptic(prefs.haptics, 6);
  });
  $('#awu-ins-flip').addEventListener('click', () => {
    insFlipped = !insFlipped;
    if (insFlipped && insLidOpen) { insLidOpen = false; $('#awu-ins-lid').textContent = '开盖看 CD'; }
    insTargetYaw = insFlipped ? Math.PI - 0.16 : -0.25;
    $('#awu-ins-flip').textContent = insFlipped ? '翻回正面' : '翻转背面';
    triggerHaptic(prefs.haptics, 6);
  });
  $('#awu-ins-reset').addEventListener('click', () => {
    insFlipped = false; insLidOpen = false; insTargetYaw = -0.25; insTargetPitch = 0.08;
    $('#awu-ins-lid').textContent = '开盖看 CD';
    $('#awu-ins-flip').textContent = '翻转背面';
  });

  // ---------- Detail Stage & Draggable Tonearm ----------
  function readIsPlaying() {
    try {
      const st = folium.playback && folium.playback.getState && folium.playback.getState();
      return st && (st.state === 'playing' || st.state === 'buffering');
    } catch { return false; }
  }

  let armDeg = -22; // -22 = raised off disc, 2 = lowered onto disc
  let armDragging = false;
  let armStartX = 0, armStartDeg = 0;

  function syncArmVisual(playing) {
    if (armDragging) return;
    armDeg = playing ? 2 : -22;
    armEl.style.transform = `rotate(${armDeg}deg)`;
    vinylStageEl.classList.toggle('paused', !playing);
  }

  armEl.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    armDragging = true;
    armStartX = e.clientX;
    armStartDeg = armDeg;
    armEl.classList.add('dragging');
    try { armEl.setPointerCapture(e.pointerId); } catch {}
  });
  armEl.addEventListener('pointermove', (e) => {
    if (!armDragging) return;
    const dx = e.clientX - armStartX;
    armDeg = Math.max(-28, Math.min(12, armStartDeg - dx * 0.25));
    armEl.style.transform = `rotate(${armDeg}deg)`;
  });
  const endArm = (e) => {
    if (!armDragging) return;
    armDragging = false;
    armEl.classList.remove('dragging');
    try { armEl.releasePointerCapture(e.pointerId); } catch {}
    const onDisc = armDeg >= -8;
    syncArmVisual(onDisc);
    if (onDisc) {
      if (!readIsPlaying()) {
        if (detailTracks.length > 0 && prefs.source !== 'queue') playTrackAt(0, false);
        else try { folium.playback.play(); } catch {}
      }
    } else {
      try { folium.playback.pause(); } catch {}
    }
    triggerHaptic(prefs.haptics, 8);
  };
  armEl.addEventListener('pointerup', endArm);
  armEl.addEventListener('pointercancel', endArm);

  function setDetailMode(m) {
    detailMode = m;
    $('#awu-mode-vinyl').classList.toggle('active', m === 'vinyl');
    $('#awu-mode-inspect').classList.toggle('active', m === 'inspect');
    vinylStageEl.style.display = m === 'vinyl' ? 'flex' : 'none';
    inspectWrapEl.classList.toggle('awu-open', m === 'inspect');
    if (m === 'inspect' && detailIdx >= 0) buildInspectAlbum(detailIdx);
  }
  $('#awu-mode-vinyl').addEventListener('click', () => setDetailMode('vinyl'));
  $('#awu-mode-inspect').addEventListener('click', () => setDetailMode('inspect'));
  $('#awu-v-disc-wrap').addEventListener('click', () => vinylStageEl.classList.toggle('out'));

  function renderTrackRows() {
    tracksEl.innerHTML = '';
    if (!detailTracks.length) {
      tracksEl.innerHTML = '<div style="padding:18px 6px;font-size:12px;opacity:.5">暂无曲目信息</div>';
      return;
    }
    const curSong = (() => {
      try { const st = folium.playback.getState(); return st && st.song; } catch { return null; }
    })();
    const curTitle = curSong ? textOf(curSong.title || curSong.name) : '';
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
      vinylStageEl.classList.add('out');
      syncArmVisual(true);
      setTimeout(renderTrackRows, 260);
    } catch (err) {
      pStatusEl.textContent = `播放失败：${String((err && err.message) || err)}`;
    }
  }

  async function openDetail(idx) {
    const it = items[idx];
    if (!it) return;
    detailIdx = idx;
    const a = it.album;
    pNameEl.textContent = a.title || '未知专辑';
    pMetaEl.textContent = [a.artist, a.year > 0 ? String(a.year) : '', sourceLabelMap[a.source] || a.source].filter(Boolean).join('  ·  ');
    pStatusEl.textContent = '';
    vLblEl.textContent = a.title || '';
    vImgEl.src = it.img ? it.img.src : (a.cover || '');
    setVinylDom(it.dom);
    vinylStageEl.classList.remove('out');
    detailTracks = Array.isArray(a.tracks) ? a.tracks.slice() : [];
    renderTrackRows();
    pageEl.classList.add('awu-open');
    setDetailMode('vinyl');
    syncArmVisual(readIsPlaying());
    setTimeout(() => { if (detailIdx === idx) vinylStageEl.classList.add('out'); }, 180);

    if (!detailTracks.length && a.source === 'navidrome' && window.__foliaAlbumWallData) {
      pStatusEl.textContent = '正在读取专辑曲目…';
      try {
        const fetched = await window.__foliaAlbumWallData.getNavidromeAlbumTracks(a.albumId || a.key.replace(/^nd:/, ''));
        if (detailIdx === idx) {
          detailTracks = fetched || [];
          a.tracks = detailTracks;
          pStatusEl.textContent = '';
          renderTrackRows();
          if (detailMode === 'inspect') buildInspectAlbum(idx);
        }
      } catch {
        if (detailIdx === idx) pStatusEl.textContent = '读取曲目失败';
      }
    }
  }

  function closeDetail() {
    if (detailIdx < 0) return;
    detailIdx = -1;
    pageEl.classList.remove('awu-open');
    vinylStageEl.classList.remove('out');
    clearInspectResources();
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

  // Sync tonearm with Folia host playback state
  try {
    const unsub = folium.events && folium.events.on && folium.events.on('playback.stateChanged', () => {
      if (detailIdx >= 0) { syncArmVisual(readIsPlaying()); renderTrackRows(); }
    });
    if (typeof unsub === 'function') cleanups.push(unsub);
  } catch {}
  const statePoller = setInterval(() => {
    if (detailIdx >= 0 && !armDragging) syncArmVisual(readIsPlaying());
  }, 900);
  cleanups.push(() => clearInterval(statePoller));

  // ---------- Controls & Keyboard / Side-Swipe Back ----------
  root.querySelectorAll('[data-layout]').forEach(btn => {
    btn.addEventListener('click', () => {
      prefs.layout = btn.dataset.layout;
      savePrefs(prefs);
      syncUiControls();
      triggerHaptic(prefs.haptics, 6);
    });
  });
  root.querySelectorAll('[data-src]').forEach(btn => {
    btn.addEventListener('click', () => {
      prefs.source = btn.dataset.src;
      savePrefs(prefs);
      syncUiControls();
      popoverEl.classList.remove('awu-open');
      loadSource();
    });
  });
  root.querySelectorAll('[data-sort]').forEach(btn => {
    btn.addEventListener('click', () => {
      prefs.sort = btn.dataset.sort;
      savePrefs(prefs);
      syncUiControls();
      applyFilterAndSort();
      pumpCovers();
    });
  });
  root.querySelectorAll('[data-mat]').forEach(btn => {
    btn.addEventListener('click', () => {
      prefs.material = btn.dataset.mat;
      savePrefs(prefs);
      syncUiControls();
      applyMaterialStyle();
    });
  });
  root.querySelectorAll('[data-toggle]').forEach(row => {
    row.addEventListener('click', () => {
      const k = row.dataset.toggle;
      prefs[k] = !prefs[k];
      savePrefs(prefs);
      syncUiControls();
    });
  });

  $('#awu-prev').addEventListener('click', () => {
    if (!albums.length) return;
    targetPos = Math.max(0, Math.round(targetPos) - 1);
  });
  $('#awu-next').addEventListener('click', () => {
    if (!albums.length) return;
    targetPos = Math.min(albums.length - 1, Math.round(targetPos) + 1);
  });
  capEl.addEventListener('click', () => {
    if (albums.length) openDetail(Math.max(0, Math.min(albums.length - 1, Math.round(targetPos))));
  });
  $('#awu-btn-rand').addEventListener('click', () => {
    if (albums.length < 2) return;
    const cur = Math.round(targetPos);
    let next = Math.floor(Math.random() * albums.length);
    if (next === cur) next = (next + 1) % albums.length;
    targetPos = next;
    triggerHaptic(prefs.haptics, 8);
    showToast(`漫游至《${albums[next].title}》`);
  });
  $('#awu-btn-cfg').addEventListener('click', (e) => {
    e.stopPropagation();
    searchBarEl.classList.remove('awu-open');
    popoverEl.classList.toggle('awu-open');
  });
  $('#awu-btn-search').addEventListener('click', (e) => {
    e.stopPropagation();
    popoverEl.classList.remove('awu-open');
    searchBarEl.classList.toggle('awu-open');
    if (searchBarEl.classList.contains('awu-open')) setTimeout(() => searchInputEl.focus(), 40);
  });
  searchInputEl.addEventListener('input', () => {
    searchQuery = searchInputEl.value || '';
    applyFilterAndSort();
    pumpCovers();
  });
  $('#awu-search-clear').addEventListener('click', () => {
    searchInputEl.value = '';
    searchQuery = '';
    searchBarEl.classList.remove('awu-open');
    applyFilterAndSort();
    pumpCovers();
  });

  function toggleFullscreen() {
    const fs = !root.classList.contains('awu-fs');
    root.classList.toggle('awu-fs', fs);
    $('#awu-btn-fs').classList.toggle('on', fs);
    fitViewport();
  }
  $('#awu-btn-fs').addEventListener('click', toggleFullscreen);

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      if (popoverEl.classList.contains('awu-open')) {
        popoverEl.classList.remove('awu-open');
        e.preventDefault(); e.stopPropagation(); return;
      }
      if (searchBarEl.classList.contains('awu-open')) {
        searchBarEl.classList.remove('awu-open');
        e.preventDefault(); e.stopPropagation(); return;
      }
      if (detailIdx >= 0) {
        closeDetail();
        e.preventDefault(); e.stopPropagation(); return;
      }
      if (root.classList.contains('awu-fs')) {
        toggleFullscreen();
        e.preventDefault(); e.stopPropagation(); return;
      }
      return; // let Folium hostBack step out of the home tab cleanly!
    }
    if (e.key === 'F3') { e.preventDefault(); toggleFullscreen(); return; }
    if (detailIdx >= 0 || document.activeElement === searchInputEl || !albums.length) return;
    if (e.key === 'ArrowLeft') { targetPos = Math.max(0, Math.round(targetPos) - 1); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { targetPos = Math.min(albums.length - 1, Math.round(targetPos) + 1); e.preventDefault(); }
    else if (e.key === 'Enter') { openDetail(Math.max(0, Math.min(albums.length - 1, Math.round(targetPos)))); e.preventDefault(); }
  };
  root.addEventListener('keydown', onKeyDown);

  cleanups.push(() => {
    clearMeshes();
    try { reflAlphaTex.dispose(); floorGlowTex.dispose(); shadowDiscTex.dispose(); } catch {}
    try { boxGeo.dispose(); reflGeo.dispose(); jewelRimGeo.dispose(); floorGeo.dispose(); shadowGeo.dispose(); } catch {}
    try { floorMat.dispose(); shadowMat.dispose(); edgeMat.dispose(); silverRimMat.dispose(); } catch {}
    try { renderer.dispose(); } catch {}
  });

  await loadSource();
  return disposeAll;
}
