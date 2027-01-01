// HarmonyOS cross-device handoff (continuable) bridge.
// Official protocol in CPF-Electron:
//   Source: ArkTS onContinue -> kSaveContinue -> app emits 'continue' with (event, replyFn); reply(jsonString) carries data.
//   Target: launchReason CONTINUATION -> adapter buffers -> app emits 'get-continue-data' with (event, dataJson).
'use strict';

const { app, BrowserWindow } = require('electron');

const log = (...a) => console.info('[OHOS-CONT]', ...a);

// Runs in renderer main world to collect currently playing track & position for handoff.
const COLLECT_JS = `(async function(){
  try {
    const info = { source: 'folia-harmony', ts: Date.now(), title: '', artist: '', coverUrl: '', url: '', positionSec: 0, paused: false, engine: 'web' };
    // 1) HiFi mpv route if active
    if (window.electron && window.electron.hifi && typeof window.electron.hifi.getSnapshot === 'function') {
      try {
        const s = await window.electron.hifi.getSnapshot();
        if (s && (s.status === 'playing' || s.status === 'paused')) {
          info.engine = 'mpv';
          info.positionSec = Number(s.positionSec || 0);
          info.paused = !!s.paused;
          if (s.track) {
            info.title = s.track.title || s.track.name || '';
            info.artist = Array.isArray(s.track.artists) ? s.track.artists.map(a => a.name || a).join('/') : (s.track.artist || '');
          }
        }
      } catch (e) {}
    }
    // 2) Web Audio route (audio elements)
    if (info.engine !== 'mpv') {
      const auds = Array.from(document.querySelectorAll('audio')).filter(a => !a.dataset?.ohosSpectrumTap && a.style.display !== 'none' && Boolean(a.currentSrc || a.src) && !(a.currentSrc || a.src).startsWith('blob:'));
      const active = auds.find(a => !a.paused) || auds[0];
      if (active) {
        info.positionSec = Number(active.currentTime || 0);
        info.paused = !!active.paused;
        const candUrl = active.currentSrc || active.src || '';
        if (/^https?:\/\//i.test(candUrl)) info.url = candUrl;
      }
    }
    // 3) Title / artist / cover from localStorage queue or visible DOM
    try {
      const localKeys = Object.keys(localStorage);
      for (const k of localKeys) {
        const raw = localStorage.getItem(k) || '';
        if (!raw || raw.length < 20 || raw.length > 3000000) continue;
        if (raw.indexOf('cover') === -1 && raw.indexOf('artists') === -1) continue;
        try {
          const obj = JSON.parse(raw);
          const root = obj && obj.state ? obj.state : obj;
          const q = root && (root.playQueue || root.queue || root.queueItems);
          const idx = root && typeof root.currentIndex === 'number' ? root.currentIndex : (root && typeof root.playQueueIndex === 'number' ? root.playQueueIndex : 0);
          if (Array.isArray(q) && q.length > 0) {
            const s = q[Math.min(q.length - 1, Math.max(0, idx))];
            if (s && (s.name || s.title)) {
              info.title = info.title || s.name || s.title;
              if (!info.artist) {
                info.artist = Array.isArray(s.artists) ? s.artists.map(a => (a && a.name) || String(a)).join('/') : (s.artist || '');
              }
              info.coverUrl = info.coverUrl || s.cover || s.coverUrl || s.picUrl || '';
              break;
            }
          }
        } catch (e) {}
      }
    } catch (e) {}
    if (!info.title) {
      const im = Array.from(document.querySelectorAll('img[alt]')).find(i => (i.alt || '').trim().length > 1 && i.getBoundingClientRect().width > 80);
      if (im) { info.title = im.alt; info.coverUrl = im.src || ''; }
    }
    info.coverUrl = info.coverUrl || (Array.from(document.querySelectorAll('img')).find(i => i.getBoundingClientRect().width > 180 && /^https?:/.test(i.src || '')) || {}).src || '';
    return JSON.stringify(info);
  } catch (e) {
    return JSON.stringify({ source: 'folia-harmony', error: String(e) });
  }
})()`;

