'use strict';

const fs = require('fs');
const path = require('path');
const { MultiRoomService } = require('./lib/multi-room-service.cjs');
const { LanDiscovery } = require('./lib/discovery.cjs');
const { AdminServer } = require('./lib/admin-server.cjs');

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!Object.prototype.hasOwnProperty.call(process.env, key)) {
      process.env[key] = value;
    }
  }
}

function log(level, message) {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level.toUpperCase()}] ${message}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function envBool(name, fallback = false) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  return /^(?:1|true|yes|on)$/i.test(String(raw).trim());
}

async function main() {
  loadDotEnv(path.resolve(__dirname, '.env'));

  const listenHost = process.env.LISTEN_HOST || '0.0.0.0';
  const listenPort = Number(process.env.LISTEN_PORT || 17861);
  const roomName = process.env.ROOM_NAME || 'Folia 一起听';
  const dataDir = process.env.DATA_DIR || path.resolve(__dirname, 'data');
  const authCodesSpec = process.env.AUTH_CODES || '';
  const wsPaths = process.env.WS_PATHS || '/together,/together-listen';
  const trustProxy = envBool('TRUST_PROXY', true);
  const heartbeatTimeoutMs = Number(process.env.HEARTBEAT_TIMEOUT_MS || 40000);
  const enableDiscovery = envBool('ENABLE_LAN_DISCOVERY', true);
  const discoveryPort = Number(process.env.DISCOVERY_PORT || 17862);
  const adminEnabled = envBool('ADMIN_ENABLED', true);
  const adminHost = process.env.ADMIN_HOST || '0.0.0.0';
  const adminPort = Number(process.env.ADMIN_PORT || 17863);
  const adminAllowPrivateOnly = envBool('ADMIN_ALLOW_PRIVATE_ONLY', true);

  const service = new MultiRoomService({
    host: listenHost,
    port: listenPort,
    baseName: roomName,
    dataDir,
    authCodesSpec,
    wsPaths,
    trustProxy,
    heartbeatTimeoutMs,
    onLog: log,
  });
  const addr = await service.start();
  log('info', `Together Listen server listening on ${addr.host}:${addr.port} (TCP + WS ${[...service.wsPaths].join(', ')})`);

  let discovery = null;
  if (enableDiscovery) {
    discovery = new LanDiscovery({
      port: discoveryPort,
      getAdvertisement: () => service.advertisement(),
      onLog: log,
    });
    const ok = await discovery.start();
    if (ok) log('info', `LAN UDP discovery listening on 0.0.0.0:${discoveryPort}`);
  }

  let admin = null;
  if (adminEnabled) {
    const lanHost = process.env.LAN_TCP_HOST || '';
    const tsHost = process.env.TAILSCALE_TCP_HOST || '';
    admin = new AdminServer({
      service,
      host: adminHost,
      port: adminPort,
      allowPrivateOnly: adminAllowPrivateOnly,
      endpoints: {
        publicWss: process.env.PUBLIC_WSS_URL || '',
        lanTcp: lanHost ? `${lanHost}:${addr.port}` : '',
        tailscaleTcp: tsHost ? `${tsHost}:${addr.port}` : '',
      },
      onLog: log,
    });
    const adminAddr = await admin.start();
    log('info', `Admin panel listening on ${adminAddr.host}:${adminAddr.port} (privateOnly=${adminAllowPrivateOnly})`);
  }

  for (const room of service.listRooms()) {
    log('info', `Room ready: "${room.name}" (id=${room.id}, serverId=${room.serverId}, code=${room.authorizationCode})`);
  }

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    log('info', `Received ${signal}, shutting down...`);
    try { if (discovery) discovery.close(); } catch (_) { }
    try { if (admin) await admin.stop(); } catch (_) { }
    try { await service.stop('SERVER_CLOSED'); } catch (_) { }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  log('error', error && error.stack ? error.stack : String(error));
  process.exit(1);
});
