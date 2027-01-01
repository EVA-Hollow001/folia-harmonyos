// 鸿蒙 7 (API 26.0.1) 真 USB DAC 独占授权、UAC1/UAC2 硬件直通与外接声卡 HID 按键联动桥。
'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const FIFO_PATH = '/data/storage/el2/base/temp/folia_usb_dac.pcm';
const PREFS_FILE = 'ohos-usb-dac-prefs.json';
let nativeMod = null;
let nativeLoadTried = false;
let nativeLoadErr = '';
let autoHidStartTimer = null;
let directModeEnabled = false;
let preferredDeviceName = '';
let prefsLoaded = false;
let fallbackInstalled = false;
let lastHidEvent = null;
let lastOpenInfo = null;
let lastFallbackDispatch = { action: '', at: 0 };
let lastAttachAttempt = { deviceName: '', at: 0, failCount: 0 };
const autoPromptedDevices = new Set();
let autoPromptInFlight = false;
let lastHwVolPct = -1;
let acYieldedForWeb = false;
let lastClaimLogKey = '';
const acHealState = { streak: 0, at: 0 };

function prefsPath() {
  try { return path.join(app.getPath('userData'), PREFS_FILE); } catch (_) { return ''; }
}

function loadPrefs() {
  if (prefsLoaded) return;
  prefsLoaded = true;
  const p = prefsPath();
  if (!p) return;
  try {
    if (fs.existsSync(p)) {
      const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (obj && typeof obj === 'object') {
        directModeEnabled = Boolean(obj.directModeEnabled);
        preferredDeviceName = typeof obj.preferredDeviceName === 'string' ? obj.preferredDeviceName : '';
      }
    }
  } catch (e) {
    console.warn('[ohos-usb-dac] loadPrefs err: ' + String(e));
  }
}

function savePrefs() {
  const p = prefsPath();
  if (!p) return;
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ directModeEnabled, preferredDeviceName }, null, 2), 'utf8');
    fs.renameSync(tmp, p);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    console.warn('[ohos-usb-dac] savePrefs err: ' + String(e));
  }
}

function loadNative() {
  if (nativeMod) return nativeMod;
  if (nativeLoadTried) return null;
  nativeLoadTried = true;
  const p = '/data/storage/el1/bundle/libs/arm64/libohos_usb_dac.so';
  try {
    const m = { exports: {} };
    process.dlopen(m, p);
    nativeMod = m.exports;
    console.info('[ohos-usb-dac] libohos_usb_dac.so loaded OK');
    return nativeMod;
  } catch (e) {
    nativeLoadErr = String((e && e.message) || e);
    console.warn('[ohos-usb-dac] load fail: ' + nativeLoadErr);
    return null;
  }
}

function parseJson(raw, fallback) {
  try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return fallback; }
}

function mainWindow() {
  const wins = BrowserWindow.getAllWindows().filter((w) => w && !w.isDestroyed());
  for (const w of wins) {
    try {
      const u = w.webContents.getURL() || '';
      if (u.includes('index.html') && !u.includes('remote=1') && !u.includes('perfCheck=1')) return w;
    } catch (_) {}
  }
  return wins[0] || null;
}

function pickPreferredDevice(devices, predicate) {
  const list = Array.isArray(devices) ? devices : [];
  if (preferredDeviceName) {
    const exact = list.find((d) => d && d.deviceName === preferredDeviceName && predicate(d));
    if (exact) return exact;
  }
  return list.find((d) => d && predicate(d)) || null;
}

