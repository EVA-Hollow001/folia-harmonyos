// Official transparent-window / native-blur passthrough for HarmonyOS.
// Removes the old handmade glass hijack so `enable_player_page_native_blur` and
// `transparent_player_background` behave with upstream Win/Mac semantics.
'use strict';

const { app, BrowserWindow } = require('electron');

const SETTING_KEY = 'enable_player_page_native_blur';
const log = (...a) => console.info('[ohos-blur]', ...a);

function getStore() {
  const StoreMod = require('electron-store');
  const Store = StoreMod.default || StoreMod;
  return new Store({ projectName: 'Folia' });
}

function isNativeBlurOn() {
  try {
    return getStore().get(SETTING_KEY) === true;
  } catch (e) {
    return false;
  }
}

function isTransparentBgOn() {
  try {
    return getStore().get('transparent_player_background') === true;
  } catch (e) {
    return false;
  }
}

function cleanupLegacyGlassJs() {
  return `(function(){
    try {
      document.querySelectorAll('#ohos-handmade-glass, #ohos-glass-cover-layer, #ohos-immersive-glass-fx, #test-glass-z6, #ohos-immersive-glow-layer, [data-ohos-glass-img]').forEach(function(e){ e.remove(); });
      document.querySelectorAll('[data-ohos-styled="1"]').forEach(function(el){
        var o = el.getAttribute('data-ohos-orig-style');
        if (o !== null) { if (o) el.setAttribute('style', o); else el.removeAttribute('style'); }
        el.removeAttribute('data-ohos-orig-style');
        el.removeAttribute('data-ohos-styled');
      });
      document.querySelectorAll('[data-ohos-light-bg]').forEach(function(e){ e.removeAttribute('data-ohos-light-bg'); });
      window.__FOLIA_HAND_GLASS_ACTIVE__ = false;
      return true;
    } catch (e) { return false; }
  })()`;
}

function buildSplashHoldJs() {
  return `(function(){
    if (window.__ohosSplashGuardInstalled) return true;
    var sp = document.getElementById('app-splash');
    if (!sp) return false;
    window.__ohosSplashGuardInstalled = true;
    var allowClose = false;

    var origRemove = sp.remove.bind(sp);
    var origClassAdd = sp.classList.add.bind(sp.classList);
    sp.remove = function() { if (allowClose) origRemove(); };
    try {
      sp.classList.add = function() {
        var args = Array.prototype.slice.call(arguments);
        if (allowClose || args.indexOf('is-hiding') < 0) return origClassAdd.apply(sp.classList, args);
        return undefined;
      };
    } catch (e) {}

    function closeSplash() {
      if (allowClose) return;
      allowClose = true;
      try { document.removeEventListener('animationiteration', onIter, true); } catch (e) {}
      clearTimeout(hardTimer);
      clearTimeout(roundTimer);
      try { sp.remove = origRemove; sp.classList.add = origClassAdd; } catch (e) {}
      sp.style.pointerEvents = 'none';
      origClassAdd('is-hiding');
      setTimeout(function() { origRemove(); }, 340);
    }
    function onIter(ev) {
      if (ev && ev.animationName && ev.target && sp.contains(ev.target)) { closeSplash(); }
    }
    document.addEventListener('animationiteration', onIter, true);

    var roundMs = 2800;
    try {
      var anims = sp.getAnimations ? sp.getAnimations({ subtree: true }) : [];
      var best = 0;
      for (var i = 0; i < anims.length; i++) {
        try {
          var timing = anims[i].effect && anims[i].effect.getComputedTiming ? anims[i].effect.getComputedTiming() : null;
          var d = timing ? Number(timing.duration) : 0;
          if (d > 400 && d < 10000 && (!best || d < best)) best = d;
        } catch (e) {}
      }
      if (best > 0) roundMs = best;
    } catch (e) {}
    var roundTimer = setTimeout(closeSplash, Math.max(1000, roundMs));
    var hardTimer = setTimeout(closeSplash, 7000);
    return true;
  })()`;
}

function applyNativeBlur(enabled) {
  const next = Boolean(enabled);
  try { getStore().set(SETTING_KEY, next); } catch (e) {}
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w || w.isDestroyed() || !w.webContents || w.webContents.isDestroyed()) continue;
    const url = w.webContents.getURL();
    if (url.includes('remote=1') || url.includes('perfCheck=1')) continue;
    try { w.setBackgroundColor(next || isTransparentBgOn() ? '#00000000' : '#09090b'); } catch (e) {}
    const syncJs = `(function(){try{localStorage.setItem('enable_player_page_native_blur',${next ? "'true'" : "'false'"});window.dispatchEvent(new Event('ohos-blur-changed'));}catch(e){}})();`;
    w.webContents.executeJavaScript(syncJs + cleanupLegacyGlassJs(), true).catch(() => {});
  }
  log('official native blur setting updated:', next);
  return next;
}

function getBlurState() {
  const on = isNativeBlurOn();
  return { enabled: on, active: on, style: 0, material: 'official', transparentPlayerBg: isTransparentBgOn() };
}

function install() {
  const runHooks = (win) => {
    try {
      if (!win || win.isDestroyed()) return;
      const url = win.webContents.getURL();
      if (!url.includes('index.html') || url.includes('perfCheck=1') || url.includes('remote=1')) return;
      win.webContents.executeJavaScript(cleanupLegacyGlassJs(), true).catch(() => {});
    } catch (e) {}
  };

  app.on('browser-window-created', (_ev, win) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.on('dom-ready', () => runHooks(win));
    win.webContents.on('did-finish-load', () => {
      runHooks(win);
      setTimeout(() => runHooks(win), 1500);
    });
  });

  global.__ohosHandGlassApply = applyNativeBlur;
  global.__ohosNativeBlurApply = applyNativeBlur;
  log('official transparent/native-blur passthrough installed (handmade glass hijack removed)');
}

module.exports = {
  install,
  applyHandGlass: applyNativeBlur,
  applyNativeBlur,
  getGlassState: getBlurState,
  getBlurState,
  getCurrentStyle: () => 0,
};
