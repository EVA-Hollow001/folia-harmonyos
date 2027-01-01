// 鸿蒙（OpenHarmony）马良（Maleoon）GPU 深度适配启动 shim。
// 原则：不修改上游 folia-major/electron/main.cjs；payload 的 package.json main 指向本文件，
// 本文件在加载上游主进程之前配置 Chromium/Electron 的马良 GPU 相关开关，并注入渲染层适配脚本。
'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const log = (...args) => console.info('[ohos-gpu]', ...args);

function appendFeature(switchName, featureName) {
  try {
    const current = app.commandLine.getSwitchValue(switchName);
    const list = current ? current.split(',').filter(Boolean) : [];
    if (!list.includes(featureName)) list.push(featureName);
    app.commandLine.appendSwitch(switchName, list.join(','));
  } catch (error) {
    console.warn('[ohos-gpu] appendFeature failed:', switchName, featureName, error);
  }
}

// 0) Vulkan ICD 环境变量：硬件马良优先。
//    真机 vkprobe 已实测：系统 /system/lib64/libvulkan.so 默认扫描 /system/etc:/vendor/etc 下的 vulkan/icd.d，
//    可在应用沙箱内枚举到硬件 Maleoon 935（/vendor/etc/vulkan/icd.d/vulkan_driver_v350.json 可读）。
//    因此默认清除指向随包 SwiftShader 的 VK_ICD_FILENAMES / VK_DRIVER_FILES，避免任何 loader 分支误选软件 ICD；
//    Dawn 的 SwiftShader fallback（forceFallbackAdapter）直接 dlopen libvk_swiftshader.so，不依赖这些变量。
//    如需 A/B 对比软件 Vulkan，可在环境变量 FOLIA_VULKAN_ICD=swiftshader 下启动（会恢复 SwiftShader JSON 指向）。
try {
  delete process.env.OHOS_VULKAN_ICD_OVERIDE;
  if (process.env.FOLIA_VULKAN_ICD === 'swiftshader') {
    const icdCandidates = [
      path.join(process.resourcesPath, '..', 'vulkan', 'icd.d', 'vk_swiftshader_icd.json'),
      path.join(process.resourcesPath, 'vulkan', 'icd.d', 'vk_swiftshader_icd.json'),
      path.join(__dirname, '..', 'vulkan', 'icd.d', 'vk_swiftshader_icd.json'),
    ];
    const vkIcdJson = icdCandidates.find((p) => {
      try { return fs.existsSync(p); } catch { return false; }
    });
    if (vkIcdJson) {
      process.env.VK_ICD_FILENAMES = vkIcdJson;
      process.env.VK_DRIVER_FILES = vkIcdJson;
      log('Vulkan ICD (forced SwiftShader) -> ' + vkIcdJson);
    }
  } else {
    delete process.env.VK_ICD_FILENAMES;
    delete process.env.VK_DRIVER_FILES;
    log('Vulkan ICD -> system default (/vendor/etc/vulkan/icd.d hardware Maleoon preferred)');
  }
} catch (error) {
  console.warn('[ohos-gpu] icd env setup failed:', error);
}

