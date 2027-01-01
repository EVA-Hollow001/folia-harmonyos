// 马良（Maleoon）GPU 渲染层适配补丁：由 ohos-main.cjs 在每个页面 dom-ready 时注入主 world 执行。
// 内容：
//  1) WebGL/WebGL2 getContext 默认 powerPreference: 'high-performance'（不覆盖调用方显式值）
//  2) WebGPU requestAdapter 不包装、透传原参数（不再默认注入 powerPreference: 'high-performance'；
//     原 .catch 回退对 resolve null 无效，且不应改变 Folia 主线程 probeBeatThisGpu 的无参探测语义）
//  3) webglcontextlost 捕获阶段 preventDefault（允许恢复上下文）并记录日志
//  4) 暴露 window.__FOLIA_OHOS_GPU_INFO__() 诊断函数
(() => {
  if (window.__FOLIA_OHOS_GPU_PATCH__) return;
  window.__FOLIA_OHOS_GPU_PATCH__ = true;

  try {
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function patchedGetContext(type, attrs) {
      if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
        const next = Object.assign({}, attrs || {});
        if (next.powerPreference === undefined) next.powerPreference = 'high-performance';
        if (next.failIfMajorPerformanceCaveat === undefined) next.failIfMajorPerformanceCaveat = false;
        return origGetContext.call(this, type, next);
      }
      return origGetContext.call(this, type, attrs);
    };

    window.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      console.warn('[ohos-gpu] webgl context lost -> allow restore');
    }, true);
    window.addEventListener('webglcontextrestored', () => {
      console.info('[ohos-gpu] webgl context restored');
    }, true);

    // WebGPU navigator.gpu.requestAdapter 保持原生透传，不覆盖 powerPreference。

    window.__FOLIA_OHOS_GPU_INFO__ = () => {
      const out = { platform: 'harmony', webgpu: Boolean(navigator.gpu), webgl2: null };
      try {
        const gl = document.createElement('canvas').getContext('webgl2');
        if (gl) {
          const ext = gl.getExtension('WEBGL_debug_renderer_info');
          out.webgl2 = {
            renderer: gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER),
            vendor: gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : gl.VENDOR),
            maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
          };
        }
      } catch (error) {
        out.webglError = String(error);
      }
      return out;
    };

    console.info('[ohos-gpu] renderer patch applied (webgpu=' + Boolean(navigator.gpu) + ')');
  } catch (error) {
    console.warn('[ohos-gpu] renderer patch failed:', error);
  }
})();