function findMainContents() {
  const wins = BrowserWindow.getAllWindows();
  for (const w of wins) {
    if (w && !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed()) {
      const u = w.webContents.getURL() || '';
      if (u.includes('index.html') && !u.includes('remote=1') && !u.includes('perfCheck=1')) return w.webContents;
    }
  }
  for (const w of wins) {
    if (w && !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed()) {
      const u = w.webContents.getURL() || '';
      if (!u.includes('remote=1') && !u.includes('perfCheck=1')) return w.webContents;
    }
  }
  return null;
}

let installed = false;
function install() {
  if (installed) return;
  installed = true;

  app.on('continue', (_event, reply) => {
    let replied = false;
    const safeReply = (str) => {
      if (replied) return;
      replied = true;
      try { reply(String(str)); } catch (e) { log('reply threw: ' + String(e)); }
    };
    log('source continue event received, collecting playback state...');
    const wc = findMainContents();
    if (!wc) {
      safeReply(JSON.stringify({ source: 'folia-harmony', ts: Date.now(), empty: true }));
      return;
    }
    const timer = setTimeout(() => safeReply(JSON.stringify({ source: 'folia-harmony', ts: Date.now(), timeout: true })), 1800);
    if (timer && typeof timer.unref === 'function') timer.unref();
    wc.executeJavaScript(COLLECT_JS, true)
      .then((s) => {
        clearTimeout(timer);
        let out = s;
        try {
          const parsed = typeof s === 'string' ? JSON.parse(s) : s;
          if (parsed && parsed.engine === 'mpv' && !parsed.url && global.__ohosLastHifiStreamUrl && global.__ohosLastHifiStreamUrl.url) {
            parsed.url = global.__ohosLastHifiStreamUrl.url;
            out = JSON.stringify(parsed);
          }
        } catch (_) {}
        log('continue payload: ' + String(out).slice(0, 300));
        safeReply(out);
      })
      .catch((e) => { clearTimeout(timer); log('collect failed: ' + String(e)); safeReply(JSON.stringify({ source: 'folia-harmony', error: String(e) })); });
  });

  app.on('get-continue-data', (_event, dataJson) => {
    log('target get-continue-data received, bytes=' + String(dataJson || '').length + ' preview=' + String(dataJson || '').slice(0, 200));
    deliverToRenderer(dataJson);
  });

  log('handoff listeners registered on app (continue / get-continue-data)');
}

function deliverToRenderer(dataJson) {
  let attempts = 0;
  let stopped = false;
  const maxAttempts = 10;
  const tryDeliver = () => {
    if (stopped) return;
    attempts += 1;
    const wc = findMainContents();
    if (!wc) {
      if (attempts < maxAttempts) {
        const t = setTimeout(tryDeliver, 600);
        if (t && typeof t.unref === 'function') t.unref();
      } else {
        log('deliver skipped: no renderer after retries');
      }
      return;
    }
    const js = `(function(){ try { if (typeof window.__foliaOhosHandleContinue === 'function') { window.__foliaOhosHandleContinue(${JSON.stringify(String(dataJson || ''))}); return true; } return false; } catch(e) { return false; } })()`;
    wc.executeJavaScript(js, true)
      .then((ok) => {
        log('renderer handleContinue attempt=' + attempts + ' result=' + ok);
        if (ok) {
          stopped = true;
        } else if (attempts < maxAttempts) {
          const t = setTimeout(tryDeliver, 600);
          if (t && typeof t.unref === 'function') t.unref();
        }
      })
      .catch((e) => {
        log('deliver err: ' + e);
        if (attempts < maxAttempts) {
          const t = setTimeout(tryDeliver, 600);
          if (t && typeof t.unref === 'function') t.unref();
        }
      });
  };
  if (app.isReady()) {
    tryDeliver();
  } else {
    app.whenReady().then(() => {
      const t = setTimeout(tryDeliver, 1200);
      if (t && typeof t.unref === 'function') t.unref();
    });
  }
}

module.exports = { install, deliverToRenderer };