try {
  // 1) 鸿蒙 Electron 默认 webgpu=disabled_off；打开后 WebGPU feature 处于 enabled。
  //    注意（2026-12-25 确诊）：CPF-Electron v40 OHOS 预构建的 Chromium 未编入 Vulkan 后端
  //    （CPF-Chromium gpu/vulkan/features.gni 的 enable_vulkan 不含 is_ohos），Dawn 无可用 backend，
  //    navigator.gpu.requestAdapter() 恒为 null。保留本开关，官方运行时补齐 WebGPU 后即可自动生效。
  app.commandLine.appendSwitch('enable-unsafe-webgpu');
  // 2) Folia 只在 process.platform==='linux' 时处理 Vulkan 开关；本机 process.platform 是 openharmony。
  //    自编译 Electron（OHOS enable_vulkan + Dawn Vulkan + VulkanImplementationOhos）下：
  //    --use-vulkan=native 使 ParseVulkanImplementationName 返回 kForcedNative，绕过 blocklist 且强制启用 Vulkan feature；
  //    WebGPUService 启用 GPU 进程 WebGPU 解码服务（预构建默认不含 OHOS 分支）。
  app.commandLine.removeSwitch('use-vulkan');
  app.commandLine.removeSwitch('enable-features');
  app.commandLine.appendSwitch('enable-features', 'UseOzonePlatform,WebGPUService');
  app.commandLine.appendSwitch('disable-domain-blocking-for-3d-apis');
  app.commandLine.appendSwitch('disable-vulkan-surface');
  const existingDisable = app.commandLine.getSwitchValue('disable-features');
  app.commandLine.appendSwitch('disable-features', existingDisable ? existingDisable + ',Vulkan' : 'Vulkan');
  // 3) 马良驱动可能被 Chromium 保守的 blocklist 限制特性；忽略 blocklist 并启用 GPU 光栅化
  //    （真机复测：配合独立 GPU 进程，性能检测帧率由 45-53 提升到 56-60fps）。
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  // 4) 诊断开关（--v=1 / --vmodule=webgpu*,dawn*,vulkan*,gpu_init* / --enable-dawn-backend-validation /
  //    --enable-webgpu-developer-features / VK_LOADER_DEBUG）已完成使命，正式包已全部移除。
  log('switches applied:', JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    enableFeatures: app.commandLine.getSwitchValue('enable-features'),
    disableFeatures: app.commandLine.getSwitchValue('disable-features'),
    useVulkan: app.commandLine.getSwitchValue('use-vulkan'),
    enableUnsafeWebgpu: app.commandLine.hasSwitch('enable-unsafe-webgpu'),
    ignoreGpuBlocklist: app.commandLine.hasSwitch('ignore-gpu-blocklist'),
    gpuRasterization: app.commandLine.hasSwitch('enable-gpu-rasterization'),
  }));
} catch (error) {
  console.warn('[ohos-gpu] apply switches failed:', error);
}

// 启动后把 GPU 特性状态打印到 hilog（搜索 [ohos-gpu]），便于真机排查马良适配效果。
app.whenReady().then(() => {
  try {
    log('gpu feature status:', JSON.stringify(app.getGPUFeatureStatus()));
  } catch (error) {
    console.warn('[ohos-gpu] gpu status log failed:', error);
  }
});

let rendererPatch = '';
try {
  rendererPatch = fs.readFileSync(path.join(__dirname, 'ohos-gpu-renderer.js'), 'utf8');
} catch (error) {
  console.warn('[ohos-gpu] renderer patch missing:', error);
}

app.on('browser-window-created', (_event, win) => {
  if (!win || win.isDestroyed()) return;
  const hideSysBtns = () => {
    try {
      if (win.isDestroyed()) return;
      const url = win.webContents && !win.webContents.isDestroyed() ? win.webContents.getURL() : '';
      if (url.includes('remote=1')) return;
      if (typeof win.setWindowButtonVisibility === 'function') {
        win.setWindowButtonVisibility(false);
      }
    } catch (e) {}
  };
  hideSysBtns();
  win.once('ready-to-show', hideSysBtns);
  if (win.webContents) win.webContents.on('did-finish-load', hideSysBtns);
});

app.on('web-contents-created', (_event, contents) => {
  if (!rendererPatch) {
    return;
  }
  contents.on('dom-ready', () => {
    try {
      const url = contents.getURL() || '';
      if (!url.startsWith('file://') && !url.includes('index.html')) return;
    } catch (_) {
      return;
    }
    // executeJavaScript 默认在主 world 执行：注入本地 SR Token/端口，并打上马良高性能偏好、context lost 恢复与诊断接口。
    let bootstrapPrefix = '';
    try {
      const srMod = global.__ohosXengineSr || require('./ohos-xengine-sr.cjs');
      const srTok = typeof srMod.getToken === 'function' ? srMod.getToken() : '';
      const srPort = typeof srMod.getPort === 'function' ? srMod.getPort() : 0;
      bootstrapPrefix = `window.__ohosSrToken=${JSON.stringify(srTok)};`
        + (srPort > 0 ? `window.__ohosSrPort=${Number(srPort)};` : '');
    } catch (_) {}
    contents.executeJavaScript(bootstrapPrefix + rendererPatch, true).catch((error) => {
      console.warn('[ohos-gpu] renderer patch failed:', error);
    });
  });
});

// 加载上游 Electron 主进程（零修改）。


