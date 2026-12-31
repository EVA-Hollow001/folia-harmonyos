'use strict';

const dgram = require('dgram');

const MAGIC = 'MINERADIO_TOGETHER_V1';
const DEFAULT_DISCOVERY_PORT = 17862;

class LanDiscovery {
  constructor({ getAdvertisement, port = DEFAULT_DISCOVERY_PORT, onLog = () => {} }) {
    this.getAdvertisement = getAdvertisement;
    this.port = Number(port) || DEFAULT_DISCOVERY_PORT;
    this.onLog = onLog;
    this.socket = null;
  }

  async start() {
    if (this.socket) return true;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('message', (buffer, remote) => {
      let message;
      try { message = JSON.parse(buffer.toString('utf8')); } catch (_) { return; }
      if (!message || message.magic !== MAGIC || message.kind !== 'QUERY') return;
      const ad = this.getAdvertisement();
      if (!ad) return;
      const payload = Buffer.from(JSON.stringify({ magic: MAGIC, kind: 'ROOM', ...ad }));
      socket.send(payload, remote.port, remote.address);
    });
    socket.on('error', (error) => {
      this.onLog('warn', `LAN discovery socket error: ${error.code || error.message}`);
    });
    try {
      await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(this.port, '0.0.0.0', () => {
          socket.removeListener('error', reject);
          socket.setBroadcast(true);
          resolve();
        });
      });
      this.socket = socket;
      return true;
    } catch (error) {
      try { socket.close(); } catch (_) { }
      this.onLog('warn', `LAN discovery UDP ${this.port} disabled: ${error.code || error.message}`);
      return false;
    }
  }

  close() {
    if (!this.socket) return;
    try { this.socket.close(); } catch (_) { }
    this.socket = null;
  }
}

module.exports = { LanDiscovery, MAGIC, DEFAULT_DISCOVERY_PORT };
