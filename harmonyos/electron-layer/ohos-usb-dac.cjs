// 鸿蒙 7 (API 26.0.1) 真 USB DAC 独占授权、UAC1/UAC2 硬件直通与外接声卡 HID 按键联动桥。
'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const FIFO_PATH = '/data/storage/el2/base/temp/folia_usb_dac.pcm';
let nativeMod = null;
let nativeLoadErr = '';
let directModeEnabled = false;
let fallbackInstalled = false;
let lastHidEvent = null;
let lastOpenInfo = null;

function loadNative() {
  if (nativeMod) return nativeMod;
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

function dispatchHidAction(evt) {
  if (!evt || !evt.action) return { ok: false };
  const action = String(evt.action);
  lastHidEvent = Object.assign({ at: Date.now() }, evt);
  if (action === 'raw') {
    console.info('[ohos-usb-hid] raw report: ' + (evt.rawHex || ''));
    return { ok: true, ignored: true };
  }
  const win = mainWindow();
  if (!win || !win.webContents || win.webContents.isDestroyed()) return { ok: false, error: 'no main window' };

  const syncHwVolume = (res) => {
    try {
      if (!res || typeof res !== 'object') return;
      const m = loadNative();
      if (!m || typeof m.setHardwareVolume !== 'function') return;
      if (!lastOpenInfo || !lastOpenInfo.hasFeatureUnit) return;
      if (action === 'toggle-mute' && typeof res.muted === 'boolean') {
        const pct = res.muted ? 0 : Math.round((typeof res.volume === 'number' ? res.volume : 1) * 100);
        m.setHardwareVolume(pct);
      } else if ((action === 'volume-up' || action === 'volume-down') && typeof res.volume === 'number') {
        m.setHardwareVolume(Math.round(res.volume * 100));
      }
    } catch (_) {}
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

let autoHidTimer = null;
function autoAttachAuthorizedHid() {
  try {
    const st = getStatus();
    if (st && st.open && st.hidClaimed) return;
    const listed = listDevices();
    if (!listed || !Array.isArray(listed.devices) || listed.devices.length === 0) return;
    // 只挂载已获得系统授权且包含 HID 接口的 USB 声卡，绝不抢占 Audio 接口 0/1
    const permDev = listed.devices.find((d) => d && d.hasPermission && d.hasHid);
    if (!permDev) return;
    const res = ensureOpen(permDev.deviceName);
    if (res && res.ok) {
      console.info('[ohos-usb-hid] auto-attached authorized HID device: ' + permDev.deviceName + ' hidClaimed=' + res.hidClaimed);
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
  };
  const attach = (wc) => {
    if (!wc || wc.isDestroyed() || wc.__ohosMediaKeyAttached) return;
    wc.__ohosMediaKeyAttached = true;
    wc.on('before-input-event', (_event, input) => {
      if (!input || input.type !== 'keyDown') return;
      const action = map[input.key] || map[input.code];
      if (!action) return;
      dispatchHidAction({ action, source: 'before-input-event', key: input.key });
    });
  };
  app.on('web-contents-created', (_e, wc) => attach(wc));
  for (const w of BrowserWindow.getAllWindows()) {
    try { attach(w.webContents); } catch (_) {}
  }
  if (!autoHidTimer) {
    setTimeout(autoAttachAuthorizedHid, 5000);
    autoHidTimer = setInterval(autoAttachAuthorizedHid, 12000);
  }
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
    ensureOpen(target);
  }
  return res;
}

function ensureOpen(deviceName) {
  const m = loadNative();
  if (!m) return { ok: false, error: nativeLoadErr };
  let target = deviceName;
  if (!target) {
    const listed = listDevices();
    const permDev = listed && Array.isArray(listed.devices) ? listed.devices.find((d) => d.hasPermission) : null;
    if (permDev) target = permDev.deviceName;
  }
  if (!target) return { ok: false, error: 'no authorized usb dac' };
  const raw = m.openExclusiveDevice(String(target), (jsonStr) => {
    const evt = parseJson(jsonStr, null);
    if (evt) dispatchHidAction(evt);
  });
  const res = parseJson(raw, { ok: false });
  if (res && res.ok) lastOpenInfo = res;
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

function release() {
  directModeEnabled = false;
  lastOpenInfo = null;
  const m = loadNative();
  if (!m) return { ok: false };
  return parseJson(m.closeExclusiveDevice(), { ok: false });
}

async function setDirectEnabled(enabled, deviceName) {
  if (!enabled) {
    directModeEnabled = false;
    stopDirectStream();
    return { ok: true, directModeEnabled: false, status: getStatus() };
  }
  const perm = await requestPermission(deviceName);
  if (!perm || !perm.granted) {
    directModeEnabled = false;
    return { ok: false, directModeEnabled: false, permission: perm, error: '未获得 USB 设备访问授权' };
  }
  directModeEnabled = true;
  return { ok: true, directModeEnabled: true, permission: perm, status: getStatus() };
}

function getStatus() {
  const m = loadNative();
  const base = m ? parseJson(m.getStatus(), { ok: false }) : { ok: false, usbLibLoaded: false, error: nativeLoadErr };
  return Object.assign({}, base, {
    directModeEnabled,
    fifoPath: FIFO_PATH,
    lastHidEvent,
    lastOpenInfo,
  });
}

module.exports = {
  FIFO_PATH,
  listDevices,
  requestPermission,
  ensureOpen,
  startDirectStream,
  stopDirectStream,
  release,
  setDirectEnabled,
  getStatus,
  dispatchHidAction,
  installMediaKeyFallback,
  isDirectEnabled: () => directModeEnabled,
};