// === OHOS Single-window PerfCheck compatibility (avoid multi-BrowserWindow startAbility deadlock on HarmonyOS) ===

try {
  global.__ohosXengineSr = require('./ohos-xengine-sr.cjs');
  global.__ohosXengineSr.startServer();
} catch (e) { console.warn('[ohos-gpu] XEG-SR start err:', e); }

// Load mpv bridge install before upstream main.cjs requires mpvSession.cjs / mpvRuntime.cjs.
try { require('./ohos-hifi-mpv.cjs').install(); } catch (e) { console.warn('[ohos-hifi] install failed:', e); }

// Embedded FFmpeg / QuickTime Animation transparent export bridge (bypasses sandbox exec EACCES).
try { require('./ohos-ffmpeg-bridge.cjs').install(); } catch (e) { console.warn('[ohos-ffmpeg] install failed:', e); }

// HarmonyOS 7 system features hub (LTPO eco mode, haptics, feature matrix).
try { require('./ohos-system-features.cjs').install(); } catch (e) { console.warn('[ohos-sys-features] install failed:', e); }

// True USB DAC exclusive authorization (native dialog), UAC1/UAC2 ISO streaming, and HID key linkage.
try {
  global.__ohosUsbDac = require('./ohos-usb-dac.cjs');
  global.__ohosUsbDac.installMediaKeyFallback();
} catch (e) { console.warn('[ohos-usb-dac] install failed:', e); }

// Lightweight LAN sync server (0.0.0.0:18923) — opt-in on demand from Cloud Sync settings.
try {
  global.__ohosLanSync = require('./ohos-lan-sync.cjs');
} catch (e) { console.warn('[ohos-lan-sync] load failed:', e); }

// Native blur -> handmade HarmonyOS glass bridge (before upstream main.cjs).
try { require('./ohos-native-blur.cjs').install(); } catch (e) { console.warn('[ohos-blur] install failed:', e); }

// Unified HW/SW collaboration control bridge used by the Folia builtin mod "ohos-hw-center".
try { global.__ohosHwControl = require('./ohos-hw-control.cjs'); } catch (e) { console.warn('[ohos-hw-center] control bridge load failed:', e); }

// HarmonyOS mod "open-directory" sandbox compatibility (routes to zip picker instead of failing OpenPath).
try { require('./ohos-mods-compat.cjs').install(); } catch (e) { console.warn('[ohos-mods] install failed:', e); }

// Persistent AES-256-GCM safeStorage + OHOS_PLAIN_V1 legacy compat (prevents HUKS drift sign-outs).
try { require('./ohos-safe-storage.cjs').install(); } catch (e) { console.warn('[ohos-safe-storage] install failed:', e); }

// Route globalThis.fetch through electron.net.fetch (Node 24 OHOS undici fails with WebAssembly is not defined).
try { require('./ohos-net-polyfill.cjs').install(); } catch (e) { console.warn('[ohos-net-polyfill] install failed:', e); }

// Cross-device handoff (continuable) bridge
try {
  const cont = require('./ohos-continuity.cjs');
  cont.install();
} catch (e) { console.warn('[OHOS-CONT] install failed:', e); }

// External local audio viewData & folia:// deep link opener bridge.
try {
  global.__ohosExternalAudio = require('./ohos-external-audio.cjs');
  global.__ohosExternalAudio.install();
} catch (e) { console.warn('[ohos-ext-audio] install failed:', e); }

require('./electron/main.cjs');

const { ipcMain, BrowserWindow } = require('electron');

// X 引擎逐帧超分 IPC（渲染端经 window.electron.ohosSr.upscaleFrame 调用 ohos-sr-frame）。
try { require('./ohos-xengine-sr.cjs').installIpc(ipcMain); } catch (e) { console.warn('[ohos-gpu] XEG-SR IPC install err:', e); }

// 鸿蒙 7 全量原生系统特性 IPC（渲染端经 window.electron.ohosHarmony.invoke 调用 ohos-harmony-action）。
try { require('./ohos-system-features.cjs').installIpc(); } catch (e) { console.warn('[ohos-sys-features] IPC install err:', e); }