function dispatchHidAction(evt) {
  if (!evt || !evt.action) return { ok: false };
  const action = String(evt.action);
  const src = String(evt.source || 'usb-hid');
  const now = Date.now();
  // 80ms 源间去重：仅对 before-input-event 来源防抖，避免和渲染进程 keydown 重复触发音量翻倍；
  // 真实 USB HID 连发由 C++ 层 110ms 控制不被误伤。
  if (src === 'before-input-event' && action === lastFallbackDispatch.action && now - lastFallbackDispatch.at < 80) {
    return { ok: true, deduped: true };
  }
  if (src === 'before-input-event') {
    lastFallbackDispatch = { action, at: now };
  }
  lastHidEvent = Object.assign({ at: now }, evt);
  if (action === 'usb-disconnected') {
    console.info('[ohos-usb-dac] ENODEV/disconnected (errno=' + (evt.errno || 0) + ') -> releasing dead handle & reattaching');
    release({ keepDirectPref: true });
    setTimeout(() => { autoAttachAuthorizedHid(); }, 400);
    return { ok: true, dispatched: 'usb-disconnected' };
  }
  if (action === 'sys-volume') {
    const pct = Math.max(0, Math.min(100, Math.round(Number(evt.percent !== undefined ? evt.percent : 100))));
    const muted = Boolean(evt.muted);
    lastHwVolPct = pct;
    console.info('[ohos-usb-vol] sys-volume -> DAC ' + pct + '% muted=' + muted + ' level=' + evt.level + '/' + evt.max + ' ok=' + Boolean(evt.ok) + ' db=' + evt.dbVal);
    const sysWin = mainWindow();
    if (sysWin && sysWin.webContents && !sysWin.webContents.isDestroyed()) {
      const meta = JSON.stringify({ percent: pct, volume: pct / 100, muted });
      sysWin.webContents.executeJavaScript(`(function(){
        try {
          var b = window.__foliaNativeHidBridge;
          if (b && typeof b.dispatch === 'function') return b.dispatch('sys-volume', ${meta});
        } catch (e) {}
        return null;
      })()`, true).catch(() => {});
    }
    return { ok: true, dispatched: 'sys-volume' };
  }
  if (action === 'raw') {
    console.info('[ohos-usb-hid] raw report: ' + (evt.rawHex || ''));
    return { ok: true, ignored: true };
  }
  const win = mainWindow();
  if (!win || !win.webContents || win.webContents.isDestroyed()) return { ok: false, error: 'no main window' };

  const syncHwVolume = (res) => {
    try {
      if (!res || typeof res !== 'object') return;
      const isMuteAction = action === 'toggle-mute' && typeof res.muted === 'boolean';
      const isVolAction = (action === 'volume-up' || action === 'volume-down') && typeof res.volume === 'number';
      if (!isMuteAction && !isVolAction) return;
      const muted = Boolean(res.muted);
      const pct = Math.max(0, Math.min(100, Math.round((typeof res.volume === 'number' ? res.volume : 1) * 100)));
      let hwOk = false;
      const m = loadNative();
      if (m && typeof m.setHardwareVolume === 'function') {
        let hasFU = Boolean(lastOpenInfo && lastOpenInfo.hasFeatureUnit);
        if (!lastOpenInfo) {
          const st = parseJson(m.getStatus(), null);
          hasFU = Boolean(st && st.hasFeatureUnit);
        }
        if (hasFU) {
          const parsed = setHardwareVolume(pct, muted);
          hwOk = Boolean(parsed && parsed.ok);
          if (hwOk) console.info('[ohos-usb-hid] syncHwVolume -> ' + JSON.stringify(parsed));
        }
      }
      // 在 ohaudio 共享/系统音频模式下（acClaimed=false），实时把 W2 物理音量键同步至活跃 libmpv 输出响度
      if (!hwOk && typeof global.__ohosHifiSetLiveVolume === 'function') {
        const lr = global.__ohosHifiSetLiveVolume(pct, muted);
        console.info('[ohos-usb-hid] syncLiveMpvVolume -> ' + JSON.stringify(lr));
      }
    } catch (e) {
      console.warn('[ohos-usb-hid] syncHwVolume err: ' + String(e));
    }
  };

  try {
    const safeAction = JSON.stringify(action);
    const metaJson = JSON.stringify({ usage: evt.usage || 0, source: evt.source || 'usb-hid' });
    // 优先直调主窗口注册的 FoliumHostActions 桥（真实驱动 Zustand 音量/播放/切歌）
    win.webContents.executeJavaScript(`(function(){
      try {
        var b = window.__foliaNativeHidBridge;
        if (b && typeof b.dispatch === 'function') {
          return { via: 'folium-bridge', res: b.dispatch(${safeAction}, ${metaJson}) };
        }
        return { via: 'none' };
      } catch (e) {
        return { via: 'error', error: String(e) };
      }
    })()`, true).then((out) => {
      if (out && out.via === 'folium-bridge' && out.res && out.res.ok) {
        syncHwVolume(out.res);
        console.info('[ohos-usb-hid] bridge -> ' + action + ' ' + JSON.stringify(out.res));
        return;
      }
      // 兜底：走旧的 remote-control-command / __ohosHidAdjustVolume 通道
      if (action === 'toggle-play') {
        const snap = global.__ohosRcSnapshot || {};
        const isPlaying = String(snap.playerState || '').toLowerCase() === 'playing';
        const nextCmd = isPlaying ? 'pause' : 'play';
        win.webContents.send('remote-control-command', { type: nextCmd });
        console.info('[ohos-usb-hid] fallback toggle-play -> ' + nextCmd);
      } else if (action === 'play' || action === 'pause' || action === 'stop' || action === 'next' || action === 'previous') {
        win.webContents.send('remote-control-command', { type: action === 'stop' ? 'pause' : action });
        console.info('[ohos-usb-hid] fallback cmd -> ' + action);
      } else if (action === 'volume-up' || action === 'volume-down' || action === 'toggle-mute') {
        const arg = action === 'toggle-mute' ? "'mute'" : (action === 'volume-up' ? '0.05' : '-0.05');
        win.webContents.executeJavaScript(`(function(){ try { if (typeof window.__ohosHidAdjustVolume === 'function') return window.__ohosHidAdjustVolume(${arg}); } catch(e){} return null; })()`, true)
          .then((vr) => { syncHwVolume(vr); })
          .catch(() => {});
        console.info('[ohos-usb-hid] fallback volume -> ' + action);
      }
    }).catch((err) => {
      console.warn('[ohos-usb-hid] dispatch js err: ' + String(err));
    });
    return { ok: true, dispatched: action };
  } catch (e) {
    console.warn('[ohos-usb-hid] dispatch err: ' + String(e));
    return { ok: false, error: String(e) };
  }
}