// [XENGINE_COVER_SR_PATCH] 马良 X 引擎封面硬件超清：用原生 <img> GET 直接加载本地超分服务输出的超清 JPEG（绕开 connect-src / CORS）
(() => {
  if (window.__FOLIA_XEG_SR__) return;
  if (location.search.includes('perfCheck=1') || location.search.includes('remote=1')) return;

  let initEnabled = true, initMode = 'neural2';
  try {
    initEnabled = localStorage.getItem('ohos_cover_sr_enabled') !== 'false';
    const m = localStorage.getItem('ohos_cover_sr_mode');
    if (m === 'spatial' || m === 'neural2') initMode = m;
  } catch (e) {}
  const state = window.__FOLIA_XEG_SR__ = { enabled: initEnabled, mode: initMode, port: 0, done: 0, failed: 0 };
  const PROBE_PORTS = [19761, 19762, 19763, 19764, 19765, 19766];

  function report(msg) {
    if (!state.port) return;
    try { (new Image()).src = 'http://127.0.0.1:' + state.port + '/img-report?msg=' + encodeURIComponent(String(msg).slice(0, 240)); } catch (e) {}
  }

  function findService() {
    if (window.__ohosSrPort) {
      state.port = window.__ohosSrPort;
      return Promise.resolve(state.port);
    }
    if (state.port) {
      window.__ohosSrPort = state.port;
      return Promise.resolve(state.port);
    }
    if (window.__ohosSrProbePromise) {
      return window.__ohosSrProbePromise.then((p) => { if (p) state.port = p; return p; });
    }
    let idx = 0;
    const next = () => {
      if (window.__ohosSrPort) { state.port = window.__ohosSrPort; return Promise.resolve(state.port); }
      if (state.port) { window.__ohosSrPort = state.port; return Promise.resolve(state.port); }
      if (idx >= PROBE_PORTS.length) return Promise.resolve(0);
      const p = PROBE_PORTS[idx++];
      return new Promise((resolve) => {
        const probe = new Image();
        const timer = setTimeout(() => { probe.src = ''; next().then(resolve); }, 1200);
        probe.onload = () => { clearTimeout(timer); state.port = p; window.__ohosSrPort = p; resolve(p); };
        probe.onerror = () => { clearTimeout(timer); next().then(resolve); };
        // /img-report returns 1x1 gif -> onload fires only when HTTP service on this port is ours
        probe.src = 'http://127.0.0.1:' + p + '/img-report?msg=init';
      });
    };
    window.__ohosSrProbePromise = next().then((p) => {
      if (!p) window.__ohosSrProbePromise = null;
      return p;
    });
    return window.__ohosSrProbePromise;
  }

  function tryUpscaleImg(img) {
    const src = img.getAttribute('src') || '';
    if (!src || !/^https?:\/\//i.test(src) || !state.port) return;
    if (src.indexOf('http://127.0.0.1:' + state.port) === 0) return;
    if (img.dataset.xegDone === src || img.dataset.xegFailed === src || img.dataset.xegBusy === '1') return;
    const reqSrc = src;
    img.dataset.xegBusy = '1';
    img.dataset.xegReq = reqSrc;
    const nw = img.naturalWidth, nh = img.naturalHeight;

    // Load super-resolved image from our local XEngine service via <img> GET
    const mode = (state.mode === 'spatial' || state.mode === 'neural2') ? state.mode : 'neural2';
    const srTok = typeof window.__ohosSrToken === 'string' ? window.__ohosSrToken : '';
    const srUrl = 'http://127.0.0.1:' + state.port + '/img?mode=' + mode + '&url=' + encodeURIComponent(reqSrc)
      + (srTok ? '&token=' + encodeURIComponent(srTok) : '');
    const pre = new Image();
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        state.failed++;
        if (img.dataset.xegReq === reqSrc) {
          img.dataset.xegBusy = '';
          img.dataset.xegFailed = reqSrc;
        }
      }
    }, 15000);
    pre.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (img.isConnected && (img.getAttribute('src') || '') === reqSrc) {
        img.setAttribute('data-xeg-orig', reqSrc);
        img.dataset.xegDone = srUrl;
        img.src = srUrl;
        state.done++;
        report('封面超清替换 #' + state.done + ': 原 ' + nw + 'x' + nh + ' -> 显示 ' + (pre.naturalWidth || 0) + 'x' + (pre.naturalHeight || 0));
      }
      if (img.dataset.xegReq === reqSrc) img.dataset.xegBusy = '';
    };
    pre.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      state.failed++;
      if (img.dataset.xegReq === reqSrc) {
        img.dataset.xegBusy = '';
        img.dataset.xegFailed = reqSrc;
      }
    };
    pre.src = srUrl;
  }

  function scan() {
    if (document.hidden || !state.enabled || !state.port) return;
    const imgs = Array.from(document.querySelectorAll('img'));
    let picked = 0;
    const srPrefix = 'http://127.0.0.1:' + state.port;
    for (const img of imgs) {
      if (picked >= 2) break;
      const cur = img.getAttribute('src') || '';
      if (cur.indexOf(srPrefix) === 0) continue;
      if (img.dataset.xegOrig && img.dataset.xegOrig !== cur) {
        img.removeAttribute('data-xeg-orig');
        delete img.dataset.xegDone;
        if (img.dataset.xegReq && img.dataset.xegReq !== cur) {
          img.dataset.xegBusy = '';
        }
      }
      if (img.dataset.xegBusy === '1') continue;
      if (img.dataset.xegDone && img.dataset.xegDone === cur) continue;
      if (img.dataset.xegFailed && img.dataset.xegFailed === cur) continue;
      if (!/^https?:\/\//i.test(cur)) continue;
      if ((img.className || '').toString().includes('login-code')) continue;
      const rect = img.getBoundingClientRect();
      if (rect.width < 180 || rect.height < 180) continue;
      const nw = img.naturalWidth || 0, nh = img.naturalHeight || 0;
      if (nw < 48 || nh < 48 || nw > 1100) continue;
      if (rect.width < nw * 1.03 && rect.height < nh * 1.03) continue;
      picked++;
      tryUpscaleImg(img);
    }
  }

  function boot() {
    findService().then((port) => {
      if (!port) return;
      report('XEngine 超清服务已连接 port=' + port);
      setTimeout(scan, 1200);
      try {
        const mo = new MutationObserver(() => {
          clearTimeout(window.__xegScanTimer);
          window.__xegScanTimer = setTimeout(scan, 1500);
        });
        mo.observe(document.body || document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
      } catch (e) {}
      setInterval(scan, 5000);
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) setTimeout(scan, 300);
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 3000));
  else setTimeout(boot, 3000);
})();