// External local audio IPC handlers.
try {
  if (global.__ohosExternalAudio && typeof global.__ohosExternalAudio.installIpc === 'function') {
    global.__ohosExternalAudio.installIpc(ipcMain);
  }
} catch (e) { console.warn('[ohos-ext-audio] IPC install err:', e); }


function installSingleWindowPerfCheck() {
  try {
    if (ipcMain.removeHandler) {
      for (const ch of ['perf-check-open', 'perf-check-log', 'perf-check-done', 'perf-check-apply']) {
        try { ipcMain.removeHandler(ch); } catch (e) {}
      }
    }
    let homeUrl = null;
    ipcMain.handle('perf-check-open', (event) => {
      try {
        const wins = BrowserWindow.getAllWindows();
        let target = null;
        for (const w of wins) {
          if (w && !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed()) {
            const u = w.webContents.getURL();
            if (!u.includes('perfCheck=1') && !u.includes('remote=1')) {
              target = w;
              break;
            }
          }
        }
        if (!target) target = wins.find((w) => w && !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed()) || null;
        if (!target) return false;
        if (target.webContents.getURL().includes('perfCheck=1')) return true;
        homeUrl = target.webContents.getURL();
        if (!target.webContents.__ohosPerfCheckEscAttached) {
          target.webContents.__ohosPerfCheckEscAttached = true;
          target.webContents.on('before-input-event', (ev, input) => {
            if (!target.isDestroyed() && target.webContents && !target.webContents.isDestroyed()
              && input && input.key === 'Escape' && target.webContents.getURL().includes('perfCheck=1') && homeUrl) {
              ev.preventDefault();
              target.loadURL(homeUrl).catch(() => {});
            }
          });
        }
        const indexPath = path.join(__dirname, 'dist', 'index.html');
        log('SingleWindowPerfCheck: loading perfCheck=1 in main window, Esc to return to ' + homeUrl);
        target.loadFile(indexPath, { query: { perfCheck: '1' } }).catch((e) => {
          log('SingleWindowPerfCheck load err: ' + String(e));
        });
        return true;
      } catch (e) {
        log('SingleWindowPerfCheck open err: ' + String(e));
        return false;
      }
    });
    ipcMain.handle('perf-check-log', (_event, text) => {
      if (typeof text === 'string') console.info('[PerfCheck] ' + text.slice(0, 4000));
      return true;
    });
    ipcMain.handle('perf-check-done', () => true);
    ipcMain.handle('perf-check-apply', async (_ev, choice) => {
      try {
        if (!choice || typeof choice !== 'object') return false;
        const wins = BrowserWindow.getAllWindows().filter((w) => w && !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed());
        if (!wins.length) return false;
        const target = wins.find((w) => {
          try { return w.webContents.getURL().includes('perfCheck=1'); } catch (_) { return false; }
        }) || wins.find((w) => {
          try {
            const u = w.webContents.getURL();
            return u.includes('index.html') && !u.includes('remote=1');
          } catch (_) { return false; }
        }) || wins.find((w) => {
          try { return !w.webContents.getURL().includes('remote=1'); } catch (_) { return false; }
        });
        if (!target) return false;
        const currentUrl = target.webContents.getURL();
        log('SingleWindowPerfCheck apply choice: ' + JSON.stringify(choice));
        // Switch back to main home UI, then deliver via native onPerfCheckApply so upstream stores apply & persist it
        if (currentUrl.includes('perfCheck=1') && homeUrl) {
          await new Promise((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              try { target.webContents.removeListener('did-finish-load', finish); } catch (_) {}
              resolve();
            };
            const timer = setTimeout(finish, 4000);
            try { target.webContents.once('did-finish-load', finish); } catch (_) {}
            target.loadURL(homeUrl).catch(finish);
          });
          await new Promise(r => setTimeout(r, 400));
        }
        if (!target.isDestroyed() && target.webContents && !target.webContents.isDestroyed()) {
          target.webContents.send('perf-check-apply', choice);
        }
        return true;
      } catch (e) {
        log('SingleWindowPerfCheck apply err: ' + String(e));
        return false;
      }
    });
    log('SingleWindowPerfCheck handlers installed OK');
  } catch (e) {
    log('SingleWindowPerfCheck install err: ' + String(e));
  }
}

app.whenReady().then(() => {
  setTimeout(installSingleWindowPerfCheck, 2500);
});