function pushStatusToast(text) {
  try {
    const win = mainWindow();
    if (!win || !win.webContents || win.webContents.isDestroyed()) return;
    const msgJson = JSON.stringify(String(text || ''));
    win.webContents.executeJavaScript(`(function(){
      try {
        if (typeof window.__foliaToast === 'function') { window.__foliaToast(${msgJson}, 'info'); return true; }
      } catch (e) {}
      return false;
    })()`, true).catch(() => {});
  } catch (_) {}
}

function claimAudioControl(claim, opts) {
  const want = Boolean(claim);
  const forWeb = Boolean(opts && opts.forWeb);
  if (!want && forWeb) {
    acYieldedForWeb = true;
  } else if (want) {
    acYieldedForWeb = false;
  }
  const m = loadNative();
  if (!m || typeof m.claimAudioControl !== 'function') return { ok: false, error: 'claimAudioControl unavailable' };
  const res = parseJson(m.claimAudioControl(want), { ok: false });
  const claimLogKey = [res && res.ok, res && res.acClaimed, res && res.stage, res && res.acClaimErrno].join('|');
  if ((opts && opts.verbose) || claimLogKey !== lastClaimLogKey) {
    lastClaimLogKey = claimLogKey;
    console.info('[ohos-usb-dac] claimAudioControl(' + want + ', forWeb=' + forWeb + ') -> ' + JSON.stringify(res));
  }
  if (want && res && res.acClaimed) {
    const stNow = getStatus();
    if (stNow && stNow.sysVolLoaded && typeof stNow.sysVolPercent === 'number' && stNow.sysVolPercent >= 0 && lastHwVolPct < 0) {
      dispatchHidAction({ action: 'sys-volume', percent: stNow.sysVolPercent, muted: Boolean(stNow.sysVolMuted), level: stNow.sysVolLevel, max: stNow.sysVolMax, ok: true, source: 'ohos-sys-vol-init' });
    } else {
      syncCurrentAppVolumeToHw();
    }
  }
  return res;
}

function syncCurrentAppVolumeToHw(overrideMuted) {
  try {
    const win = mainWindow();
    if (!win || !win.webContents || win.webContents.isDestroyed()) return;
    win.webContents.executeJavaScript(`(function(){
      try {
        var b = window.__foliaNativeHidBridge;
        if (b && typeof b.getVolume === 'function') return b.getVolume();
      } catch (e) {}
      return null;
    })()`, true).then((v) => {
      if (v && typeof v.volume === 'number' && Number.isFinite(v.volume)) {
        const pct = Math.max(0, Math.min(100, Math.round(v.volume * 100)));
        const muted = typeof overrideMuted === 'boolean' ? overrideMuted : Boolean(v.muted);
        const r = setHardwareVolume(pct, muted);
        console.info('[ohos-usb-dac] syncCurrentAppVolumeToHw(' + pct + '%, muted=' + muted + ') -> ' + JSON.stringify(r));
      }
    }).catch(() => {});
  } catch (_) {}
}

function autoPromptForDevice(devName, productName) {
  if (!devName || autoPromptInFlight || autoPromptedDevices.has(devName)) return false;
  const win = mainWindow();
  if (!win || !win.webContents || win.webContents.isDestroyed()) return false;
  autoPromptedDevices.add(devName);
  autoPromptInFlight = true;
  console.info('[ohos-usb-hid] auto-requesting USB permission for unauthorized device: ' + devName + ' (' + (productName || '') + ')');
  requestPermission(devName).then((res) => {
    if (res && res.granted) {
      console.info('[ohos-usb-hid] auto-requested USB permission GRANTED: ' + devName);
      pushStatusToast('已接管外置声卡 HID 按键联动');
    } else {
      console.info('[ohos-usb-hid] auto-requested USB permission denied/pending: ' + devName + ' -> ' + JSON.stringify(res));
    }
  }).catch((e) => {
    console.warn('[ohos-usb-hid] auto-request permission err: ' + String(e));
  }).finally(() => {
    autoPromptInFlight = false;
  });
  return true;
}