// [OHOS_SYSTEM_BACK_AND_GESTURES_PATCH]
(function installOhosBackAndGestures() {
  if (window.__foliaOhosBackGestureInstalled) return;
  if (location.search.includes('remote=1')) return;
  window.__foliaOhosBackGestureInstalled = true;

  const isPerfCheck = () => /[?&]perfCheck=1/.test(location.search);

  // --- Haptic feedback via local XEngine service's /haptic route (dlopen libohvibrator) ---
  let hapticPort = window.__ohosSrPort || 0;
  (function probeHapticPort() {
    if (window.__ohosSrPort) {
      hapticPort = window.__ohosSrPort;
      return;
    }
    if (window.__ohosSrProbePromise) {
      window.__ohosSrProbePromise.then((p) => { if (p) hapticPort = p; });
      return;
    }
    let i = 0;
    const ports = [19761, 19762, 19763, 19764, 19765, 19766];
    window.__ohosSrProbePromise = new Promise((resolve) => {
      function next() {
        if (window.__ohosSrPort) {
          hapticPort = window.__ohosSrPort;
          resolve(hapticPort);
          return;
        }
        if (i >= ports.length || hapticPort) {
          if (!hapticPort) window.__ohosSrProbePromise = null;
          resolve(hapticPort);
          return;
        }
        const p = ports[i++];
        const im = new Image();
        const t = setTimeout(() => { im.src = ''; next(); }, 1500);
        im.onload = () => {
          clearTimeout(t);
          if (!hapticPort) hapticPort = p;
          if (!window.__ohosSrPort) window.__ohosSrPort = p;
          resolve(hapticPort);
        };
        im.onerror = () => { clearTimeout(t); next(); };
        im.src = 'http://127.0.0.1:' + p + '/img-report?msg=haptic-probe';
      }
      next();
    });
  })();

  let lastHapticAt = 0;
  function haptic(ms, style) {
    const now = Date.now();
    if (now - lastHapticAt < 40) return;
    lastHapticAt = now;
    const port = hapticPort || window.__ohosSrPort || 0;
    if (!port) return;
    hapticPort = port;
    try {
      const im = new Image();
      const s = style ? ('&style=' + encodeURIComponent(String(style))) : '';
      im.src = 'http://127.0.0.1:' + port + '/haptic?ms=' + (ms || 12) + s + '&_=' + now;
    } catch (e) {}
  }
  window.__ohosHaptic = haptic;

  function report(msg) {
    const port = hapticPort || window.__ohosSrPort || 0;
    if (!port) return;
    hapticPort = port;
    try { (new Image()).src = 'http://127.0.0.1:' + port + '/img-report?msg=' + encodeURIComponent(msg).slice(0, 300); } catch (e) {}
  }

  // --- Keyboard synthesis matching upstream usePlaybackInteractionBridge ---
  function sendKey(code, key, keyCode, ctrlKey) {
    const target = document.body || document.documentElement;
    const opts = { key, code, keyCode, which: keyCode, ctrlKey: !!ctrlKey, metaKey: false, altKey: false, shiftKey: false, bubbles: true, cancelable: true, composed: true };
    target.dispatchEvent(new KeyboardEvent('keydown', opts));
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  // --- Host Back ladder (mirrors upstream src/mods/runtime/hostBack.ts + history fallback) ---
  const MOD_HOME_PAGE_SELECTOR = '[data-folium-home-page]';
  const KEYBOARD_WINDOW_SELECTOR = '[data-folia-keyboard-window="true"]:not(' + MOD_HOME_PAGE_SELECTOR + ')';
  const WALL_FIELD_SELECTOR = '.lattice-field:not(.bravais-field)';

  function topKeyboardWindow() {
    const w = document.querySelectorAll(KEYBOARD_WINDOW_SELECTOR);
    return w.length > 0 ? w[w.length - 1] : null;
  }

  function sendEscape(target) {
    if (!target || !target.dispatchEvent) return false;
    const event = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true });
    let reachedWindow = false;
    const hear = () => { reachedWindow = true; };
    window.addEventListener('keydown', hear);
    try { target.dispatchEvent(event); } finally { window.removeEventListener('keydown', hear); }
    return event.defaultPrevented || !reachedWindow;
  }

  function pressEscape() {
    const top = topKeyboardWindow();
    const focused = document.activeElement || document.body;
    if (!top && focused.closest && focused.closest(MOD_HOME_PAGE_SELECTOR)) return false;
    if (sendEscape(focused)) return true;
    const surface = top || (document.querySelector(WALL_FIELD_SELECTOR));
    if (surface && !surface.contains(focused) && sendEscape(surface)) return true;
    return top !== null;
  }

  function applyHomeHistoryState(st) {
    const next = Object.assign({}, st || {}, {
      view: 'home',
      search: null,
      collection: null,
      appHistoryIndex: 0,
    });
    try { window.history.replaceState(next, '', '#home'); } catch (e) {}
    window.dispatchEvent(new PopStateEvent('popstate', { state: next }));
  }

  function stepPageBack() {
    const st = window.history.state || {};
    const idx = typeof st.appHistoryIndex === 'number' ? st.appHistoryIndex : 0;
    const view = st.view || (location.hash === '#player' ? 'player' : location.hash === '#lattice' ? 'lattice' : 'home');

    if (view === 'player' || view === 'lattice' || st.search || st.collection) {
      if (idx > 0) {
        window.history.back();
      } else {
        applyHomeHistoryState(st);
      }
      return true;
    }

    // Visible dialogs / settings windows / sheets that did not consume Escape via focus path
    const dialogs = document.querySelectorAll('dialog[open], [role="dialog"]');
    if (dialogs.length > 0) {
      const last = dialogs[dialogs.length - 1];
      sendEscape(last);
      sendEscape(document.activeElement || document.body);
      return true;
    }

    if (location.hash && location.hash !== '#home' && location.hash !== '#') {
      if (window.history.length > 1) { window.history.back(); return true; }
      applyHomeHistoryState(st);
      return true;
    }
    return false;
  }

  let lastBackAt = 0;
  window.__foliaOhosHostBack = function ohosHostBack() {
    const now = Date.now();
    if (now - lastBackAt < 420) return true; // swallow accidental double-fire (never minimize on double-swipe)
    lastBackAt = now;

    if (isPerfCheck()) {
      report('侧滑返回：退出性能测试页回主界面');
      try { window.location.href = window.location.pathname + '#home'; } catch (e) {}
      return true;
    }

    let handled = false;
    try {
      if (typeof window.__foliaStepHostBack === 'function') {
        handled = Boolean(window.__foliaStepHostBack());
      }
    } catch (e) {}
    if (!handled) {
      handled = pressEscape() || stepPageBack();
    }
    report('系统侧滑返回 handled=' + handled + ' view=' + ((window.history.state && window.history.state.view) || 'home'));
    if (handled) haptic(10);
    return !!handled;
  };

  // --- Touch gestures ---
  // Single-finger double-tap on non-interactive area: toggle play/pause (Space).
  // Single-finger horizontal swipe (>40px away from screen edges so system side-back never conflicts): prev/next track (Ctrl+Left/Right).
  // Two-finger pinch: synthesize ctrl+wheel on the gesture origin element (standard trackpad pinch zoom supported by walls/previews).
  let suppressClickUntil = 0;
  window.addEventListener('click', (e) => {
    if (performance.now() < suppressClickUntil) {
      suppressClickUntil = 0;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);

  function hasBlockingOverlay() {
    try {
      const nodes = document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-folia-keyboard-window="true"], [data-ohos-remote-overlay], [data-folium-home-page]');
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
        if (r.width <= 0 || r.height <= 0) continue;
        const st = window.getComputedStyle(el);
        if (st.display !== 'none' && st.visibility !== 'hidden' && st.pointerEvents !== 'none' && parseFloat(st.opacity || '1') > 0.05) {
          return true;
        }
      }
    } catch (e) {}
    return false;
  }

  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    let depth = 0;
    while (el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function' && depth < 8) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
      depth++;
    }
    return el;
  }

  function isGestureExcludedTarget(el) {
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 18) {
      const tag = (cur.tagName || '').toLowerCase();
      if (tag === 'canvas' || tag === 'button' || tag === 'a' || tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'label') return true;
      if (cur.getAttribute) {
        const role = cur.getAttribute('role');
        if (role === 'slider' || role === 'button' || role === 'dialog') return true;
        if (cur.getAttribute('data-folium-part') === 'progress.track') return true;
        if (cur.hasAttribute('data-compact-capsule') || cur.hasAttribute('data-ohos-remote-overlay') || cur.hasAttribute('data-folium-home-page') || cur.hasAttribute('data-sv-interactive')) return true;
      }
      if (cur.classList) {
        if (cur.classList.contains('sv-widget') || cur.classList.contains('ohos-immersive-strip') || cur.classList.contains('lattice-field') || cur.classList.contains('bravais-field')) return true;
        if (Array.from(cur.classList).some(c => /slider|progress|seek|volume-bar/i.test(c))) return true;
      }
      if (cur.isContentEditable) return true;
      try {
        const st = window.getComputedStyle(cur);
        if (cur.scrollWidth > cur.clientWidth + 24 && (st.overflowX === 'auto' || st.overflowX === 'scroll')) return true;
      } catch (e) {}
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      depth++;
    }
    return false;
  }

  function isEdgeBackExcluded(el) {
    if (!el || !el.closest) return false;
    return !!el.closest('input, textarea, select, [role="slider"], [data-folium-part="progress.track"], [data-ohos-remote-overlay]');
  }

  function isCardLike(el) {
    if (!el || !el.closest) return false;
    return !!el.closest('[class*="card" i], [class*="tile" i], [class*="song-row" i], [class*="track-row" i], [data-song]');
  }

  let t1Start = null;
  let lastTap = { t: 0, x: 0, y: 0 };
  let swipeAborted = false;
  let pinch = null;

  let pinchMoveAttached = false;
  function onPinchTouchMove(e) {
    if (isPerfCheck()) return;
    if (pinch && e.touches.length === 2) {
      const a = e.touches[0], b = e.touches[1];
      const nd = touchDist(a, b);
      const delta = nd - pinch.d;
      if (Math.abs(delta) >= 2) {
        try {
          e.preventDefault();
          const ev = new WheelEvent('wheel', {
            deltaY: -delta * 2.2,
            deltaMode: 0,
            ctrlKey: true,
            clientX: pinch.cx,
            clientY: pinch.cy,
            bubbles: true,
            cancelable: true,
            composed: true,
          });
          (pinch.target || document.body).dispatchEvent(ev);
        } catch (err) {}
        pinch.d = nd;
      }
      swipeAborted = true;
    }
  }
  function attachPinchMove() {
    if (pinchMoveAttached) return;
    pinchMoveAttached = true;
    window.addEventListener('touchmove', onPinchTouchMove, { passive: false, capture: true });
  }
  function detachPinchMove() {
    if (!pinchMoveAttached) return;
    pinchMoveAttached = false;
    window.removeEventListener('touchmove', onPinchTouchMove, { capture: true });
  }

  function touchDist(a, b) {
    const dx = a.clientX - b.clientX, dy = a.clientY - b.clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  window.addEventListener('touchstart', (e) => {
    if (isPerfCheck()) return;
    if (e.touches.length === 2) {
      t1Start = null;
      swipeAborted = true;
      const a = e.touches[0], b = e.touches[1];
      pinch = {
        d: touchDist(a, b),
        cx: (a.clientX + b.clientX) / 2,
        cy: (a.clientY + b.clientY) / 2,
        target: deepElementFromPoint((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2) || document.body,
      };
      attachPinchMove();
      return;
    }
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const vw = window.innerWidth;
    const inEdgeZone = t.clientX < 44 || t.clientX > vw - 44;
    const startEl = deepElementFromPoint(t.clientX, t.clientY) || t.target;
    const isLeftEdgeBack = t.clientX <= 22 && !isEdgeBackExcluded(startEl);
    const viewNow = (window.history.state && window.history.state.view) || 'home';
    // 单指横滑切歌与双击播放/暂停严格限定在无弹窗遮挡的播放页非交互空白区
    const canTrackGesture = viewNow === 'player' && !hasBlockingOverlay() && !isGestureExcludedTarget(startEl);
    const canSwipe = !inEdgeZone && canTrackGesture;
    t1Start = {
      x: t.clientX,
      y: t.clientY,
      t: performance.now(),
      el: startEl,
      canSwipeTrack: canSwipe,
      canDoubleTap: canTrackGesture,
      isLeftEdgeBack: isLeftEdgeBack,
    };
    swipeAborted = false;
  }, { passive: true, capture: true });

  // 默认 passive: true，不阻塞 Chromium 合成线程 120Hz 滚动；仅在双指捏合期间临时挂接 passive: false。
  window.addEventListener('touchmove', (e) => {
    if (isPerfCheck()) return;
    if (!t1Start || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - t1Start.x, dy = t.clientY - t1Start.y;
    // If user is clearly scrolling vertically, cancel swipe-track candidacy immediately.
    if (Math.abs(dy) > 34 && Math.abs(dy) > Math.abs(dx) * 0.9) swipeAborted = true;
  }, { passive: true, capture: true });

  window.addEventListener('touchend', (e) => {
    if (isPerfCheck()) { t1Start = null; detachPinchMove(); return; }
    if (pinch && e.touches.length < 2) {
      pinch = null;
      detachPinchMove();
      swipeAborted = true;
      suppressClickUntil = performance.now() + 350;
      lastTap.t = 0;
      return;
    }
    if (!t1Start) return;
    const changed = e.changedTouches && e.changedTouches[0];
    const now = performance.now();
    const st = t1Start;
    t1Start = null;
    if (!changed || swipeAborted) return;

    const dx = changed.clientX - st.x, dy = changed.clientY - st.y;
    const dt = now - st.t;
    const absDx = Math.abs(dx), absDy = Math.abs(dy);

    // Unified left-edge swipe right -> HarmonyOS native host back (works for all plugins & pages)
    if (st.isLeftEdgeBack && dt < 650 && dx >= 64 && dx > absDy * 1.8) {
      suppressClickUntil = now + 380;
      lastTap.t = 0;
      try { window.__foliaOhosHostBack(); } catch (err) {}
      return;
    }

    // Horizontal swipe -> prev/next track (player page blank area only)
    if (st.canSwipeTrack && dt < 750 && absDx >= 110 && absDx > absDy * 2.1) {
      suppressClickUntil = now + 450;
      lastTap.t = 0;
      const isNext = dx < 0;
      sendKey(isNext ? 'ArrowRight' : 'ArrowLeft', isNext ? 'ArrowRight' : 'ArrowLeft', isNext ? 39 : 37, true);
      haptic(20);
      report('触控手势：' + (isNext ? '左滑下一首' : '右滑上一首') + ' dx=' + Math.round(dx));
      return;
    }

    // Double-tap on player page blank non-interactive area -> play/pause
    if (st.canDoubleTap && dt < 350 && absDx < 26 && absDy < 26) {
      if (!isCardLike(st.el)) {
        if (now - lastTap.t < 300 && Math.hypot(st.x - lastTap.x, st.y - lastTap.y) < 40) {
          lastTap.t = 0;
          suppressClickUntil = now + 350;
          sendKey('Space', ' ', 32, false);
          haptic(14);
          report('触控手势：双击播放/暂停');
          return;
        }
        lastTap = { t: now, x: st.x, y: st.y };
      }
    }
  }, { passive: true, capture: true });

  window.addEventListener('touchcancel', () => { t1Start = null; pinch = null; detachPinchMove(); }, { passive: true, capture: true });

  // --- Cross-device handoff receiver (restores handed-off track & position) ---
  let lastContinueKey = '';
  window.__foliaOhosHandleContinue = function (jsonStr) {
    try {
      const d = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
      if (!d || typeof d !== 'object') return false;
      const key = String(d.ts || '') + '|' + String(d.title || '');
      if (key === lastContinueKey) return true; // dedup
      lastContinueKey = key;
      report('跨设备接续收到数据 title=' + (d.title || '') + ' pos=' + Math.round(d.positionSec || 0));
      if (d.source !== 'folia-harmony') return true; // self-test / non-playback handoff: report only, never auto-play
      // Show a toast via status message if exposed by DOM, and attempt HiFi load when Navidrome stream URL is present.
      const tryResume = async () => {
        try {
          if (window.electron && window.electron.hifi && d.url && /^https?:\/\//.test(d.url)) {
            const r = await window.electron.hifi.load({
              trackKey: 'continue-' + Date.now(), songKey: 'continue-' + (d.title || 'song'),
              source: { kind: 'navidrome', url: d.url, fileName: (d.title || 'track') + '.flac' },
              startSec: Math.max(0, Number(d.positionSec) || 0), paused: Boolean(d.paused), loopFile: false,
            });
            report('跨设备接续恢复播放结果 ok=' + (r && r.ok));
            if (r && r.ok) return;
          }
          if (d.url && /^https?:\/\//.test(d.url)) {
            const aud = Array.from(document.querySelectorAll('audio')).find(a => !a.dataset?.ohosSpectrumTap && a.style.display !== 'none');
            if (aud) {
              aud.src = d.url;
              aud.currentTime = Math.max(0, Number(d.positionSec) || 0);
              if (!d.paused) aud.play().catch(() => {});
              report('跨设备接续已回退至 Web Audio 恢复');
              return;
            }
          }
          if (d.title) {
            // Fallback: put song title into search input if present, or copy to clipboard + toast via status message
            const input = document.querySelector('input[type="search"], input[placeholder*="搜索"]');
            if (input) {
              input.focus();
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              setter.call(input, d.title);
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }
          }
        } catch (e) {}
      };
      setTimeout(tryResume, 800);
      return true;
    } catch (e) {
      return false;
    }
  };

  report('鸿蒙系统返回与触控手势模块已加载');
})();

// [OHOS_DYNAMIC_SR] 插件画布动态超分：调用方把内部渲染分辨率降到 0.5x（GPU 像素量只剩 1/4），
// 每帧把画布内容缩到 ≤ maxInputWidth 后经 ohos-sr-frame IPC 交给 X 引擎 native bridge 超分 2x，
// 结果画到一个与原画布同位置、同 CSS 尺寸的覆盖 canvas 上（pointer-events:none，不挡交互）。
(() => {
  if (window.__OHOS_DYNAMIC_SR__) return;
  window.__OHOS_DYNAMIC_SR__ = true;
  const api = {
    enabled: true,
    available: false,
    attach(canvas, options) {
      const opts = Object.assign({ maxInputWidth: 750, mode: 'auto', sharp: undefined, overlayClass: '', background: null }, options || {});
      const overlay = document.createElement('canvas');
      if (opts.overlayClass) overlay.className = opts.overlayClass;
      overlay.setAttribute('aria-hidden', 'true');
      overlay.dataset.ohosDsrOverlay = '1';
      overlay.style.pointerEvents = 'none';
      const parent = canvas.parentNode;
      if (parent) parent.insertBefore(overlay, canvas.nextSibling);
      const scratch = document.createElement('canvas');
      const sctx = scratch.getContext('2d', { willReadFrequently: true });
      let octx = null;
      let busy = false;
      let disposed = false;
      let seq = 0;
      let failStreak = 0;
      let disabledByFail = false;
      const stats = { frames: 0, sent: 0, ok: 0, fail: 0, empty: 0, lastMs: 0, inSize: '', outSize: '', mode: '' };

      const capture = () => {
        if (disposed || busy || disabledByFail || !api.enabled || !api.available) return;
        const cw = canvas.width | 0, ch = canvas.height | 0;
        if (cw < 8 || ch < 8 || !canvas.isConnected) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width < 64 || rect.height < 64) return;
        const inW = Math.min(cw, opts.maxInputWidth) & ~1;
        const inH = Math.round((inW * ch) / cw) & ~1;
        if (inW < 2 || inH < 2) return;
        if (scratch.width !== inW || scratch.height !== inH) { scratch.width = inW; scratch.height = inH; }
        try {
          if (opts.background) {
            let bg = '';
            try { bg = (typeof opts.background === 'function' ? opts.background() : String(opts.background)).trim(); } catch (e) {}
            if (bg) { sctx.fillStyle = bg; sctx.fillRect(0, 0, inW, inH); } else sctx.clearRect(0, 0, inW, inH);
          } else {
            sctx.clearRect(0, 0, inW, inH);
          }
          sctx.drawImage(canvas, 0, 0, inW, inH);
        } catch (e) { return; }
        let frame;
        try { frame = sctx.getImageData(0, 0, inW, inH); } catch (e) { return; }
        // WebGL 的 drawingBuffer 可能在渲染后被清空：整帧透明时跳过，别把坏帧盖到画面上。
        let nonEmpty = false;
        const d = frame.data;
        for (let i = 3; i < d.length; i += 4 * 97) { if (d[i] !== 0) { nonEmpty = true; break; } }
        if (!nonEmpty) { stats.empty++; return; }
        busy = true;
        const mySeq = ++seq;
        const t0 = performance.now();
        stats.frames++; stats.sent++;
        window.electron.ohosSr.upscaleFrame(d, inW, inH, inW * 2, inH * 2, opts.mode, opts.sharp)
          .then((res) => {
            busy = false;
            if (disposed || mySeq !== seq) return;
            if (!res || !res.ok || !res.data) {
              stats.fail++; failStreak++;
              if (failStreak >= 8 && !disabledByFail) {
                disabledByFail = true;
                try { if (typeof opts.onUnavailable === 'function') opts.onUnavailable(stats); } catch (e) {}
              }
              return;
            }
            failStreak = 0;
            const w = res.width | 0, h = res.height | 0;
            if (!(w > 0 && h > 0)) return;
            if (overlay.width !== w || overlay.height !== h) { overlay.width = w; overlay.height = h; octx = null; }
            if (!octx) octx = overlay.getContext('2d');
            try {
              octx.putImageData(new ImageData(new Uint8ClampedArray(res.data), w, h), 0, 0);
              stats.ok++; stats.lastMs = Math.round(performance.now() - t0);
              stats.inSize = inW + 'x' + inH; stats.outSize = w + 'x' + h; stats.mode = res.mode || '';
            } catch (e) { stats.fail++; }
          })
          .catch(() => {
            busy = false;
            stats.fail++; failStreak++;
            if (failStreak >= 8 && !disabledByFail) {
              disabledByFail = true;
              try { if (typeof opts.onUnavailable === 'function') opts.onUnavailable(stats); } catch (e) {}
            }
          });
      };
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        octx = null;
        try { overlay.width = 0; overlay.height = 0; scratch.width = 0; scratch.height = 0; } catch (e) {}
        try { overlay.remove(); } catch (e) {}
      };
      return { overlay, capture, dispose, stats, get unavailable() { return disabledByFail; } };
    },
  };
  try {
    api.enabled = localStorage.getItem('ohos_dynamic_sr') !== 'false';
    api.available = !!(window.electron && window.electron.ohosSr && typeof window.electron.ohosSr.upscaleFrame === 'function');
  } catch (e) {}
  window.__ohosDynamicSR = api;
})();

