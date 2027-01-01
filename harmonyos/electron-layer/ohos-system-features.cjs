// 鸿蒙 7（API 26）全量系统特性统一汇聚、原生 NDK 调度与智能省电管理。
'use strict';

const { app, BrowserWindow, clipboard, ipcMain, nativeTheme, screen } = require('electron');

let installed = false;
let ipcInstalled = false;
let powerSaveMode = 'normal';
let nativeKit = null;
let nativeKitTried = false;
let nativeKitErr = '';
let staticCache = null;
let staticCacheAt = 0;
let lastCastPickerAt = 0;

let atomicTmpSeq = 0;

function writeFileAtomic(fs, path, filePath, data, enc) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${++atomicTmpSeq}`;
  try {
    if (enc) fs.writeFileSync(tmpPath, data, enc);
    else fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw e;
  }
}

function resolveSafeChildPath(path, rootDir, rel) {
  const normalized = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  if (normalized.split('/').some((seg) => seg === '..')) return null;
  const resolvedRoot = path.resolve(rootDir);
  const resolved = path.resolve(resolvedRoot, normalized);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  if (resolved === resolvedRoot || !resolved.startsWith(prefix)) return null;
  return resolved;
}

function loadNativeKit() {
  if (nativeKit) return nativeKit;
  if (nativeKitTried) return null;
  nativeKitTried = true;
  const candidates = [
    '/data/storage/el1/bundle/libs/arm64/libohos_native_kit.so',
  ];
  for (const p of candidates) {
    try {
      const m = { exports: {} };
      process.dlopen(m, p);
      nativeKit = m.exports;
      console.info('[ohos-sys-features] libohos_native_kit.so loaded OK from ' + p);
      return nativeKit;
    } catch (e) {
      nativeKitErr = String((e && e.message) || e);
    }
  }
  return null;
}

function callJson(fnName, ...args) {
  const nk = loadNativeKit();
  if (!nk || typeof nk[fnName] !== 'function') {
    return { ok: false, error: nativeKitErr || (fnName + ' unavailable') };
  }
  try {
    const raw = nk[fnName](...args);
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function isMainAppWindow(w) {
  if (!w || w.isDestroyed() || !w.webContents || w.webContents.isDestroyed()) return false;
  try {
    const u = w.webContents.getURL() || '';
    if (u.includes('remote=1')) return false;
    return !u || u.includes('index.html') || u.includes('perfCheck=1');
  } catch (_) {
    return false;
  }
}

function hasVisibleMainWindow() {
  return BrowserWindow.getAllWindows().some((w) => {
    if (!isMainAppWindow(w)) return false;
    try { return w.isVisible() && !w.isMinimized(); } catch (_) { return false; }
  });
}

function mainWindow() {
  const wins = BrowserWindow.getAllWindows().filter((w) => w && !w.isDestroyed());
  for (const w of wins) {
    try {
      const u = w.webContents.getURL() || '';
      if (u.includes('index.html') && !u.includes('remote=1') && !u.includes('perfCheck=1')) return w;
    } catch (_) {}
  }
  return wins.find((w) => {
    try { return !(w.webContents.getURL() || '').includes('remote=1'); } catch (_) { return false; }
  }) || null;
}

function setPowerMode(mode) {
  if (powerSaveMode === mode) return;
  powerSaveMode = mode;
  if (mode === 'eco') {
    callJson('setExpectedFps', 15, 30, 30);
    callJson('reportPerfScene', 8, 0, 3);
  } else {
    const hz = (global.__ohosDisplayHz && global.__ohosDisplayHz.hz) || 120;
    const cap = Math.min(144, Math.max(60, hz));
    callJson('setExpectedFps', 60, cap, cap);
    callJson('reportPerfScene', 8, 1, 3);
  }
  const targetFps = mode === 'eco' ? 15 : 0;
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w || w.isDestroyed() || !w.webContents || w.webContents.isDestroyed()) continue;
    try {
      if (typeof w.webContents.setFrameRate === 'function') {
        if (targetFps > 0) {
          w.webContents.setFrameRate(targetFps);
        } else {
          const hz = (global.__ohosDisplayHz && global.__ohosDisplayHz.hz) || 120;
          w.webContents.setFrameRate(Math.min(144, Math.max(60, hz)));
        }
      }
    } catch (_) {}
  }
}

function getOverview() {
  const now = Date.now();
  if (!staticCache || now - staticCacheAt > 30000) {
    staticCache = {
      probe: callJson('probeAllHarmony7'),
      device: callJson('getDeviceInfo'),
      display: callJson('getDisplayInfo'),
      allDisplays: callJson('getAllDisplays'),
      density: callJson('getWindowDensity'),
      localDeviceName: (() => {
        const localDev = callJson('getLocalDeviceName');
        return localDev && localDev.name ? localDev.name : '';
      })(),
      audioSuite: callJson('probeAudioSuite'),
      sensors: callJson('getSensorsInfo'),
    };
    staticCacheAt = now;
  }
  const winState = callJson('getWindowState');
  const paste = callJson('getPasteboardInfo');
  const lastColor = callJson('getLastPickedColor');
  const w = mainWindow();
  const alwaysOnTop = w ? (() => { try { return w.isAlwaysOnTop(); } catch (_) { return false; } })() : false;
  const route = global.__audioRouteInfo || { availableTypes: [2], currentType: 2 };
  const snap = global.__ohosRcSnapshot || null;
  const ff = global.__ohosFfmpegBridge ? global.__ohosFfmpegBridge.getStatus() : null;
  return {
    ok: true,
    powerSaveMode,
    probe: staticCache.probe,
    device: staticCache.device,
    localDeviceName: staticCache.localDeviceName,
    display: staticCache.display,
    allDisplays: staticCache.allDisplays,
    displayHz: global.__ohosDisplayHz || null,
    window: Object.assign({}, winState, { alwaysOnTop }),
    density: staticCache.density,
    pasteboard: paste,
    audioSuite: staticCache.audioSuite,
    sensors: staticCache.sensors,
    lastPickedColor: lastColor,
    audioRoute: route,
    avSession: snap ? {
      title: snap.title || '',
      artist: snap.artist || '',
      playing: String(snap.playerState || '').toLowerCase() === 'playing',
      isLiked: Boolean(snap.isLiked),
      loopMode: snap.loopMode || 'off',
    } : null,
    ffmpeg: ff,
  };
}

function getHarmonyFeatures() {
  let displayHz = 0;
  let maxHz = 0;
  try {
    const d = screen.getPrimaryDisplay();
    displayHz = Number(d.displayFrequency || d.refreshRate || 0);
  } catch (_) {}
  if (global.__ohosDisplayHz) {
    displayHz = global.__ohosDisplayHz.hz || displayHz;
    maxHz = global.__ohosDisplayHz.maxHz || displayHz;
  }
  const ff = global.__ohosFfmpegBridge ? global.__ohosFfmpegBridge.getStatus() : null;
  const ov = getOverview();
  const p = ov.probe || {};
  const libs = p.libs || {};
  const devLabel = [ov.localDeviceName, ov.device && (ov.device.marketName || ov.device.productModel)].filter(Boolean).join(' · ') || 'HarmonyOS Device';
  const dispCount = (ov.allDisplays && ov.allDisplays.count) || 1;
  const hdrCount = (ov.display && ov.display.hdrCount) || 0;
  const csCount = (ov.display && ov.display.colorSpaceCount) || 0;
  const sensorCount = (ov.sensors && ov.sensors.count) || 0;
  const soloist = p.soloist || { min: 60, max: 120, expected: 120 };

  return {
    os: (ov.device && ov.device.osFullName) || 'HarmonyOS 7 (API 26)',
    platform: process.platform,
    nativeReadyCount: p.readyCount || 0,
    nativeTotalCount: p.totalCount || 12,
    features: [
      { id: 'device-info', name: '原生设备与系统信息', status: libs.deviceInfo ? 'ok' : 'warn', detail: devLabel + ' · API ' + ((ov.device && ov.device.sdkApiVersion) || 26) },
      { id: 'freeform-window', name: '自由多窗沉浸控制', status: 'ok', detail: '自动隐藏系统三键 + 自绘 2.5s 自动隐藏 + 置顶悬浮' },
      { id: 'keep-screen-on', name: '播放常亮防熄屏', status: libs.windowManager ? 'ok' : 'warn', detail: 'OH_WindowManager_SetWindowKeepScreenOn · ' + (ov.window.keepScreenOn ? '已开启' : '未开启') },
      { id: 'privacy-window', name: '窗口隐私防截屏', status: libs.windowManager ? 'ok' : 'warn', detail: 'OH_WindowManager_SetWindowPrivacyMode · ' + (ov.window.privacyMode ? '已保护' : '关闭') },
      { id: 'window-brightness', name: '窗口独立亮度调节', status: libs.windowManager ? 'ok' : 'warn', detail: 'OH_WindowManager_SetWindowBrightness · ' + (ov.window.brightness >= 0 ? Math.round(ov.window.brightness * 100) + '%' : '跟随系统') },
      { id: 'status-nav-bar', name: '状态栏 / 导航条沉浸', status: libs.windowManager ? 'ok' : 'warn', detail: '状态栏 ' + (ov.window.statusBarVisible ? '显' : '隐') + ' / 导航条 ' + (ov.window.navBarVisible ? '显' : '隐') },
      { id: 'window-density', name: 'API 26 实时 DPI 密度', status: ov.density && ov.density.ok ? 'ok' : 'warn', detail: ov.density && ov.density.ok ? ('默认 ' + ov.density.defaultDensity + ' / 系统 ' + ov.density.systemDensity) : '动态适配中' },
      { id: 'transparent-blur', name: '官方透明底 / 毛玻璃', status: 'ok', detail: '已解除假玻璃劫持，按 Win/Mac 官方语义透出桌面' },
      { id: 'color-mode', name: '系统深浅色实时同步', status: 'ok', detail: 'nativeTheme=' + nativeTheme.themeSource + ' (dark=' + nativeTheme.shouldUseDarkColors + ')' },
      { id: 'ltpo-refresh', name: 'LTPO 高刷与智能省电', status: 'ok', detail: (displayHz ? displayHz + 'Hz' : '自适应') + (maxHz && maxHz !== displayHz ? ' / 最高 ' + maxHz + 'Hz' : '') + ' · ' + powerSaveMode },
      { id: 'display-soloist', name: 'DisplaySoloist 动态可变帧率', status: libs.displaySoloist ? 'ok' : 'warn', detail: '目标 ' + soloist.min + '~' + soloist.max + 'Hz（期望 ' + soloist.expected + 'Hz）' },
      { id: 'multi-display-hdr', name: '多屏枚举 / HDR / 广色域', status: libs.displayManager ? 'ok' : 'warn', detail: dispCount + ' 块屏 · HDR ' + hdrCount + ' 档 · 色域 ' + csCount + ' 种' },
      { id: 'fastkit-sched', name: 'FASTKit API 26 内核调度优化', status: libs.fastKit ? 'ok' : 'warn', detail: '播放/动画/转场/编解码性能提示通道' },
      { id: 'color-picker', name: '系统全局取色器 (GCP)', status: libs.colorPicker ? 'ok' : 'warn', detail: ov.lastPickedColor && ov.lastPickedColor.ok ? ('已取色 ' + ov.lastPickedColor.hex) : '支持屏幕取色实时换肤' },
      { id: 'pasteboard-sync', name: '跨设备剪贴板感知', status: libs.pasteboard ? 'ok' : 'warn', detail: ov.pasteboard && ov.pasteboard.ok ? (ov.pasteboard.isRemote ? '远端剪贴板' : '本地剪贴板') : '已就绪' },
      { id: 'super-device', name: '超级终端本地设备识别', status: libs.deviceManager ? 'ok' : 'warn', detail: ov.localDeviceName || '已连接 DeviceManager' },
      { id: 'avsession', name: 'AVSession 媒体播控卡片', status: 'ok', detail: '锁屏/控制中心/蓝牙耳机实时同步' },
      { id: 'avcast-picker', name: 'AVCastPicker 官方音频投放', status: 'ok', detail: '底栏/设置/硬件中心一键弹出投播卡片' },
      { id: 'continuable', name: 'Continuable 跨设备接续', status: 'ok', detail: '携带曲目与进度无缝流转' },
      { id: 'ohaudio-hifi', name: 'OH_Audio HiFi 直通', status: 'ok', detail: '内嵌 libmpv 直驱 ohaudio + 实时频谱旁路' },
      { id: 'audio-suite', name: 'AudioSuite 鸿蒙 7 音频套件', status: libs.audioSuite ? 'ok' : 'warn', detail: ov.audioSuite && ov.audioSuite.available ? '原生引擎可创建' : '符号就绪' },
      { id: 'xengine-sr-fg', name: '马良 XEngine 超分 / 插帧', status: 'ok', detail: 'spatial + neural2 + temporal_upscale 就绪' },
      { id: 'npu-mnn', name: '麒麟 NNRT NPU / MNN 4 轨分离', status: 'ok', detail: 'beat_this + htdemucs 原生线程加速' },
      { id: 'haptics-beat', name: '线性马达全场景与随乐律动', status: libs.vibrator ? 'ok' : 'warn', detail: 'OH_Vibrator tick/light/beat/heavy 四档' },
      { id: 'sensors-gyro', name: '传感器矩阵与 3D 视差', status: libs.sensor ? 'ok' : 'warn', detail: sensorCount + ' 个传感器 · 陀螺仪封面微倾' },
      { id: 'network-boost', name: 'NetworkBoost 流媒体 QoE', status: libs.networkBoost ? 'ok' : 'warn', detail: '弱网/切网音流质量上报通道' },
      { id: 'embedded-ffmpeg', name: '嵌入式 FFmpeg 透明导出', status: ff && ff.available ? 'ok' : 'warn', detail: ff ? (ff.version + ' · ' + ff.backend) : '未加载' },
      { id: 'swipe-back-transition', name: '全局插件侧滑返回与过渡', status: 'ok', detail: 'ShadowRoot Escape 穿透 + 原生过渡动画' },
      { id: 'swipe-select-glow', name: '滑选与鸿蒙沉浸光感', status: 'ok', detail: '分段器/页签/导航/设置侧栏/搜索栏全接入' },
      { id: 'ohos-remote-overlay', name: '零死锁妙控窗浮层', status: 'ok', detail: '可拖拽/贴边隐藏/滚轮调音/实时歌词' },
    ],
  };
}

async function handleAction(action, payload) {
  const p = payload || {};
  switch (action) {
    case 'getOverview':
      return getOverview();
    case 'getHarmonyFeatures':
      return getHarmonyFeatures();
    case 'probeAllHarmony7':
      return callJson('probeAllHarmony7');
    case 'openCastPicker': {
      const now = Date.now();
      if (now - lastCastPickerAt < 600) {
        return { ok: true, throttled: true, message: '投播卡片正在打开…' };
      }
      lastCastPickerAt = now;
      global.__pendingRouteType = -999;
      console.info('[ohos-sys-features] openCastPicker -> pendingRouteType=-999');
      return { ok: true, message: '已拉起官方音频投放卡片（AVCastPicker）' };
    }
    case 'setAudioRoute': {
      const t = Number(p.type || 0);
      if (t > 0 || t === -999) {
        global.__pendingRouteType = t;
        return { ok: true, requestedType: t };
      }
      return { ok: false, error: 'invalid route type' };
    }
    case 'setKeepScreenOn':
      return callJson('setKeepScreenOn', Boolean(p.enabled));
    case 'setPrivacyMode':
      return callJson('setPrivacyMode', Boolean(p.enabled));
    case 'setWindowBrightness':
      return callJson('setWindowBrightness', Number(p.brightness));
    case 'setStatusBarVisible':
      return callJson('setStatusBarVisible', Boolean(p.visible));
    case 'setNavBarVisible':
      return callJson('setNavBarVisible', Boolean(p.visible));
    case 'setAlwaysOnTop': {
      const w = mainWindow();
      if (!w) return { ok: false, error: 'no main window' };
      const on = Boolean(p.enabled);
      try { w.setAlwaysOnTop(on); return { ok: true, alwaysOnTop: on }; }
      catch (e) { return { ok: false, error: String(e) }; }
    }
    case 'setExpectedFps':
      return callJson('setExpectedFps', Number(p.min || 60), Number(p.max || 120), Number(p.expected || 120));
    case 'reportPerfScene':
      return callJson('reportPerfScene', Number(p.scene || 8), Number(p.state !== undefined ? p.state : 1), Number(p.duration || 2));
    case 'startColorPicker':
      return callJson('startColorPicker', Number(p.x || 600), Number(p.y || 400));
    case 'getLastPickedColor':
      return callJson('getLastPickedColor');
    case 'openRefreshRateSettings':
      global.__ohosOpenRateSettingsFlag = true;
      return { ok: true, message: '已请求打开系统屏幕刷新率设置页（120Hz / 144Hz）' };
    case 'vibrate':
      return callJson('vibrate', Number(p.ms || 12), String(p.style || 'light'));
    case 'reportNetworkQoe':
      return callJson('reportNetworkQoe', Number(p.serviceType || 2), Number(p.qoeType || 0));
    case 'toggleRemoteOverlay': {
      const w = mainWindow();
      if (w && !w.isDestroyed()) {
        w.webContents.send('ohos-remote-overlay-toggle', { toggle: true });
      }
      return { ok: true };
    }
    case 'shareTrackText': {
      const text = String(p.text || '正在使用 Folia HarmonyOS 定制版听歌');
      try {
        clipboard.writeText(text);
        return { ok: true, copied: true, text };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    }
    case 'openHwCenter': {
      const w = mainWindow();
      if (w && !w.isDestroyed()) {
        w.webContents.executeJavaScript(`(function(){
          try {
            var btns = Array.from(document.querySelectorAll('button'));
            var hw = btns.find(function(b){ return (b.textContent || '').indexOf('硬件中心') >= 0; });
            if (hw) { hw.click(); return true; }
          } catch (e) {}
          return false;
        })()`, true).catch(() => {});
      }
      return { ok: true };
    }
    case 'usbDacList': {
      const dac = global.__ohosUsbDac || require('./ohos-usb-dac.cjs');
      return { ok: true, list: dac.listDevices(), status: dac.getStatus() };
    }
    case 'usbDacRequestPermission': {
      const dac = global.__ohosUsbDac || require('./ohos-usb-dac.cjs');
      return await dac.requestPermission(p.deviceName || '');
    }
    case 'usbDacSetDirectMode': {
      const dac = global.__ohosUsbDac || require('./ohos-usb-dac.cjs');
      return await dac.setDirectEnabled(Boolean(p.enabled), p.deviceName || '', { forWebActive: Boolean(p.forWebActive) });
    }
    case 'usbDacRelease': {
      const dac = global.__ohosUsbDac || require('./ohos-usb-dac.cjs');
      return dac.release();
    }
    case 'usbDacClaimAudioControl': {
      const dac = global.__ohosUsbDac || require('./ohos-usb-dac.cjs');
      return dac.claimAudioControl(Boolean(p.claim), { forWeb: Boolean(p.forWeb) });
    }
    case 'usbDacSetHardwareVolume': {
      const dac = global.__ohosUsbDac || require('./ohos-usb-dac.cjs');
      const pct = Number(p.percent !== undefined ? p.percent : 100);
      const muted = typeof p.muted === 'boolean' ? p.muted : pct <= 0;
      const hw = typeof dac.setHardwareVolume === 'function' ? dac.setHardwareVolume(pct, muted) : { ok: false };
      if (!hw || !hw.ok) {
        console.warn('[ohos-usb-dac] setHardwareVolume(' + pct + ', muted=' + muted + ') -> ' + JSON.stringify(hw));
        if (typeof global.__ohosHifiSetLiveVolume === 'function') {
          const mpvRes = global.__ohosHifiSetLiveVolume(pct, muted);
          return { ok: Boolean(mpvRes && mpvRes.ok), via: 'mpv-live', hw, mpv: mpvRes };
        }
      }
      return hw;
    }
    case 'cloudHttpRequest': {
      const { net } = require('electron');
      const url = String(p.url || '');
      if (!/^https?:\/\//i.test(url)) return { ok: false, status: 0, headers: {}, body: '', error: 'invalid url' };
      const method = String(p.method || 'GET').toUpperCase();
      const headers = p.headers && typeof p.headers === 'object' ? Object.assign({}, p.headers) : {};
      let body;
      if (method !== 'GET' && method !== 'HEAD') {
        if (typeof p.bodyBase64 === 'string' && p.bodyBase64.length > 0) {
          body = Buffer.from(p.bodyBase64.replace(/\s+/g, ''), 'base64');
        } else if (p.body !== undefined && p.body !== null) {
          body = String(p.body);
        }
      }
      const timeoutMs = Number(p.timeoutMs) > 0 ? Math.min(Number(p.timeoutMs), 300000) : 120000;
      const redirect = p.followRedirects === false ? 'manual' : 'follow';
      const wantBase64 = p.responseType === 'base64';
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => { try { controller.abort(); } catch (_) {} }, timeoutMs) : null;
      try {
        const fetchOpts = { method, headers, body, redirect, credentials: 'omit' };
        if (controller) fetchOpts.signal = controller.signal;
        const resp = await net.fetch(url, fetchOpts);
        const outHeaders = {};
        try { resp.headers.forEach((v, k) => { outHeaders[String(k).toLowerCase()] = String(v); }); } catch (_) {}
        if (wantBase64) {
          const ab = await resp.arrayBuffer();
          const b64 = Buffer.from(ab).toString('base64');
          return { ok: resp.ok, status: resp.status, headers: outHeaders, body: b64, isBase64: true };
        }
        const text = await resp.text();
        return { ok: resp.ok, status: resp.status, headers: outHeaders, body: text, isBase64: false };
      } catch (e) {
        return { ok: false, status: 0, headers: {}, body: '', error: String((e && e.message) || e) };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    case 'exportFullSyncData': {
      const fs = require('fs');
      const path = require('path');
      const filesDir = app.getPath('userData');
      const TEXT_EXTS = new Set(['.json', '.txt', '.md', '.js', '.mjs', '.cjs', '.css', '.lrc', '.xml', '.ini', '.cfg', '.yaml', '.yml', '.csv', '.svg', '.html']);
      const MAX_SINGLE_FILE = 4 * 1024 * 1024;
      const MAX_EMBED_MOD_TOTAL = 6 * 1024 * 1024;
      const includeMods = p.includeMods !== false;
      const includeDesktopMods = p.includeDesktopMods !== false;
      const includeModsData = p.includeModsData !== false;
      const includeSecrets = p.includeSecrets !== false;
      const SECRET_PATTERN = /(secret|token|cookie|password|passwd|apikey|api_key|auth|credential|session|private[_-]?key)/i;
      const stripSecretKeys = (value) => {
        if (Array.isArray(value)) return value.map(stripSecretKeys);
        if (value && typeof value === 'object') {
          const out = {};
          for (const [k, v] of Object.entries(value)) {
            if (SECRET_PATTERN.test(k)) continue;
            out[k] = stripSecretKeys(v);
          }
          return out;
        }
        return value;
      };

      const safeReadJson = (fp) => {
        try {
          if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf8'));
        } catch (_) {}
        return null;
      };
      const SYNC_PLAIN_PREFIX = 'OHOS_SYNC_PLAIN_V1:';
      const LOCAL_AES_PREFIX = 'OHOS_AES_V1:';
      const getSafeStorage = () => {
        try { return require('electron').safeStorage || null; } catch (_) { return null; }
      };
      const ss = includeSecrets ? getSafeStorage() : null;
      const transcodeSecretsForExport = (value) => {
        if (typeof value === 'string') {
          if (value.startsWith(LOCAL_AES_PREFIX) && ss && typeof ss.decryptString === 'function') {
            try {
              const plain = ss.decryptString(Buffer.from(value, 'utf8'));
              return SYNC_PLAIN_PREFIX + Buffer.from(plain, 'utf8').toString('base64');
            } catch (_) {
              return value;
            }
          }
          return value;
        }
        if (Array.isArray(value)) return value.map(transcodeSecretsForExport);
        if (value && typeof value === 'object') {
          const out = {};
          for (const [k, v] of Object.entries(value)) out[k] = transcodeSecretsForExport(v);
          return out;
        }
        return value;
      };
      const rawElectronConfig = safeReadJson(path.join(filesDir, 'config.json'));
      const electronConfig = rawElectronConfig
        ? (includeSecrets ? transcodeSecretsForExport(rawElectronConfig) : stripSecretKeys(rawElectronConfig))
        : null;
      const hwPrefs = safeReadJson(path.join(filesDir, 'ohos_hw_center_prefs.json'))
        || safeReadJson(path.join(filesDir, 'ohos-hw-prefs.json'));
      const modSystem = safeReadJson(path.join(filesDir, 'mod-system.json'));

      const readFileAsEntry = (fullPath) => {
        const ext = path.extname(fullPath).toLowerCase();
        if (TEXT_EXTS.has(ext)) {
          return fs.readFileSync(fullPath, 'utf8');
        }
        return 'b64:' + fs.readFileSync(fullPath).toString('base64');
      };

      const skippedDataFiles = [];
      const modsData = {};
      if (includeModsData) {
        const dataRoots = ['mods-data', 'mod-data'];
        for (const rootName of dataRoots) {
          const rootDir = path.join(filesDir, rootName);
          if (!fs.existsSync(rootDir)) continue;
          const bucket = {};
          const walkData = (sub) => {
            const fullDir = sub ? path.join(rootDir, sub) : rootDir;
            let entries = [];
            try { entries = fs.readdirSync(fullDir); } catch (_) { return; }
            for (const f of entries) {
              if (!f || f === 'node_modules' || f === '.git' || f === 'cache' || f === 'tmp') continue;
              const rel = sub ? `${sub}/${f}` : f;
              const full = path.join(rootDir, rel);
              let st = null;
              try { st = fs.lstatSync(full); } catch (_) { continue; }
              if (st.isSymbolicLink()) continue;
              if (st.isDirectory()) {
                walkData(rel);
              } else if (!includeSecrets && SECRET_PATTERN.test(rel)) {
                skippedDataFiles.push(`${rootName}/${rel} (secret omitted)`);
              } else if (st.size > MAX_SINGLE_FILE) {
                skippedDataFiles.push(`${rootName}/${rel} (${Math.round(st.size / 1024)}KB)`);
              } else {
                try {
                  let entry = readFileAsEntry(full);
                  if (includeSecrets && typeof entry === 'string' && !entry.startsWith('b64:') && entry.includes(LOCAL_AES_PREFIX)) {
                    const ext = path.extname(full).toLowerCase();
                    if (ext === '.json') {
                      try {
                        entry = JSON.stringify(transcodeSecretsForExport(JSON.parse(entry)), null, 2);
                      } catch (_) {}
                    } else if (entry.trim().startsWith(LOCAL_AES_PREFIX)) {
                      entry = transcodeSecretsForExport(entry.trim());
                    }
                  }
                  bucket[rel] = entry;
                } catch (_) {}
              }
            }
          };
          walkData('');
          if (Object.keys(bucket).length > 0) modsData[rootName] = bucket;
        }
      }

      const modsCatalog = [];
      const modPackages = [];
      const pureMods = [];
      const enabledMap = (modSystem && modSystem.mods && modSystem.mods.enabled) || {};
      const modsDir = path.join(filesDir, 'mods');
      if (includeMods && fs.existsSync(modsDir)) {
        for (const dirName of fs.readdirSync(modsDir)) {
          const dir = path.join(modsDir, dirName);
          const mjPath = path.join(dir, 'mod.json');
          if (!fs.existsSync(mjPath)) continue;
          try {
            const m = JSON.parse(fs.readFileSync(mjPath, 'utf8'));
            const id = String(m.id || dirName);
            const hasMain = Boolean(m.main || fs.existsSync(path.join(dir, 'index.cjs')) || fs.existsSync(path.join(dir, 'main.cjs')));
            const clientRel = m.client || (fs.existsSync(path.join(dir, 'client.mjs')) ? 'client.mjs' : '');
            const entryState = enabledMap[id];
            const isEnabled = Boolean(entryState && entryState.enabled);

            let totalBytes = 0;
            const fileMeta = [];
            const walkMod = (sub) => {
              const fullDir = sub ? path.join(dir, sub) : dir;
              let entries = [];
              try { entries = fs.readdirSync(fullDir); } catch (_) { return; }
              for (const f of entries) {
                if (!f || f === 'node_modules' || f === '.git' || f.startsWith('.DS_Store')) continue;
                const rel = sub ? `${sub}/${f}` : f;
                const full = path.join(dir, rel);
                let st = null;
                try { st = fs.lstatSync(full); } catch (_) { continue; }
                if (st.isSymbolicLink()) continue;
                if (st.isDirectory()) {
                  walkMod(rel);
                } else {
                  totalBytes += st.size;
                  fileMeta.push({ rel, full, size: st.size });
                }
              }
            };
            walkMod('');

            const isPure = !hasMain && Boolean(clientRel);
            const tooLarge = totalBytes > MAX_EMBED_MOD_TOTAL || fileMeta.some((x) => x.size > MAX_SINGLE_FILE);
            const shouldEmbed = !tooLarge && (isPure || includeDesktopMods);

            modsCatalog.push({
              id,
              name: String(m.name || id),
              version: String(m.version || '1.0.0'),
              enabled: isEnabled,
              hasMain,
              isPure,
              embedded: shouldEmbed,
              totalBytes,
              digest: (entryState && entryState.digest) || '',
            });

            if (shouldEmbed) {
              const files = {};
              for (const fm of fileMeta) {
                try { files[fm.rel] = readFileAsEntry(fm.full); } catch (_) {}
              }
              const pkg = { id, name: String(m.name || id), version: String(m.version || '1.0.0'), enabled: isEnabled, hasMain, files };
              modPackages.push(pkg);
              if (isPure) pureMods.push(pkg);
            }
          } catch (_) {}
        }
      }

      return {
        ok: true,
        electronConfig,
        hwPrefs,
        modSystem,
        modsData,
        skippedDataFiles,
        modsCatalog,
        modPackages,
        pureMods,
      };
    }
    case 'importFullSyncData': {
      const fs = require('fs');
      const path = require('path');
      const filesDir = app.getPath('userData');
      const SYNC_PLAIN_PREFIX = 'OHOS_SYNC_PLAIN_V1:';
      const getSafeStorage = () => {
        try { return require('electron').safeStorage || null; } catch (_) { return null; }
      };
      const ss = getSafeStorage();
      const reencryptSecretsForImport = (value) => {
        if (typeof value === 'string') {
          if (value.startsWith(SYNC_PLAIN_PREFIX)) {
            const plain = Buffer.from(value.slice(SYNC_PLAIN_PREFIX.length).replace(/\s+/g, ''), 'base64').toString('utf8');
            if (ss && typeof ss.encryptString === 'function') {
              try { return ss.encryptString(plain).toString('utf8'); } catch (_) {}
            }
            return plain;
          }
          return value;
        }
        if (Array.isArray(value)) return value.map(reencryptSecretsForImport);
        if (value && typeof value === 'object') {
          const out = {};
          for (const [k, v] of Object.entries(value)) out[k] = reencryptSecretsForImport(v);
          return out;
        }
        return value;
      };
      const writeEntry = (fullPath, content) => {
        if (typeof content === 'string' && content.startsWith('b64:')) {
          writeFileAtomic(fs, path, fullPath, Buffer.from(content.slice(4).replace(/\s+/g, ''), 'base64'));
        } else {
          let finalContent = String(content);
          if (finalContent.includes(SYNC_PLAIN_PREFIX)) {
            const ext = path.extname(fullPath).toLowerCase();
            if (ext === '.json') {
              try { finalContent = JSON.stringify(reencryptSecretsForImport(JSON.parse(finalContent)), null, 2); } catch (_) {}
            } else if (finalContent.trim().startsWith(SYNC_PLAIN_PREFIX)) {
              finalContent = reencryptSecretsForImport(finalContent.trim());
            }
          }
          writeFileAtomic(fs, path, fullPath, finalContent, 'utf8');
        }
      };

      // 1) 合并 config.json（保留本机路径字段）
      let restoredConfig = false;
      if (p.electronConfig && typeof p.electronConfig === 'object') {
        const cfgPath = path.join(filesDir, 'config.json');
        let cur = {};
        try { cur = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (_) {}
        const keepKeys = ['cacheDirectory', 'mediaCacheDir', 'downloadDirectory', 'localMusicDirectories'];
        const merged = Object.assign({}, cur, reencryptSecretsForImport(p.electronConfig));
        for (const k of keepKeys) {
          if (cur[k] !== undefined) merged[k] = cur[k];
        }
        try { writeFileAtomic(fs, path, cfgPath, JSON.stringify(merged, null, 2), 'utf8'); restoredConfig = true; } catch (_) {}
      }

      // 2) 同时还原 ohos_hw_center_prefs.json 与兼容旧文件名 ohos-hw-prefs.json
      if (p.hwPrefs && typeof p.hwPrefs === 'object') {
        const hwJson = JSON.stringify(p.hwPrefs, null, 2);
        try { writeFileAtomic(fs, path, path.join(filesDir, 'ohos_hw_center_prefs.json'), hwJson, 'utf8'); } catch (_) {}
        try { writeFileAtomic(fs, path, path.join(filesDir, 'ohos-hw-prefs.json'), hwJson, 'utf8'); } catch (_) {}
      }

      // 3) 还原 mods-data / mod-data
      let restoredDataFiles = 0;
      if (p.modsData && typeof p.modsData === 'object') {
        for (const rootName of ['mods-data', 'mod-data']) {
          const bucket = p.modsData[rootName];
          if (!bucket || typeof bucket !== 'object') continue;
          const rootDir = path.join(filesDir, rootName);
          for (const [rel, content] of Object.entries(bucket)) {
            const safeFull = resolveSafeChildPath(path, rootDir, rel);
            if (!safeFull) continue;
            try {
              writeEntry(safeFull, content);
              restoredDataFiles += 1;
            } catch (_) {}
          }
        }
      }

      // 4) 还原内嵌模组包
      const modsDir = path.join(filesDir, 'mods');
      fs.mkdirSync(modsDir, { recursive: true });
      const msPath = path.join(filesDir, 'mod-system.json');
      let ms = { mods: { enabled: {} } };
      try { ms = JSON.parse(fs.readFileSync(msPath, 'utf8')); } catch (_) {}
      if (!ms.mods) ms.mods = {};
      if (!ms.mods.enabled) ms.mods.enabled = {};

      // 合并远程 modSystem 的非 digest 状态字段
      if (p.modSystem && p.modSystem.mods && typeof p.modSystem.mods === 'object') {
        const rm = p.modSystem.mods;
        for (const key of ['sourceStates', 'sourceClaims', 'sourcePartitions', 'range', 'override']) {
          if (rm[key] && typeof rm[key] === 'object') {
            ms.mods[key] = Object.assign({}, ms.mods[key] || {}, rm[key]);
          }
        }
      }

      let computeDigest = null;
      try { computeDigest = require('./electron/modSystem/modDigest.cjs').computeModDigest; } catch (_) {}
      const pkgs = Array.isArray(p.modPackages) && p.modPackages.length > 0 ? p.modPackages : (Array.isArray(p.pureMods) ? p.pureMods : []);
      let importedMods = 0;
      for (const mod of pkgs) {
        if (!mod || !mod.id || !/^[a-z0-9][a-z0-9-]*$/i.test(mod.id) || !mod.files || typeof mod.files !== 'object') continue;
        const target = path.join(modsDir, mod.id);
        const tmpDir = path.join(modsDir, `.sync_tmp_${mod.id}_${Date.now()}_${++atomicTmpSeq}`);
        try {
          fs.mkdirSync(tmpDir, { recursive: true });
          for (const [rel, content] of Object.entries(mod.files)) {
            const safeFull = resolveSafeChildPath(path, tmpDir, rel);
            if (!safeFull) continue;
            writeEntry(safeFull, content);
          }
          const backup = `${target}.bak_${Date.now()}`;
          let hasBackup = false;
          if (fs.existsSync(target)) {
            fs.renameSync(target, backup);
            hasBackup = true;
          }
          try {
            fs.renameSync(tmpDir, target);
          } catch (mvErr) {
            if (hasBackup && !fs.existsSync(target)) {
              try { fs.renameSync(backup, target); } catch (_) {}
            }
            throw mvErr;
          }
          if (hasBackup) {
            try { fs.rmSync(backup, { recursive: true, force: true }); } catch (_) {}
          }
        } catch (err) {
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
          console.warn('[ohos-sys-features] importFullSyncData mod failed:', mod.id, String(err));
          continue;
        }
        let digest = '';
        if (typeof computeDigest === 'function') {
          try { digest = computeDigest(target); } catch (_) {}
        }
        ms.mods.enabled[mod.id] = Object.assign({}, ms.mods.enabled[mod.id] || {}, {
          enabled: mod.enabled !== false,
          digest: digest || (ms.mods.enabled[mod.id] && ms.mods.enabled[mod.id].digest) || '',
          confirmedAt: new Date().toISOString(),
        });
        importedMods += 1;
      }

      // 记录 catalog 中的 enable 意图（供随后从官方市场自动重装大模组后保留启用状态）
      const catalog = Array.isArray(p.modsCatalog) ? p.modsCatalog : [];
      const missingModIds = [];
      for (const item of catalog) {
        if (!item || !item.id) continue;
        const id = String(item.id);
        if (!/^[a-z0-9][a-z0-9-]*$/i.test(id)) continue;
        const modDir = path.join(modsDir, id);
        if (!fs.existsSync(path.join(modDir, 'mod.json'))) {
          missingModIds.push(id);
        } else if (item.enabled !== undefined && !ms.mods.enabled[id]) {
          let digest = '';
          if (typeof computeDigest === 'function') {
            try { digest = computeDigest(modDir); } catch (_) {}
          }
          ms.mods.enabled[id] = { enabled: item.enabled !== false, digest, confirmedAt: new Date().toISOString() };
        }
      }

      try { writeFileAtomic(fs, path, msPath, JSON.stringify(ms, null, 2), 'utf8'); } catch (_) {}
      return { ok: true, restoredConfig, restoredDataFiles, importedMods, missingModIds };
    }
    case 'downloadMarketModZips': {
      const fs = require('fs');
      const path = require('path');
      const { net } = require('electron');
      const modIds = Array.isArray(p.modIds) ? p.modIds.map((x) => String(x || '').trim()).filter(Boolean) : [];
      if (modIds.length === 0) return { ok: true, downloaded: [], failed: [] };
      const fetchWithTimeout = async (url, opts, timeoutMs = 30000) => {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => { try { controller.abort(); } catch (_) {} }, timeoutMs) : null;
        try {
          const nextOpts = Object.assign({}, opts || {});
          if (controller) nextOpts.signal = controller.signal;
          return await net.fetch(url, nextOpts);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      let urlMap = p.urlMap && typeof p.urlMap === 'object' ? Object.assign({}, p.urlMap) : {};
      if (Object.keys(urlMap).length === 0) {
        try {
          const catResp = await fetchWithTimeout('https://folium-compound.cielaniska.top/catalog.json', {}, 30000);
          if (catResp.ok) {
            const cat = await catResp.json();
            const list = Array.isArray(cat) ? cat : (cat && Array.isArray(cat.mods) ? cat.mods : []);
            for (const entry of list) {
              if (entry && entry.id && entry.download && entry.download.url) {
                urlMap[String(entry.id)] = String(entry.download.url);
              }
            }
          }
        } catch (_) {}
      }
      const downloaded = [];
      const failed = [];
      const tempDir = app.getPath('temp');
      for (const id of modIds) {
        if (!/^[a-z0-9][a-z0-9-]*$/i.test(id)) {
          failed.push({ id, error: '非法模组 ID' });
          continue;
        }
        const dlUrl = String(urlMap[id] || '');
        if (!dlUrl) {
          failed.push({ id, error: '未在官方市场找到下载地址' });
          continue;
        }
        if (!/^https?:\/\//i.test(dlUrl)) {
          failed.push({ id, error: '下载地址协议非法' });
          continue;
        }
        try {
          const resp = await fetchWithTimeout(dlUrl, { redirect: 'follow' }, 30000);
          if (!resp.ok) {
            failed.push({ id, error: `HTTP ${resp.status}` });
            continue;
          }
          const ab = await resp.arrayBuffer();
          const zipPath = path.join(tempDir, `folia-sync-${id}.zip`);
          writeFileAtomic(fs, path, zipPath, Buffer.from(ab));
          downloaded.push({ id, zipPath, size: ab.byteLength });
        } catch (e) {
          failed.push({ id, error: String((e && e.message) || e) });
        }
      }
      return { ok: true, downloaded, failed };
    }
    case 'exportPureModsBundle': {
      const fs = require('fs');
      const path = require('path');
      const filesDir = app.getPath('userData');
      const modsDir = path.join(filesDir, 'mods');
      const msPath = path.join(filesDir, 'mod-system.json');
      let enabledMap = {};
      try {
        const ms = JSON.parse(fs.readFileSync(msPath, 'utf8'));
        enabledMap = (ms && ms.mods && ms.mods.enabled) || {};
      } catch (_) {}
      const bundle = [];
      if (fs.existsSync(modsDir)) {
        for (const name of fs.readdirSync(modsDir)) {
          const dir = path.join(modsDir, name);
          const mjPath = path.join(dir, 'mod.json');
          if (!fs.existsSync(mjPath)) continue;
          try {
            const m = JSON.parse(fs.readFileSync(mjPath, 'utf8'));
            const hasMain = Boolean(m.main || fs.existsSync(path.join(dir, 'index.cjs')) || fs.existsSync(path.join(dir, 'main.cjs')));
            const clientRel = m.client || (fs.existsSync(path.join(dir, 'client.mjs')) ? 'client.mjs' : '');
            if (hasMain || !clientRel) continue;
            const entryState = enabledMap[m.id || name];
            if (p.onlyEnabled !== false && !(entryState && entryState.enabled)) continue;
            const files = {};
            const walk = (sub) => {
              const fullDir = sub ? path.join(dir, sub) : dir;
              for (const f of fs.readdirSync(fullDir)) {
                const rel = sub ? `${sub}/${f}` : f;
                const full = path.join(dir, rel);
                let st = null;
                try { st = fs.lstatSync(full); } catch (_) { continue; }
                if (st.isSymbolicLink()) continue;
                if (st.isDirectory()) {
                  if (f !== 'node_modules' && !f.startsWith('.')) walk(rel);
                } else if (st.size <= 4 * 1024 * 1024) {
                  try {
                    const ext = path.extname(f).toLowerCase();
                    if (['.json', '.mjs', '.js', '.css', '.md', '.txt', '.svg'].includes(ext)) {
                      files[rel] = fs.readFileSync(full, 'utf8');
                    } else if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.wasm', '.mp3', '.ogg', '.wav'].includes(ext)) {
                      files[rel] = 'b64:' + fs.readFileSync(full).toString('base64');
                    }
                  } catch (_) {}
                }
              }
            };
            walk('');
            bundle.push({ id: m.id || name, name: m.name || name, version: m.version || '1.0.0', enabled: Boolean(entryState && entryState.enabled), files });
          } catch (_) {}
        }
      }
      return { ok: true, count: bundle.length, mods: bundle };
    }
    case 'importPureModsBundle': {
      const fs = require('fs');
      const path = require('path');
      const mods = Array.isArray(p.mods) ? p.mods : [];
      const filesDir = app.getPath('userData');
      const modsDir = path.join(filesDir, 'mods');
      fs.mkdirSync(modsDir, { recursive: true });
      const msPath = path.join(filesDir, 'mod-system.json');
      let ms = { mods: { enabled: {} } };
      try { ms = JSON.parse(fs.readFileSync(msPath, 'utf8')); } catch (_) {}
      if (!ms.mods) ms.mods = {};
      if (!ms.mods.enabled) ms.mods.enabled = {};
      let computeDigest = null;
      try { computeDigest = require('./electron/modSystem/modDigest.cjs').computeModDigest; } catch (_) {}
      let imported = 0;
      for (const mod of mods) {
        if (!mod || !mod.id || !/^[a-z0-9][a-z0-9-]*$/i.test(mod.id) || !mod.files || typeof mod.files !== 'object') continue;
        const target = path.join(modsDir, mod.id);
        const tmpDir = path.join(modsDir, `.sync_tmp_${mod.id}_${Date.now()}_${++atomicTmpSeq}`);
        try {
          fs.mkdirSync(tmpDir, { recursive: true });
          for (const [rel, content] of Object.entries(mod.files)) {
            const safeFull = resolveSafeChildPath(path, tmpDir, rel);
            if (!safeFull) continue;
            if (typeof content === 'string' && content.startsWith('b64:')) {
              writeFileAtomic(fs, path, safeFull, Buffer.from(content.slice(4).replace(/\s+/g, ''), 'base64'));
            } else {
              writeFileAtomic(fs, path, safeFull, String(content), 'utf8');
            }
          }
          fs.rmSync(target, { recursive: true, force: true });
          fs.renameSync(tmpDir, target);
        } catch (err) {
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
          console.warn('[ohos-sys-features] importPureModsBundle mod failed:', mod.id, String(err));
          continue;
        }
        let digest = '';
        if (typeof computeDigest === 'function') {
          try { digest = computeDigest(target); } catch (_) {}
        }
        ms.mods.enabled[mod.id] = Object.assign({}, ms.mods.enabled[mod.id] || {}, {
          enabled: mod.enabled !== false,
          digest: digest || (ms.mods.enabled[mod.id] && ms.mods.enabled[mod.id].digest) || '',
          confirmedAt: new Date().toISOString(),
        });
        imported += 1;
      }
      try { writeFileAtomic(fs, path, msPath, JSON.stringify(ms, null, 2), 'utf8'); } catch (_) {}
      return { ok: true, imported };
    }
    case 'lanSyncInfo': {
      const ls = global.__ohosLanSync || require('./ohos-lan-sync.cjs');
      return ls.getInfo();
    }
    case 'lanSyncStart': {
      const ls = global.__ohosLanSync || require('./ohos-lan-sync.cjs');
      return await ls.start();
    }
    case 'lanSyncStop': {
      const ls = global.__ohosLanSync || require('./ohos-lan-sync.cjs');
      return ls.stop();
    }
    case 'lanSyncSetPin': {
      const ls = global.__ohosLanSync || require('./ohos-lan-sync.cjs');
      if (p.regenerate === true) return ls.regeneratePin();
      return ls.setPin(p.pin);
    }
    default:
      return { ok: false, error: 'unknown harmony action: ' + String(action) };
  }
}

function installIpc() {
  if (ipcInstalled || !ipcMain) return;
  ipcInstalled = true;
  try { ipcMain.removeHandler('ohos-harmony-action'); } catch (_) {}
  ipcMain.handle('ohos-harmony-action', async (_event, action, payload) => {
    try { return await handleAction(action, payload); }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  console.info('[ohos-sys-features] ohos-harmony-action IPC installed');
}

function install() {
  if (installed) return;
  installed = true;
  loadNativeKit();
  setTimeout(() => {
    try {
      if (powerSaveMode !== 'normal') return;
      const targetHz = Math.min(120, Math.max(60, (global.__ohosDisplayHz && global.__ohosDisplayHz.hz) || 120));
      callJson('reportPerfScene', 8, 1, 3);
      callJson('setExpectedFps', 60, targetHz, targetHz);
      callJson('reportNetworkQoe', 2, 0);
    } catch (_) {}
  }, 3000);
  const updateEcoForWindows = () => {
    setPowerMode(hasVisibleMainWindow() ? 'normal' : 'eco');
  };
  const attachEcoListeners = (win) => {
    if (!win || win.isDestroyed() || win.__ohosEcoAttached) return;
    win.__ohosEcoAttached = true;
    win.on('minimize', updateEcoForWindows);
    win.on('hide', updateEcoForWindows);
    win.on('closed', updateEcoForWindows);
    win.on('restore', () => { if (isMainAppWindow(win)) setPowerMode('normal'); });
    win.on('show', () => { if (isMainAppWindow(win)) setPowerMode('normal'); });
    win.on('focus', () => { if (isMainAppWindow(win)) setPowerMode('normal'); });
    if (win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.on('did-finish-load', updateEcoForWindows);
    }
  };
  app.on('browser-window-created', (_ev, win) => attachEcoListeners(win));
  app.whenReady().then(() => {
    for (const w of BrowserWindow.getAllWindows()) attachEcoListeners(w);
    installIpc();
  });
  global.__ohosSystemFeatures = { getHarmonyFeatures, getOverview, setPowerMode, handleAction, callJson, loadNativeKit };
  console.info('[ohos-sys-features] HarmonyOS 7 full native features hub installed');
}

module.exports = { install, installIpc, getHarmonyFeatures, getOverview, setPowerMode, handleAction, callJson };