function autoPromptIfNeeded() {
  try {
    loadPrefs();
    const listed = listDevices();
    const devices = (listed && Array.isArray(listed.devices)) ? listed.devices : [];
    const present = new Set(devices.map((d) => d && d.deviceName).filter(Boolean));
    for (const k of Array.from(autoPromptedDevices)) {
      if (!present.has(k)) autoPromptedDevices.delete(k);
    }
    const permDev = pickPreferredDevice(devices, (d) => d.hasPermission && (d.hasHid || directModeEnabled));
    if (permDev) return false;
    const unauthDev = pickPreferredDevice(devices, (d) => !d.hasPermission && (d.hasHid || directModeEnabled));
    if (!unauthDev) return false;
    return autoPromptForDevice(unauthDev.deviceName, unauthDev.productName || '');
  } catch (e) {
    console.warn('[ohos-usb-hid] autoPromptIfNeeded err: ' + String(e));
    return false;
  }
}

let autoHidTimer = null;
function autoAttachAuthorizedHid() {
  try {
    loadPrefs();
    const ds = getDirectStatus();
    if (ds && (ds.state === 'starting' || ds.state === 'playing')) {
      return;
    }
    const st = getStatus();
    const listed = listDevices();
    const devices = (listed && Array.isArray(listed.devices)) ? listed.devices : [];

    // 清理已拔出设备的已弹窗记录，保证重新插拔后可再次自动弹窗授权
    const present = new Set(devices.map((d) => d && d.deviceName).filter(Boolean));
    for (const k of Array.from(autoPromptedDevices)) {
      if (!present.has(k)) autoPromptedDevices.delete(k);
    }

    // 热插拔自愈：若已打开但检测到断连，或当前 USB 列表里已无该设备名，立即释放旧句柄
    if (st && st.open) {
      const stillPresent = devices.some((d) => d && d.deviceName === st.deviceName);
      if (st.hidDisconnected || !stillPresent) {
        console.info('[ohos-usb-hid] stale/disconnected device released: ' + st.deviceName + ' disconnected=' + Boolean(st.hidDisconnected) + ' present=' + stillPresent);
        release({ keepDirectPref: true });
      }
    }

    if (devices.length === 0) {
      lastAttachAttempt = { deviceName: '', at: 0, failCount: 0 };
      autoPromptedDevices.clear();
      return;
    }
    const cur = getStatus();
    // 优先挂载已获得系统授权且包含 HID 接口的 USB 声卡（或用户开启直通时已授权的任意 USB DAC）
    const permDev = pickPreferredDevice(devices, (d) => d.hasPermission && (d.hasHid || directModeEnabled));
    if (!permDev) {
      lastAttachAttempt = { deviceName: '', at: 0, failCount: 0 };
      // 鸿蒙重装/重插后会重置 HasRight；检测到未授权声卡时自动拉起一次系统「允许访问此设备」弹窗
      const unauthDev = pickPreferredDevice(devices, (d) => !d.hasPermission && (d.hasHid || directModeEnabled));
      if (unauthDev) {
        autoPromptForDevice(unauthDev.deviceName, unauthDev.productName || '');
      }
      return;
    }
    if (lastAttachAttempt.deviceName !== permDev.deviceName) {
      lastAttachAttempt = { deviceName: permDev.deviceName, at: 0, failCount: 0 };
    }
    if (!cur.open || cur.deviceName !== permDev.deviceName || (permDev.hasHid && !cur.hidClaimed && !cur.hidKernelRebound)) {
      const now = Date.now();
      if (lastAttachAttempt.failCount > 0) {
        const backoffMs = Math.min(60000, 15000 * lastAttachAttempt.failCount);
        if (now - lastAttachAttempt.at < backoffMs) return;
      }
      const res = ensureOpen(permDev.deviceName);
      if (res && res.ok && (!permDev.hasHid || res.hidClaimed)) {
        lastAttachAttempt = { deviceName: permDev.deviceName, at: now, failCount: 0 };
        console.info('[ohos-usb-hid] auto-attached authorized USB device: ' + permDev.deviceName + ' hidClaimed=' + res.hidClaimed + ' hidMode=' + (res.hidMode || ''));
        if (directModeEnabled && !acYieldedForWeb && res.acClaimed && typeof global.__ohosHifiOnDirectModeChanged === 'function') {
          try { global.__ohosHifiOnDirectModeChanged(true); } catch (_) {}
        }
      } else {
        lastAttachAttempt = { deviceName: permDev.deviceName, at: now, failCount: lastAttachAttempt.failCount + 1 };
        console.info('[ohos-usb-hid] auto-attach retry backoff #' + lastAttachAttempt.failCount + ' for ' + permDev.deviceName + ': hidClaimed=' + Boolean(res && res.hidClaimed));
      }
    } else if (directModeEnabled && !acYieldedForWeb && cur.open && !cur.acClaimed) {
      const r = claimAudioControl(true);
      if (r && r.acClaimed) {
        acHealState.streak = 0;
        if (typeof global.__ohosHifiOnDirectModeChanged === 'function') {
          try { global.__ohosHifiOnDirectModeChanged(true); } catch (_) {}
        }
      } else if (r && (r.stage === 'no_ac_interface' || r.stage === 'not_open')) {
        acHealState.streak += 1;
        const nowMs = Date.now();
        if (acHealState.streak >= 2 && nowMs - acHealState.at >= Math.min(60000, 15000 * (acHealState.streak - 1))) {
          acHealState.at = nowMs;
          console.info('[ohos-usb-dac] AC self-heal reopen #' + acHealState.streak + ' stage=' + r.stage + ' cfgDescRc=' + r.cfgDescRc + ' cfgDescErrno=' + r.cfgDescErrno);
          release({ keepDirectPref: true });
          ensureOpen(permDev.deviceName);
        }
      }
    }
  } catch (e) {
    console.warn('[ohos-usb-hid] autoAttach err: ' + String(e));
  }
}

