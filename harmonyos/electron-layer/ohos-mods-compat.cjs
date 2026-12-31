// HarmonyOS mod-system compatibility shim (upstream files untouched).
// On HarmonyOS, the app-private directory (/data/storage/.../mods) cannot be opened by the system file manager,
// which makes upstream 'folia-mods:open-directory' fail with "OpenPath failed: ...".
// Replace that IPC handler with a native Chinese explanation + direct zip-install picker flow.
// Returns 'enable-declined' (in upstream's DECLINED silent set) so renderer shows no error/misleading toast.
'use strict';

const fs = require('fs');
const { app, ipcMain, dialog, BrowserWindow } = require('electron');

const CHANNEL = 'folia-mods:open-directory';
const SILENT_RETURN = { ok: false, error: 'enable-declined' };
const log = (...a) => console.info('[ohos-mods]', ...a);

let ourHandler = null;

function findMainWindow() {
  const wins = BrowserWindow.getAllWindows().filter(w => w && !w.isDestroyed());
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

async function ohosOpenModsDir() {
  try {
    const dir = `${app.getPath('userData')}/mods`;
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    log('open-directory requested on HarmonyOS; sandbox path cannot be opened by file manager, offering zip picker');

    const win = findMainWindow();
    const opts = {
      type: 'info',
      title: '模组目录（HarmonyOS）',
      message: '鸿蒙沙箱限制：文件管理器无法直接打开应用私有目录',
      detail:
        '模组目录位于应用沙箱（' + dir + '），鸿蒙系统文件管理器不支持直接打开沙箱路径。\n\n' +
        '如需安装第三方模组包，可点击「选择 zip 安装」直接挑选 .zip 文件安装（或用模组页顶部的「从 zip 安装」按钮）。\n' +
        '本包已内置「鸿蒙软硬件协作中心」模块并默认开启，可在模组列表中查看和管理。',
      buttons: ['选择 zip 安装', '取消'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    };
    const res = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    if (res.response === 0 && win && !win.isDestroyed()) {
      try {
        await win.webContents.executeJavaScript(
          '(async function(){ try { if (window.electron && window.electron.mods && window.electron.mods.installModFromPickedZip) { return await window.electron.mods.installModFromPickedZip(); } } catch(e) { return { ok:false, error:String(e) }; } return null; })()',
          true
        );
      } catch (e) {
        log('installModFromPickedZip exec err: ' + String(e));
      }
    }
  } catch (e) {
    log('ohosOpenModsDir err: ' + String((e && e.message) || e));
  }
  return SILENT_RETURN;
}

function tryInstall() {
  try {
    if (ipcMain._invokeHandlers && ipcMain._invokeHandlers.has(CHANNEL)) {
      ipcMain.removeHandler(CHANNEL);
      ourHandler = (_ev) => ohosOpenModsDir();
      ipcMain.handle(CHANNEL, ourHandler);
      log('folia-mods:open-directory replaced with HarmonyOS zip-install bridge');
      return true;
    }
  } catch (e) {
    log('tryInstall err: ' + String((e && e.message) || e));
  }
  return false;
}

function install() {
  app.whenReady().then(() => {
    let attempts = 0;
    let timer = null;
    const tick = () => {
      attempts++;
      if (tryInstall() || attempts >= 30) {
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      }
    };
    if (!tryInstall()) {
      timer = setInterval(tick, 1000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
  });
}

module.exports = { install };