// [OHOS_ACCENT_PICKER_HOOK] 供系统全局取色器实时应用主题强调色
(function installOhosAccentHook() {
  if (window.__ohosApplyPickedAccent) return;
  window.__ohosApplyPickedAccent = function (hex) {
    if (!hex || typeof hex !== 'string') return false;
    try {
      document.documentElement.style.setProperty('--text-accent', hex);
      document.documentElement.style.setProperty('--st-accent', hex);
      localStorage.setItem('ohos_picked_accent', hex);
      return true;
    } catch (e) { return false; }
  };
  try {
    const saved = localStorage.getItem('ohos_picked_accent');
    if (saved && /^#[0-9a-fA-F]{6}$/.test(saved)) {
      document.documentElement.style.setProperty('--text-accent', saved);
    }
  } catch (e) {}
})();

// [OHOS_HID_MEDIA_KEY_AND_VOLUME_HOOK] 外接声卡 HID 按键与音量联动兜底
(function installOhosHidAndMediaKeys() {
  if (window.__ohosHidHookInstalled) return;
  window.__ohosHidHookInstalled = true;

  window.__ohosHidAdjustVolume = function (deltaOrMute) {
    try {
      const b = window.__foliaNativeHidBridge;
      if (b && typeof b.dispatch === 'function') {
        const action = deltaOrMute === 'mute' ? 'toggle-mute' : (Number(deltaOrMute) >= 0 ? 'volume-up' : 'volume-down');
        const step = deltaOrMute === 'mute' ? undefined : Math.abs(Number(deltaOrMute) || 0.05);
        const r = b.dispatch(action, step ? { step } : {});
        if (r && r.ok) {
          if (typeof window.__ohosHaptic === 'function') window.__ohosHaptic(5, 'tick');
          return r;
        }
      }
      const auds = Array.from(document.querySelectorAll('audio'));
      if (deltaOrMute === 'mute') {
        const nextMuted = !auds.some((a) => a.muted);
        auds.forEach((a) => { try { a.muted = nextMuted; } catch (_) {} });
        return { ok: true, muted: nextMuted };
      }
      const delta = Number(deltaOrMute) || 0;
      let nextVol = 1;
      try {
        const raw = localStorage.getItem('player_volume');
        const cur = raw !== null ? parseFloat(raw) : (auds[0] ? auds[0].volume : 1);
        nextVol = Math.max(0, Math.min(1, (Number.isFinite(cur) ? cur : 1) + delta));
        localStorage.setItem('player_volume', String(Number(nextVol.toFixed(2))));
      } catch (_) {}
      auds.forEach((a) => { try { a.volume = nextVol; a.dispatchEvent(new Event('volumechange')); } catch (_) {} });
      if (typeof window.__ohosHaptic === 'function') window.__ohosHaptic(5, 'tick');
      return { ok: true, volume: nextVol };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  };

  window.addEventListener('keydown', function (ev) {
    if (!ev) return;
    const k = ev.key || ev.code || '';
    if (k === 'AudioVolumeUp') { ev.preventDefault(); window.__ohosHidAdjustVolume(0.05); return; }
    if (k === 'AudioVolumeDown') { ev.preventDefault(); window.__ohosHidAdjustVolume(-0.05); return; }
    if (k === 'AudioVolumeMute') { ev.preventDefault(); if (ev.repeat) return; window.__ohosHidAdjustVolume('mute'); return; }
  }, true);
})();