function installMediaKeyFallback() {
  if (fallbackInstalled) return;
  fallbackInstalled = true;
  const map = {
    MediaPlayPause: 'toggle-play',
    MediaPlay: 'play',
    MediaPause: 'pause',
    MediaStop: 'pause',
    MediaTrackNext: 'next',
    MediaTrackPrevious: 'previous',
    AudioVolumeUp: 'volume-up',
    VolumeUp: 'volume-up',
    AudioVolumeDown: 'volume-down',
    VolumeDown: 'volume-down',
    AudioVolumeMute: 'toggle-mute',
    VolumeMute: 'toggle-mute',
  };
  const attach = (wc) => {
    if (!wc || wc.isDestroyed() || wc.__ohosMediaKeyAttached) return;
    wc.__ohosMediaKeyAttached = true;
    wc.on('before-input-event', (event, input) => {
      if (!input || input.type !== 'keyDown') return;
      try {
        const u = wc.getURL() || '';
        if (u && (u.includes('remote=1') || (!u.startsWith('file://') && !u.includes('index.html')))) return;
      } catch (_) {
        return;
      }
      const action = map[input.key] || map[input.code];
      if (!action) return;
      if (action === 'volume-up' || action === 'volume-down' || action === 'toggle-mute') {
        const stNow = getStatus();
        if (stNow && stNow.open && stNow.acClaimed && stNow.sysVolLoaded) {
          return;
        }
      }
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      dispatchHidAction({ action, source: 'before-input-event', key: input.key });
    });
  };
  app.on('web-contents-created', (_e, wc) => attach(wc));
  for (const w of BrowserWindow.getAllWindows()) {
    try { attach(w.webContents); } catch (_) {}
  }
  if (!autoHidTimer) {
    autoHidStartTimer = setTimeout(() => {
      autoHidStartTimer = null;
      autoAttachAuthorizedHid();
    }, 3500);
    if (autoHidStartTimer && typeof autoHidStartTimer.unref === 'function') autoHidStartTimer.unref();
    autoHidTimer = setInterval(autoAttachAuthorizedHid, 5000);
    if (autoHidTimer && typeof autoHidTimer.unref === 'function') autoHidTimer.unref();
  }
  app.once('before-quit', () => {
    if (autoHidStartTimer) {
      clearTimeout(autoHidStartTimer);
      autoHidStartTimer = null;
    }
    if (autoHidTimer) {
      clearInterval(autoHidTimer);
      autoHidTimer = null;
    }
    try { release({ keepDirectPref: true }); } catch (_) {}
  });
  console.info('[ohos-usb-dac] MediaKey fallback & auto HID attach installed');
}

function listDevices() {
  const m = loadNative();
  if (!m) return { ok: false, devices: [], error: nativeLoadErr || 'libohos_usb_dac unavailable' };
  const res = parseJson(m.listUsbAudioDevices(), { ok: false, devices: [] });
  if (res && res.rc === 14400004) {
    return Object.assign({}, res, {
      ok: true,
      usbServiceStandby: true,
      hint: '系统 USB 服务待机中（未插外置 USB DAC 时属正常状态；插入 USB 声卡后会自动唤醒并可申请独占授权）',
    });
  }
  return res;
}

