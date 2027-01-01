(function() {
  if (window.__foliaMobileBooted) return;
  window.__foliaMobileBooted = true;
  var pending = new Map();
  var listeners = new Map();
  var seq = 0;

  window.__foliaNativeResolve = function(callId, res) {
    var entry = pending.get(callId);
    if (!entry) return;
    pending.delete(callId);
    if (entry.timer) clearTimeout(entry.timer);
    if (res && res.ok) entry.resolve(res.data);
    else entry.reject(new Error((res && res.error) || 'native bridge error'));
  };

  function isElementVisible(el) {
    if (!el) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  window.__foliaNativeEvent = function(name, data) {
    var arr = listeners.get(name);
    if (name === 'safeArea' && data) {
      document.documentElement.style.setProperty('--safe-area-top', (data.top || 0) + 'px');
      document.documentElement.style.setProperty('--safe-area-bottom', (data.bottom || 0) + 'px');
      document.documentElement.style.setProperty('--safe-area-left', (data.left || 0) + 'px');
      document.documentElement.style.setProperty('--safe-area-right', (data.right || 0) + 'px');
    }
    if (name === 'keyboardHeight' && data) {
      document.documentElement.style.setProperty('--keyboard-height', (data.height || 0) + 'px');
    }
    if (name === 'backPress') {
      if (arr && arr.length > 0) {
        var handled = false;
        arr.forEach(function(fn) {
          try {
            var ret = fn(data);
            if (ret !== false) handled = true;
          } catch (e) {}
        });
        if (handled) return;
      }
      window.foliaMobile.moveToBackground();
      return;
    }
    if (arr) {
      arr.forEach(function(fn) {
        try { fn(data); } catch (e) {}
      });
    }
  };

  var LONG_TIMEOUT_ACTIONS = {
    pickLocalAudio: 1,
    pickLocalAudioFolder: 1,
    pickTextFiles: 1,
    pickLocalMedia: 1,
    installMobileModZip: 1,
    installMobileModFromUrl: 1,
    usbDacInvoke: 1,
    saveCloudSyncFile: 1,
    httpFetch: 1,
    importMobileModsBundle: 1,
    exportMobileModsBundle: 1,
    syncMobileModStates: 1,
    stageUploadChunk: 1
  };

  function call(action, payload) {
    return new Promise(function(resolve, reject) {
      var id = 'm_' + (++seq);
      var timeoutMs = LONG_TIMEOUT_ACTIONS[action] ? 600000 : 65000;
      var timer = setTimeout(function() {
        var entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        entry.reject(new Error('bridge timeout: ' + action));
      }, timeoutMs);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      try {
        window.__foliaMobileProxy.callAsync(id, action, JSON.stringify(payload || {}));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  var __foliaOrigFetch = (typeof window.fetch === 'function') ? window.fetch.bind(window) : null;

  function __foliaBytesToBase64(bytes) {
    var parts = [];
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      var sub = bytes.subarray(i, Math.min(i + chunk, bytes.length));
      parts.push(String.fromCharCode.apply(null, sub));
    }
    return btoa(parts.join(''));
  }

  function mobileHttpFetch(req) {
    var payload = Object.assign({}, req || {});
    var bodyB64 = (typeof payload.bodyBase64 === 'string') ? payload.bodyBase64.replace(/\s+/g, '') : '';
    payload.bodyBase64 = bodyB64;
    var stagePromise = Promise.resolve();
    if (bodyB64.length > 512 * 1024) {
      var uploadId = 'up_' + Date.now() + '_' + (++seq);
      var CHUNK = 262144;
      var offset = 0;
      var first = true;
      payload.bodyBase64 = '';
      payload.bodyBlobId = uploadId;
      stagePromise = (function sendNext() {
        if (offset >= bodyB64.length) return Promise.resolve();
        var slice = bodyB64.slice(offset, offset + CHUNK);
        var append = !first;
        first = false;
        offset += CHUNK;
        return call('stageUploadChunk', { uploadId: uploadId, chunkBase64: slice, append: append }).then(sendNext);
      })();
    }
    return stagePromise.then(function() {
      return call('httpFetch', payload);
    }).then(function(res) {
      if (res && res.blobUrl && !payload.preferBlobUrl) {
        var f = __foliaOrigFetch || window.fetch;
        return f(res.blobUrl).then(function(r) {
          if (!r.ok) throw new Error('blob fetch HTTP ' + r.status);
          return r.arrayBuffer();
        }).then(function(ab) {
          var bytes = new Uint8Array(ab);
          res.body = res.isBase64 ? __foliaBytesToBase64(bytes) : new TextDecoder('utf-8').decode(bytes);
          return res;
        });
      }
      return res;
    });
  }

  window.foliaMobile = {
    platform: 'openharmony-mobile',
    httpFetch: mobileHttpFetch,
    syncAvSession: function(meta) { return call('syncAvSession', meta); },
    setBackgroundPlaying: function(playing) { return call('setBackgroundPlaying', { playing: !!playing }); },
    pickLocalAudio: function(maxSelect) { return call('pickLocalAudio', { maxSelect: maxSelect || 50 }); },
    pickLocalAudioFolder: function(maxSelect) { return call('pickLocalAudioFolder', { maxSelect: maxSelect || 1000 }); },
    pickTextFiles: function(maxSelect, extensions) { return call('pickTextFiles', { maxSelect: maxSelect || 50, extensions: extensions || ['.js', '.json', '.txt'] }); },
    setWebCookie: function(url, cookie) { return call('setWebCookie', { url: url, cookie: cookie }); },
    listLocalAudio: function() { return call('listLocalAudio', {}); },
    consumePendingExternalAudio: function() { return call('consumePendingExternalAudio', {}); },
    ackExternalAudio: function(seq) { return call('ackExternalAudio', { seq: seq || '' }); },
    readLocalAudioSlice: function(id, offset, length) { return call('readLocalAudioSlice', { id: id, offset: offset || 0, length: length || 262144 }); },
    vaultGet: function(key) { return call('vaultGet', { key: key }); },
    vaultSet: function(key, value) { return call('vaultSet', { key: key, value: value }); },
    vaultRemove: function(key) { return call('vaultRemove', { key: key }); },
    vaultGetAll: function() { return call('vaultGetAll', {}); },
    vibrate: function(durationMs) { return call('vibrate', { durationMs: durationMs || 15 }); },
    openExternal: function(url) { return call('openExternal', { url: url }); },
    openCastPicker: function() { return call('openCastPicker', {}); },
    setCastAnchor: function(rect) { return call('setCastAnchor', rect); },
    getSafeArea: function() { return call('getSafeArea', {}); },
    requestWebFocus: function() { return call('requestWebFocus', {}); },
    getNativeCapabilities: function() { return call('getNativeCapabilities', {}); },
    mnnStatus: function() { return call('mnnStatus', {}); },
    hifiConfigure: function(cfg) { return call('hifiConfigure', cfg); },
    registerHifiProxy: function(url, headers) { return call('registerHifiProxy', { url: url, headers: headers || {} }); },
    hifiLoad: function(req) { return call('hifiLoad', req); },
    hifiPlay: function() { return call('hifiPlay', {}); },
    hifiPause: function() { return call('hifiPause', {}); },
    hifiSeek: function(positionSec) { return call('hifiSeek', { positionSec: positionSec }); },
    hifiStop: function() { return call('hifiStop', {}); },
    hifiPreloadNext: function(req) { return call('hifiPreloadNext', req); },
    hifiClearNext: function() { return call('hifiClearNext', {}); },
    hifiSetLoopFile: function(loop) { return call('hifiSetLoopFile', { loop: !!loop }); },
    hifiSnapshot: function() { return call('hifiSnapshot', {}); },
    hifiListDevices: function() { return call('hifiListDevices', {}); },
    listMobileMods: function() { return call('listMobileMods', {}); },
    setMobileModEnabled: function(modId, enabled) { return call('setMobileModEnabled', { modId: modId, enabled: !!enabled }); },
    installMobileModZip: function() { return call('installMobileModZip', {}); },
    installMobileModFromUrl: function(url) { return call('installMobileModFromUrl', { url: url }); },
    uninstallMobileMod: function(modId) { return call('uninstallMobileMod', { modId: modId }); },
    restoreMobileBuiltinMods: function() { return call('restoreMobileBuiltinMods', {}); },
    getWindowGlassConfig: function() { return call('getWindowGlassConfig', {}); },
    setWindowGlassConfig: function(cfg) { return call('setWindowGlassConfig', cfg || {}); },
    exportMobileModsBundle: function() { return call('exportMobileModsBundle', {}); },
    importMobileModsBundle: function(mods) { return call('importMobileModsBundle', { mods: mods || [] }); },
    syncMobileModStates: function(enabledMap) { return call('syncMobileModStates', { enabledMap: enabledMap || {} }); },
    usbDacInvoke: function(action, payload) { return call('usbDacInvoke', { action: action, payload: payload || {} }); },
    pickLocalMedia: function(accept, maxSelect) { return call('pickLocalMedia', { accept: accept || 'any', maxSelect: maxSelect || 10 }); },
    listLocalMedia: function() { return call('listLocalMedia', {}); },
    deleteLocalMedia: function(id) { return call('deleteLocalMedia', { id: id }); },
    wsConnect: function(req) { return call('wsConnect', req); },
    wsSend: function(id, data) { return call('wsSend', { id: id, data: data }); },
    wsClose: function(id, code, reason) { return call('wsClose', { id: id, code: code, reason: reason }); },
    setContinuationState: function(state) { return call('setContinuationState', state); },
    moveToBackground: function() { return call('moveToBackground', {}); },
    on: function(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
      return function() {
        var arr = listeners.get(name) || [];
        listeners.set(name, arr.filter(function(x) { return x !== fn; }));
      };
    }
  };

  // Hook navigator.mediaSession -> HarmonyOS native AVSession + background keep-alive
  (function() {
    var ms = navigator.mediaSession;
    if (!ms) return;
    var handlers = new Map();
    var lastMeta = { title: '', artist: '', album: '', coverUrl: '' };
    var lastPlaying = false;
    var lastPos = { durationMs: 0, positionMs: 0 };
    var proto = Object.getPrototypeOf(ms);

    var origSetAction = ms.setActionHandler ? ms.setActionHandler.bind(ms) : null;
    if (origSetAction) {
      ms.setActionHandler = function(action, handler) {
        if (typeof handler === 'function') handlers.set(action, handler);
        else handlers.delete(action);
        try { return origSetAction(action, handler); } catch (e) {}
      };
    }

    var lastSyncPosAt = 0;
    var syncState = function() {
      if (window.__foliaRichAvSessionActive) return;
      try {
        var p = window.foliaMobile.syncAvSession({
          title: lastMeta.title,
          artist: lastMeta.artist,
          album: lastMeta.album,
          coverUrl: lastMeta.coverUrl,
          playing: lastPlaying,
          durationMs: lastPos.durationMs,
          positionMs: lastPos.positionMs
        });
        if (p && typeof p.catch === 'function') p.catch(function() {});
      } catch (e) {}
    };

    var origSetPos = ms.setPositionState ? ms.setPositionState.bind(ms) : null;
    if (origSetPos) {
      ms.setPositionState = function(state) {
        if (state && typeof state === 'object') {
          lastPos = {
            durationMs: Number.isFinite(state.duration) ? Math.round(state.duration * 1000) : lastPos.durationMs,
            positionMs: Number.isFinite(state.position) ? Math.round(state.position * 1000) : lastPos.positionMs
          };
          var nowMs = Date.now();
          if (!window.__foliaRichAvSessionActive && nowMs - lastSyncPosAt >= 1000) {
            lastSyncPosAt = nowMs;
            syncState();
          }
        }
        try { return origSetPos(state); } catch (e) {}
      };
    }

    var metaDesc = proto ? Object.getOwnPropertyDescriptor(proto, 'metadata') : null;
    if (metaDesc && metaDesc.set) {
      Object.defineProperty(ms, 'metadata', {
        configurable: true,
        get: function() { return metaDesc.get.call(ms); },
        set: function(val) {
          metaDesc.set.call(ms, val);
          if (val) {
            var art = (val.artwork && val.artwork.length > 0 && val.artwork[0].src) ? val.artwork[0].src : '';
            lastMeta = {
              title: val.title || '',
              artist: val.artist || '',
              album: val.album || '',
              coverUrl: art
            };
            syncState();
          }
        }
      });
    }

    var playDesc = proto ? Object.getOwnPropertyDescriptor(proto, 'playbackState') : null;
    if (playDesc && playDesc.set) {
      Object.defineProperty(ms, 'playbackState', {
        configurable: true,
        get: function() { return playDesc.get.call(ms); },
        set: function(val) {
          playDesc.set.call(ms, val);
          var isPlay = val === 'playing';
          if (isPlay !== lastPlaying) {
            lastPlaying = isPlay;
            syncState();
            try {
              var bp = window.foliaMobile.setBackgroundPlaying(isPlay);
              if (bp && typeof bp.catch === 'function') bp.catch(function() {});
            } catch (e) {}
          }
        }
      });
    }

    // Fallback background keep-alive directly from HTMLMediaElement play/pause events
    document.addEventListener('play', function(ev) {
      if (ev.target && ev.target.tagName === 'AUDIO') {
        if (ev.target.dataset && ev.target.dataset.ohosSpectrumTap === '1') return;
        lastPlaying = true;
        try { var bpPlay = window.foliaMobile.setBackgroundPlaying(true); if (bpPlay && bpPlay.catch) bpPlay.catch(function(){}); } catch (e) {}
      }
    }, true);
    document.addEventListener('pause', function(ev) {
      if (ev.target && ev.target.tagName === 'AUDIO') {
        if (ev.target.dataset && ev.target.dataset.ohosSpectrumTap === '1') return;
        var anyPlaying = Array.from(document.querySelectorAll('audio')).some(function(a) {
          return !(a.dataset && a.dataset.ohosSpectrumTap === '1') && !a.paused && !a.ended;
        });
        if (!anyPlaying) {
          lastPlaying = false;
          try { var bpPause = window.foliaMobile.setBackgroundPlaying(false); if (bpPause && bpPause.catch) bpPause.catch(function(){}); } catch (e) {}
        }
      }
    }, true);

    var runAction = function(name, details) {
      var fn = handlers.get(name);
      if (typeof fn === 'function') {
        try { fn(details || { action: name }); return; } catch (e) {}
      }
      if (window.__foliaNativeHidBridge && typeof window.__foliaNativeHidBridge.dispatch === 'function') {
        var map = { play: 'play', pause: 'pause', nexttrack: 'next', previoustrack: 'previous' };
        if (map[name]) {
          try { window.__foliaNativeHidBridge.dispatch(map[name], { source: 'avsession' }); } catch (e) {}
        }
      }
    };
    window.foliaMobile.on('usb:acChanged', function(ev) {
      if (!ev || !ev.acClaimed) return;
      if (!window.__foliaNativeHidBridge || typeof window.__foliaNativeHidBridge.getVolume !== 'function') return;
      try {
        var v = window.__foliaNativeHidBridge.getVolume();
        if (v && typeof v.volume === 'number' && isFinite(v.volume)) {
          window.foliaMobile.usbDacInvoke('usbDacSetHardwareVolume', {
            percent: Math.max(0, Math.min(100, Math.round(v.volume * 100))),
            muted: !!v.muted
          }).catch(function() {});
        }
      } catch (e) {}
    });
    window.foliaMobile.on('usb:sysVol', function(ev) {
      if (!ev || typeof ev.percent !== 'number' || !isFinite(ev.percent)) return;
      if (!window.__foliaNativeHidBridge || typeof window.__foliaNativeHidBridge.dispatch !== 'function') return;
      try {
        var pct = Math.max(0, Math.min(100, Math.round(ev.percent)));
        window.__foliaNativeHidBridge.dispatch('sys-volume', {
          percent: pct,
          volume: pct / 100,
          muted: !!ev.muted
        });
      } catch (e) {}
    });
    window.foliaMobile.on('usb:hid', function(ev) {
      if (!ev || !ev.action) return;
      if (!window.__foliaNativeHidBridge || typeof window.__foliaNativeHidBridge.dispatch !== 'function') return;
      try {
        var res = window.__foliaNativeHidBridge.dispatch(ev.action, ev);
        if (res && res.ok && typeof res.volume === 'number' && (ev.action === 'volume-up' || ev.action === 'volume-down' || ev.action === 'toggle-mute')) {
          var volPct = Math.round(res.volume * 100);
          var isMuted = !!res.muted;
          window.foliaMobile.usbDacInvoke('usbDacSetHardwareVolume', {
            percent: volPct,
            muted: isMuted
          }).then(function(hwRes) {
            if (!hwRes || !hwRes.ok) {
              if (window.foliaMobile && typeof window.foliaMobile.hifiConfigure === 'function') {
                window.foliaMobile.hifiConfigure({ volume: volPct, muted: isMuted, forceLiveVolume: true }).catch(function() {});
              }
            }
          }).catch(function() {
            if (window.foliaMobile && typeof window.foliaMobile.hifiConfigure === 'function') {
              window.foliaMobile.hifiConfigure({ volume: volPct, muted: isMuted, forceLiveVolume: true }).catch(function() {});
            }
          });
        }
      } catch (e) {}
    });
    window.foliaMobile.on('avsession:play', function() { runAction('play'); });
    window.foliaMobile.on('avsession:pause', function() { runAction('pause'); });
    window.foliaMobile.on('avsession:next', function() { runAction('nexttrack'); });
    window.foliaMobile.on('avsession:previous', function() { runAction('previoustrack'); });
    window.foliaMobile.on('avsession:seek', function(d) {
      if (d && typeof d.positionMs === 'number') {
        runAction('seekto', { action: 'seekto', seekTime: d.positionMs / 1000 });
      }
    });
  })();

  // Silence ServiceWorker registration errors on virtual https://folia.local origin
  (function() {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      navigator.serviceWorker.register = function() {
        return Promise.resolve({
          scope: 'https://folia.local/',
          active: null,
          installing: null,
          waiting: null,
          update: function() { return Promise.resolve(); },
          unregister: function() { return Promise.resolve(true); },
          addEventListener: function() {},
          removeEventListener: function() {}
        });
      };
    }
  })();

  // Transparent fetch CORS fallback + built-in /api/lyric-proxy relay via HarmonyOS native NetProxyService
  (function() {
    if (typeof window.fetch !== 'function') return;
    var origFetch = window.fetch.bind(window);
    function decodeBase64ToBytes(b64) {
      var clean = String(b64 || '').replace(/\s+/g, '');
      var bin = atob(clean);
      var len = bin.length;
      var out = new Uint8Array(len);
      for (var i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    function bytesToBase64(bytes) {
      var parts = [];
      var chunk = 0x8000;
      for (var i = 0; i < bytes.length; i += chunk) {
        var sub = bytes.subarray(i, Math.min(i + chunk, bytes.length));
        parts.push(String.fromCharCode.apply(null, sub));
      }
      return btoa(parts.join(''));
    }
    function collectHeadersObj(input, init) {
      var headersObj = {};
      try {
        if (input && typeof input === 'object' && input.headers) {
          new Headers(input.headers).forEach(function(v, k) { headersObj[k] = v; });
        }
      } catch (e) {}
      try {
        if (init && init.headers) {
          new Headers(init.headers).forEach(function(v, k) { headersObj[k] = v; });
        }
      } catch (e) {}
      return headersObj;
    }
    function serializeFetchBody(init) {
      if (!init || init.body === undefined || init.body === null) return { body: '', bodyBase64: '' };
      if (typeof init.body === 'string') return { body: init.body, bodyBase64: '' };
      if (typeof URLSearchParams !== 'undefined' && init.body instanceof URLSearchParams) return { body: init.body.toString(), bodyBase64: '' };
      if (typeof ArrayBuffer !== 'undefined' && init.body instanceof ArrayBuffer) {
        return { body: '', bodyBase64: bytesToBase64(new Uint8Array(init.body)) };
      }
      if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(init.body)) {
        return { body: '', bodyBase64: bytesToBase64(new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength)) };
      }
      return { body: '', bodyBase64: '' };
    }
    function cleanResponseHeaders(raw) {
      var out = {};
      if (raw && typeof raw === 'object') {
        Object.keys(raw).forEach(function(k) {
          var lk = k.toLowerCase();
          if (lk === 'content-encoding' || lk === 'transfer-encoding' || lk === 'content-length') return;
          out[k] = raw[k];
        });
      }
      return out;
    }
    function relayProxyRequest(fullUrl, input, init) {
      try {
        var parsed = new URL(fullUrl, 'https://folia.local');
        var target = parsed.searchParams.get('url');
        if (!target) return Promise.resolve(new Response('Missing url', { status: 400 }));
        var targetObj = new URL(target);
        if (targetObj.protocol !== 'http:' && targetObj.protocol !== 'https:') {
          return Promise.resolve(new Response('Unsupported protocol', { status: 400 }));
        }
        var headersObj = collectHeadersObj(input, init);
        var host = targetObj.hostname.toLowerCase();
        if (!headersObj['referer'] && !headersObj['Referer']) {
          if (host.indexOf('qq.com') >= 0) headersObj['Referer'] = 'https://y.qq.com/';
          else if (host.indexOf('kugou.com') >= 0) headersObj['Referer'] = 'https://www.kugou.com/';
        }
        if (!headersObj['user-agent'] && !headersObj['User-Agent']) {
          headersObj['User-Agent'] = 'Mozilla/5.0 (Linux; HarmonyOS) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
        }
        var method = (init && init.method)
          ? String(init.method).toUpperCase()
          : ((input && typeof input === 'object' && input.method) ? String(input.method).toUpperCase() : 'GET');
        var signal = (init && init.signal) || (input && typeof input === 'object' ? input.signal : null);
        if (signal && signal.aborted) {
          var abortErr = new Error('The operation was aborted.');
          abortErr.name = 'AbortError';
          return Promise.reject(abortErr);
        }
        var serialized = serializeFetchBody(init);
        var reqObj = {
          url: target,
          method: method,
          headers: headersObj,
          body: serialized.body,
          responseType: 'text'
        };
        if (serialized.bodyBase64) reqObj.bodyBase64 = serialized.bodyBase64;
        return window.foliaMobile.httpFetch(reqObj).then(function(res) {
          if (!res || res.status < 200 || res.status > 599) return new Response('Relay network error', { status: 502 });
          var status = res.status;
          var body = (status === 204 || status === 205 || status === 304)
            ? null
            : (res.isBase64 ? decodeBase64ToBytes(res.body || '') : (res.body || ''));
          return new Response(body, {
            status: status,
            headers: cleanResponseHeaders(res.headers)
          });
        });
      } catch (e) {
        return Promise.resolve(new Response(String(e), { status: 500 }));
      }
    }
    window.fetch = function(input, init) {
      var url = (typeof input === 'string') ? input : (input && input.url ? input.url : '');
      if (url.indexOf('/api/lyric-proxy') === 0 || url.indexOf('https://folia.local/api/lyric-proxy') === 0) {
        return relayProxyRequest(url, input, init);
      }
      var isExternal = url.indexOf('http://') === 0 || url.indexOf('https://') === 0;
      var isLocalOrigin = url.indexOf('https://folia.local') === 0;
      if (!isExternal || isLocalOrigin) {
        return origFetch(input, init);
      }
      return origFetch(input, init).catch(function(err) {
        var signal = (init && init.signal) || (input && typeof input === 'object' ? input.signal : null);
        if (signal && signal.aborted) throw err;
        var method = (init && init.method)
          ? String(init.method).toUpperCase()
          : ((input && typeof input === 'object' && input.method) ? String(input.method).toUpperCase() : 'GET');
        var headersObj = collectHeadersObj(input, init);
        var serialized = serializeFetchBody(init);
        var isBinaryStream = url.indexOf('/rest/stream') >= 0
          || (headersObj && (String(headersObj['Range'] || headersObj['range'] || '').length > 0 || String(headersObj['Accept'] || headersObj['accept'] || '').indexOf('audio/') >= 0));
        var reqObj = {
          url: url,
          method: method,
          headers: headersObj,
          body: serialized.body,
          responseType: isBinaryStream ? 'base64' : 'text',
          streamToBlob: isBinaryStream,
          preferBlobUrl: isBinaryStream,
          allowSelfSigned: isBinaryStream
        };
        if (serialized.bodyBase64) reqObj.bodyBase64 = serialized.bodyBase64;
        return window.foliaMobile.httpFetch(reqObj).then(function(res) {
          if (!res || res.status < 200 || res.status > 599) throw err;
          var status = res.status;
          if (res.blobUrl && status !== 204 && status !== 205 && status !== 304) {
            return origFetch(res.blobUrl).then(function(br) {
              return new Response(br.body, {
                status: status,
                headers: cleanResponseHeaders(res.headers)
              });
            });
          }
          var body = (status === 204 || status === 205 || status === 304)
            ? null
            : (res.isBase64 ? decodeBase64ToBytes(res.body || '') : (res.body || ''));
          return new Response(body, {
            status: status,
            headers: cleanResponseHeaders(res.headers)
          });
        });
      });
    };
  })();

  // Route external links to HarmonyOS system browser
  (function() {
    var origOpen = window.open ? window.open.bind(window) : null;
    window.open = function(url, target, features) {
      if (typeof url === 'string' && (url.indexOf('http://') === 0 || url.indexOf('https://') === 0)) {
        try { window.foliaMobile.openExternal(url); } catch (e) {}
        return null;
      }
      return origOpen ? origOpen(url, target, features) : null;
    };
  })();

  // Edge-to-edge layout + safe area + ArkUI glass mode (default off, zero top black bar)
  document.addEventListener('DOMContentLoaded', function() {
    function applySafeArea(area) {
      if (!area || typeof area !== 'object') return;
      document.documentElement.style.setProperty('--safe-area-top', (area.top || 0) + 'px');
      document.documentElement.style.setProperty('--safe-area-bottom', (area.bottom || 0) + 'px');
      document.documentElement.style.setProperty('--safe-area-left', (area.left || 0) + 'px');
      document.documentElement.style.setProperty('--safe-area-right', (area.right || 0) + 'px');
      try { console.info('[FoliaMobile] safeArea=' + JSON.stringify(area)); } catch (e) {}
    }
    function applyGlassDataset(cfg) {
      if (!cfg || typeof cfg !== 'object') return;
      var mode = (cfg.mode === 'off' || cfg.mode === 'ambient' || cfg.mode === 'desktop') ? cfg.mode : 'off';
      document.documentElement.dataset.ohosGlass = mode;
      try { localStorage.setItem('folia_mobile_glass_mode_v2', mode); } catch (e) {}
      try {
        var desiredBlur = (mode === 'ambient') ? 'true' : 'false';
        var prevBlur = localStorage.getItem('enable_player_page_native_blur');
        if (prevBlur !== desiredBlur) {
          localStorage.setItem('enable_player_page_native_blur', desiredBlur);
          window.dispatchEvent(new Event('ohos-blur-changed'));
        }
      } catch (e) {}
    }
    try {
      var initMode = localStorage.getItem('folia_mobile_glass_mode_v2') || 'off';
      if (initMode !== 'off' && initMode !== 'ambient' && initMode !== 'desktop') initMode = 'off';
      document.documentElement.dataset.ohosGlass = initMode;
      if (localStorage.getItem('enable_player_page_native_blur') !== (initMode === 'ambient' ? 'true' : 'false')) {
        localStorage.setItem('enable_player_page_native_blur', initMode === 'ambient' ? 'true' : 'false');
        window.dispatchEvent(new Event('ohos-blur-changed'));
      }
      if (window.foliaMobile && typeof window.foliaMobile.getWindowGlassConfig === 'function') {
        window.foliaMobile.getWindowGlassConfig().then(applyGlassDataset).catch(function() {});
      }
    } catch (e) {}
    window.__foliaApplyGlassConfig = function(cfg) {
      applyGlassDataset(cfg);
      if (window.foliaMobile && typeof window.foliaMobile.setWindowGlassConfig === 'function') {
        return window.foliaMobile.setWindowGlassConfig(cfg).catch(function() { return cfg; });
      }
      return Promise.resolve(cfg);
    };
    // Mirror active app shell background color into ArkUI window so cutout/edges always match theme
    var lastSyncedBg = '';
    var syncRootBg = function() {
      try {
        var modPage = document.querySelector('[data-folium-home-page]');
        var shell = modPage || document.querySelector('#root > .fixed.inset-0');
        if (!shell) return;
        var bg = (modPage ? getComputedStyle(modPage).backgroundColor : '') || getComputedStyle(shell).getPropertyValue('--bg-color').trim() || getComputedStyle(shell).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' && bg !== lastSyncedBg) {
          var toHex = function(n) { var h = Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16); return h.length === 1 ? '0' + h : h; };
          var hexBg = bg;
          var mRgb = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(bg);
          var mSrgb = /^color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+%?))?\s*\)$/i.exec(bg);
          if (mRgb) {
            if (mRgb[4] !== undefined) {
              var aRgb = mRgb[4].endsWith('%') ? (parseFloat(mRgb[4]) / 100) : parseFloat(mRgb[4]);
              if (!isNaN(aRgb) && aRgb < 0.85) return;
            }
            hexBg = '#' + toHex(mRgb[1]) + toHex(mRgb[2]) + toHex(mRgb[3]);
          } else if (mSrgb) {
            if (mSrgb[4] !== undefined) {
              var aSrgb = mSrgb[4].endsWith('%') ? (parseFloat(mSrgb[4]) / 100) : parseFloat(mSrgb[4]);
              if (!isNaN(aSrgb) && aSrgb < 0.85) return;
            }
            hexBg = '#' + toHex(parseFloat(mSrgb[1]) * 255) + toHex(parseFloat(mSrgb[2]) * 255) + toHex(parseFloat(mSrgb[3]) * 255);
          }
          if (/^#[0-9a-fA-F]{3,8}$/.test(hexBg)) {
            lastSyncedBg = bg;
            document.documentElement.style.setProperty('--folia-root-bg', bg);
            if (window.foliaMobile && typeof window.foliaMobile.setWindowGlassConfig === 'function') {
              window.foliaMobile.setWindowGlassConfig({ themeBg: hexBg }).catch(function() {});
            }
          }
        }
      } catch (e) {}
    };
    setTimeout(syncRootBg, 600);
    setInterval(syncRootBg, 2500);
    try {
      var area = JSON.parse(window.__foliaMobileProxy.getSafeAreaJson() || '{}');
      applySafeArea(area);
    } catch (e) {}
    try {
      if (window.foliaMobile && typeof window.foliaMobile.on === 'function') {
        window.foliaMobile.on('safeArea', applySafeArea);
      }
    } catch (e) {}
    var style = document.createElement('style');
    style.textContent = [
      ':root { --safe-area-top: 0px; --safe-area-bottom: 0px; --safe-area-left: 0px; --safe-area-right: 0px; --keyboard-height: 0px; --folia-root-bg: #09090B; }',
      'html, body { background: var(--folia-root-bg, transparent); overscroll-behavior: none; -webkit-tap-highlight-color: transparent; overflow: hidden; height: 100%; margin: 0; }',
      '#root { position: fixed; inset: 0 !important; width: 100% !important; height: 100% !important; min-height: 100% !important; }',
      '#root > .fixed.inset-0 { inset: 0 !important; width: 100% !important; height: 100% !important; }',
      'html[data-ohos-glass="desktop"], html[data-ohos-glass="desktop"] body, html[data-ohos-glass="desktop"] #root { background: transparent !important; }',
      'html[data-ohos-glass="desktop"] #root > .fixed.inset-0 { background-color: color-mix(in srgb, var(--bg-color, #10121c) 56%, transparent) !important; }',
      'html[data-ohos-glass="desktop"] [data-folium-home-page] { background-color: color-mix(in srgb, var(--bg-color, #10121c) 54%, transparent) !important; }',
      '.scratchpad-edge.is-strip { display: none !important; }'
    ].join('\n');
    document.head.appendChild(style);
    var lastWebFocusReqAt = 0;
    var nonTextInputTypes = { checkbox: 1, radio: 1, range: 1, button: 1, submit: 1, reset: 1, file: 1, color: 1, image: 1, hidden: 1 };
    var getDeepActive = function() {
      var active = document.activeElement;
      while (active && active.shadowRoot && active.shadowRoot.activeElement) {
        active = active.shadowRoot.activeElement;
      }
      return active;
    };
    document.addEventListener('focusin', function(ev) {
      try {
        var el = (ev.composedPath && ev.composedPath()[0]) || ev.target;
        if (!el || !el.tagName) return;
        var tag = String(el.tagName).toUpperCase();
        var isEditable = tag === 'TEXTAREA' || el.isContentEditable === true || (tag === 'INPUT' && !nonTextInputTypes[String(el.type || 'text').toLowerCase()]);
        if (!isEditable) return;
        var now = Date.now();
        if (now - lastWebFocusReqAt >= 150) {
          lastWebFocusReqAt = now;
          if (window.foliaMobile && typeof window.foliaMobile.requestWebFocus === 'function') {
            window.foliaMobile.requestWebFocus().catch(function() {});
          }
        }
        setTimeout(function() {
          try {
            if (getDeepActive() === el && typeof el.scrollIntoView === 'function') {
              el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }
          } catch (e) {}
        }, 280);
      } catch (e) {}
    }, { passive: true, capture: true });
  });
})();
