// Node (main process) half of the HarmonyOS HW/SW collaboration center builtin mod.
// Bridges Folium RPC calls from client.mjs to the app's native control bridge (ohos-hw-control.cjs).
'use strict';

const path = require('path');

module.exports = function activate(api) {
  let control = null;
  try {
    const p = path.join(process.resourcesPath, 'app', 'ohos-hw-control.cjs');
    control = require(p);
    api.log.info('ohos-hw-center loaded control bridge from', p);
  } catch (e) {
    api.log.error('ohos-hw-center failed to load control bridge:', e);
  }

  api.rpc.handle('hw.getState', async () => {
    if (!control) return { ok: false, error: 'control bridge unavailable' };
    return await control.handle('getState', {});
  });

  api.rpc.handle('hw.action', async (req) => {
    if (!control) return { ok: false, error: 'control bridge unavailable' };
    if (!req || typeof req.action !== 'string') return { ok: false, error: 'invalid action' };
    return await control.handle(req.action, req);
  });

  return () => {
    api.log.info('ohos-hw-center main deactivated');
  };
};