async function requestPermission(deviceName) {
  const m = loadNative();
  if (!m) return { ok: false, granted: false, error: nativeLoadErr || 'libohos_usb_dac unavailable' };
  let target = deviceName;
  if (!target) {
    const listed = listDevices();
    if (listed && listed.usbServiceStandby && (!listed.devices || listed.devices.length === 0)) {
      return { ok: false, granted: false, error: '当前未检测到已接入的外置 USB 声卡（请插入 USB DAC 后重试）' };
    }
    if (listed && Array.isArray(listed.devices) && listed.devices.length > 0) {
      target = listed.devices[0].deviceName;
    }
  }
  if (!target) return { ok: false, granted: false, error: '未检测到外置 USB 声卡' };
  const raw = await m.requestUsbPermission(String(target));
  const res = parseJson(raw, { ok: false, granted: false });
  console.info('[ohos-usb-dac] requestPermission(' + target + ') -> ' + JSON.stringify(res));
  if (res && res.granted) {
    const opened = ensureOpen(target);
    loadPrefs();
    if (preferredDeviceName !== target) {
      preferredDeviceName = String(target);
      if (directModeEnabled) savePrefs();
    }
    if (opened && opened.ok && directModeEnabled && !acYieldedForWeb && opened.acClaimed && typeof global.__ohosHifiOnDirectModeChanged === 'function') {
      try { global.__ohosHifiOnDirectModeChanged(true); } catch (_) {}
    }
  }
  return res;
}

function ensureOpen(deviceName, forcedOnce) {
  const m = loadNative();
  if (!m) return { ok: false, error: nativeLoadErr };
  let target = deviceName;
  if (!target) {
    const listed = listDevices();
    const permDev = listed && Array.isArray(listed.devices) ? listed.devices.find((d) => d.hasPermission) : null;
    if (permDev) target = permDev.deviceName;
  }
  if (!target) return { ok: false, error: 'no authorized usb dac' };
  loadPrefs();
  const openArgs = () => m.openExclusiveDevice(String(target), (jsonStr) => {
    const evt = parseJson(jsonStr, null);
    if (evt) dispatchHidAction(evt);
  }, Boolean(directModeEnabled && !acYieldedForWeb));
  let raw = openArgs();
  let res = parseJson(raw, { ok: false });
  if (!forcedOnce && res && res.ok && res.alreadyOpen && directModeEnabled
    && (res.uacVersion === 0 || res.altSettingsCount === 0 || (typeof res.acInterface === 'number' && res.acInterface < 0))) {
    console.info('[ohos-usb-dac] ensureOpen: device open but descriptor missing, forcing one reopen: ' + JSON.stringify({ uacVersion: res.uacVersion, altSettingsCount: res.altSettingsCount, acInterface: res.acInterface }));
    try { if (typeof m.directStop === 'function') m.directStop(); } catch (_) {}
    try { m.closeExclusiveDevice(); } catch (_) {}
    raw = openArgs();
    res = parseJson(raw, { ok: false });
  }
  if (res && res.ok) {
    lastOpenInfo = (res.alreadyOpen && lastOpenInfo) ? Object.assign({}, lastOpenInfo, res) : res;
    if (directModeEnabled && !acYieldedForWeb && res.acClaimed) {
      const stNow = getStatus();
      if (stNow && stNow.sysVolLoaded && typeof stNow.sysVolPercent === 'number' && stNow.sysVolPercent >= 0 && lastHwVolPct < 0) {
        dispatchHidAction({ action: 'sys-volume', percent: stNow.sysVolPercent, muted: Boolean(stNow.sysVolMuted), level: stNow.sysVolLevel, max: stNow.sysVolMax, ok: true, source: 'ohos-sys-vol-init' });
      } else {
        syncCurrentAppVolumeToHw();
      }
    }
  }
  console.info('[ohos-usb-dac] ensureOpen(' + target + ') -> ' + JSON.stringify(res));
  return res;
}

function startDirectStream(sampleRate = 48000, channels = 2, bitDepth = 32) {
  const m = loadNative();
  if (!m || !directModeEnabled) return { ok: false, error: 'direct mode disabled' };
  try { fs.mkdirSync(path.dirname(FIFO_PATH), { recursive: true }); } catch (_) {}
  const st = getStatus();
  if (!st.open) {
    const opened = ensureOpen();
    if (!opened.ok) return opened;
  }
  const res = parseJson(m.startPcmIsoStream(FIFO_PATH, Number(sampleRate), Number(channels), Number(bitDepth)), { ok: false });
  console.info('[ohos-usb-dac] startDirectStream -> ' + JSON.stringify(res));
  return res;
}

function stopDirectStream() {
  const m = loadNative();
  if (!m) return { ok: false };
  return parseJson(m.stopPcmIsoStream(), { ok: false });
}

function release(opts) {
  const keepDirectPref = Boolean(opts && opts.keepDirectPref);
  acYieldedForWeb = false;
  lastHwVolPct = -1;
  acHealState.streak = 0;
  acHealState.at = 0;
  if (!keepDirectPref) {
    directModeEnabled = false;
    savePrefs();
    if (typeof global.__ohosHifiOnDirectModeChanged === 'function') {
      try { global.__ohosHifiOnDirectModeChanged(false); } catch (_) {}
    }
  }
  lastOpenInfo = null;
  const m = loadNative();
  if (!m) return { ok: false };
  try { if (typeof m.directStop === 'function') m.directStop(); } catch (_) {}
  return parseJson(m.closeExclusiveDevice(), { ok: false });
}

function probeFfDecoder() {
  const m = loadNative();
  if (!m || typeof m.probeFfDecoder !== 'function') return { ok: false, loaded: false, symbolsOk: false, error: nativeLoadErr || 'probeFfDecoder unavailable' };
  return parseJson(m.probeFfDecoder(), { ok: false, loaded: false, symbolsOk: false, error: 'parse fail' });
}

function directPlayUrl(url, headersJson, startSec) {
  const m = loadNative();
  if (!m || typeof m.directPlayUrl !== 'function') return { ok: false, error: 'directPlayUrl unavailable' };
  return parseJson(m.directPlayUrl(String(url || ''), String(headersJson || ''), Number(startSec || 0)), { ok: false, error: 'parse fail' });
}

function directSetPaused(paused) {
  const m = loadNative();
  if (!m || typeof m.directSetPaused !== 'function') return { ok: false };
  return parseJson(m.directSetPaused(Boolean(paused)), { ok: false });
}

function directSeek(sec) {
  const m = loadNative();
  if (!m || typeof m.directSeek !== 'function') return { ok: false };
  return parseJson(m.directSeek(Number(sec || 0)), { ok: false });
}

function directSetLoop(loop) {
  const m = loadNative();
  if (!m || typeof m.directSetLoop !== 'function') return { ok: false };
  return parseJson(m.directSetLoop(Boolean(loop)), { ok: false });
}

function directStop() {
  const m = loadNative();
  if (!m || typeof m.directStop !== 'function') return { ok: false };
  return parseJson(m.directStop(), { ok: false });
}

function getDirectStatus() {
  const m = loadNative();
  if (!m || typeof m.getDirectStatus !== 'function') {
    return { state: 'idle', timePos: 0, duration: 0, paused: false, eofReached: false, codec: '', inSampleRate: 0, inFormat: '', inChannels: 2, inBits: 0, lockedSampleRate: 0, outFormat: '', outBits: 0, activeAlt: 0, fbRateHz: 0, fbPackets: 0, isoPacketsSent: 0, underruns: 0, hwVolumeDb: null, acClaimed: false, asClaimed: false, lastDirectError: nativeLoadErr || '' };
  }
  return parseJson(m.getDirectStatus(), { state: 'idle', lastDirectError: 'parse fail' });
}

function isDirectReady() {
  loadPrefs();
  if (!directModeEnabled) return false;
  const m = loadNative();
  if (!m) return false;
  const ff = probeFfDecoder();
  if (!ff || !ff.ok) return false;
  const base = parseJson(m.getStatus(), { open: false });
  if (!base.open) {
    const listed = listDevices();
    const devices = (listed && Array.isArray(listed.devices)) ? listed.devices : [];
    const exactDev = preferredDeviceName
      ? devices.find((d) => d && d.deviceName === preferredDeviceName && d.hasPermission)
      : null;
    const targetDev = exactDev || devices.find((d) => d && d.hasPermission) || null;
    if (!targetDev) return false;
    const opened = ensureOpen(targetDev.deviceName);
    if (!opened || !opened.ok) return false;
    if (preferredDeviceName !== targetDev.deviceName) {
      preferredDeviceName = targetDev.deviceName;
      savePrefs();
      console.info('[ohos-usb-dac] updated preferredDeviceName -> ' + preferredDeviceName);
    }
  }
  return true;
}

async function setDirectEnabled(enabled, deviceName, opts) {
  loadPrefs();
  if (!enabled) {
    acYieldedForWeb = false;
    directModeEnabled = false;
    savePrefs();
    directStop();
    stopDirectStream();
    for (let waited = 0; waited < 250; waited += 25) {
      const ds = getDirectStatus();
      if (!ds || (!ds.asClaimed && ds.state !== 'playing' && ds.state !== 'starting')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    claimAudioControl(false);
    if (typeof global.__ohosHifiOnDirectModeChanged === 'function') {
      try { global.__ohosHifiOnDirectModeChanged(false); } catch (_) {}
    }
    return { ok: true, directModeEnabled: false, status: getStatus() };
  }
  const forWebActive = Boolean(opts && opts.forWebActive);
  const prevDirect = directModeEnabled;
  const prevYielded = acYieldedForWeb;
  acYieldedForWeb = forWebActive;
  const perm = await requestPermission(deviceName);
  if (!perm || !perm.granted) {
    directModeEnabled = prevDirect && !forWebActive ? prevDirect : false;
    acYieldedForWeb = prevYielded;
    savePrefs();
    return { ok: false, directModeEnabled, permission: perm, error: (perm && perm.error) || '未获得 USB 设备访问授权' };
  }
  preferredDeviceName = String(deviceName || perm.deviceName || preferredDeviceName || '');
  directModeEnabled = true;
  savePrefs();
  const opened = ensureOpen(preferredDeviceName || perm.deviceName);
  if (!opened || !opened.ok) {
    directModeEnabled = false;
    acYieldedForWeb = false;
    savePrefs();
    return { ok: false, directModeEnabled: false, permission: perm, error: (opened && opened.error) || '打开 USB 声卡独占句柄失败' };
  }
  if (forWebActive) {
    claimAudioControl(false, { forWeb: true });
    console.info('[ohos-usb-dac] setDirectEnabled(true, forWebActive=true) -> keeping AC released for online Web Audio');
    return { ok: true, directModeEnabled: true, permission: perm, acClaimed: false, acClaimOk: false, acYieldedForWeb: true, status: getStatus() };
  }
  const cr = opened.acClaimed ? { ok: true, acClaimed: true } : claimAudioControl(true, { verbose: true });
  let finalClaim = cr;
  if (!cr || !cr.acClaimed) {
    release({ keepDirectPref: true });
    ensureOpen(preferredDeviceName || perm.deviceName, true);
    finalClaim = claimAudioControl(true, { verbose: true });
    if (!finalClaim || !finalClaim.acClaimed) {
      pushStatusToast('USB 独占未能接管声卡控制接口（' + ((finalClaim && finalClaim.stage) || '') + ((finalClaim && finalClaim.acClaimErrno) ? ' errno=' + finalClaim.acClaimErrno : '') + '）');
    }
  }
  if (typeof global.__ohosHifiOnDirectModeChanged === 'function') {
    try { global.__ohosHifiOnDirectModeChanged(true); } catch (_) {}
  }
  const claimOk = Boolean(finalClaim && finalClaim.acClaimed);
  const out = { ok: true, directModeEnabled: true, permission: perm, acClaim: finalClaim, acClaimOk: claimOk, status: getStatus() };
  if (!claimOk) out.warning = 'USB 独占已开启，但未能接管声卡控制接口（音量/静音可能不可控）';
  return out;
}

function setHardwareVolume(percent, muted) {
  const m = loadNative();
  if (!m || typeof m.setHardwareVolume !== 'function') return { ok: false, error: nativeLoadErr || 'unavailable' };
  const num = Number(percent);
  if (!Number.isFinite(num)) return { ok: false, error: 'invalid percent' };
  const pct = Math.max(0, Math.min(100, Math.round(num)));
  lastHwVolPct = pct;
  const isMuted = typeof muted === 'boolean' ? muted : pct === 0;
  return parseJson(m.setHardwareVolume(pct, isMuted), { ok: false });
}

function getStatus() {
  loadPrefs();
  const m = loadNative();
  const base = m ? parseJson(m.getStatus(), { ok: false }) : { ok: false, usbLibLoaded: false, error: nativeLoadErr };
  const ff = probeFfDecoder();
  return Object.assign({}, base, {
    directModeEnabled,
    preferredDeviceName,
    ffReady: Boolean(ff && ff.ok),
    ffError: (ff && ff.error) || '',
    direct: getDirectStatus(),
    fifoPath: FIFO_PATH,
    lastHidEvent,
    lastOpenInfo,
  });
}

const exportedApi = {
  FIFO_PATH,
  listDevices,
  requestPermission,
  ensureOpen,
  startDirectStream,
  stopDirectStream,
  release,
  setDirectEnabled,
  getStatus,
  claimAudioControl,
  setHardwareVolume,
  syncCurrentAppVolumeToHw,
  getLastHwVolPct: () => lastHwVolPct,
  dispatchHidAction,
  installMediaKeyFallback,
  autoPromptIfNeeded,
  isDirectEnabled: () => { loadPrefs(); return directModeEnabled; },
  isDirectReady,
  probeFfDecoder,
  directPlayUrl,
  directSetPaused,
  directSeek,
  directSetLoop,
  directStop,
  getDirectStatus,
};
global.__ohosUsbDacApi = exportedApi;
global.__ohosUsbDac = exportedApi;

module.exports = exportedApi;
