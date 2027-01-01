// HarmonyOS persistent safeStorage compatibility layer.
// Fixes two OHOS Electron issues:
//   1) Reinstalling / upgrading HAP via `hdc uninstall -k` + `hdc install` wipes native HUKS keys,
//      causing saved sessions (QQ_API_AUTH_SESSION_V1, SPOTIFY_SESSION_V1, mod secrets, etc.) to fail decrypting.
//   2) Legacy OHOS builds stored secrets with prefix `OHOS_PLAIN_V1:<base64>`, which upstream decryptString rejects.
// Encrypts new secrets with AES-256-GCM using a persisted key file in userData/.ohos-vault-key,
// and decrypts OHOS_AES_V1:, OHOS_PLAIN_V1:, or falls back to native HUKS decryptString.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { app, safeStorage } = require('electron');

const AES_PREFIX = 'OHOS_AES_V1:';
const PLAIN_PREFIX = 'OHOS_PLAIN_V1:';
const KEY_FILENAME = '.ohos-vault-key';

let installed = false;
let cachedKey = null;

function getKeyPath() {
  return path.join(app.getPath('userData'), KEY_FILENAME);
}

function getMasterKey() {
  if (cachedKey) return cachedKey;
  const keyFile = getKeyPath();
  let existed = false;
  try {
    existed = fs.existsSync(keyFile);
    if (existed) {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        cachedKey = Buffer.from(hex, 'hex');
        return cachedKey;
      }
      throw new Error('corrupt vault key format');
    }
  } catch (e) {
    if (e && e.code !== 'ENOENT' && existed) {
      console.error('[ohos-safe-storage] refusing to overwrite unreadable existing key:', e && e.message);
      throw e;
    }
    console.warn('[ohos-safe-storage] read key failed:', e && e.message);
  }
  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  try {
    fs.writeFileSync(keyFile, key.toString('hex'), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    cachedKey = key;
    return cachedKey;
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        cachedKey = Buffer.from(hex, 'hex');
        return cachedKey;
      }
    }
    console.error('[ohos-safe-storage] persist key failed:', err && err.message);
    throw err;
  }
}

function tryGetMasterKey() {
  try {
    return getMasterKey();
  } catch (_) {
    return null;
  }
}

function install() {
  if (installed) return;
  if (!safeStorage) {
    console.warn('[ohos-safe-storage] electron.safeStorage missing');
    return;
  }
  installed = true;

  const origDecrypt = typeof safeStorage.decryptString === 'function'
    ? safeStorage.decryptString.bind(safeStorage)
    : null;
  const origAvail = typeof safeStorage.isEncryptionAvailable === 'function'
    ? safeStorage.isEncryptionAvailable.bind(safeStorage)
    : null;

  safeStorage.isEncryptionAvailable = () => Boolean(tryGetMasterKey());

  safeStorage.encryptString = (plaintext) => {
    const key = getMasterKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plainBuf = Buffer.from(plaintext === null || plaintext === undefined ? '' : String(plaintext), 'utf8');
    const ct = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.from(
      AES_PREFIX + iv.toString('base64') + ':' + tag.toString('base64') + ':' + ct.toString('base64'),
      'utf8'
    );
  };

  safeStorage.decryptString = (buf) => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const str = b.toString('utf8');

    if (str.startsWith(AES_PREFIX)) {
      const parts = str.slice(AES_PREFIX.length).split(':');
      if (parts.length !== 3) {
        throw new Error('Invalid OHOS_AES_V1 ciphertext format');
      }
      const key = getMasterKey();
      const iv = Buffer.from(parts[0].replace(/\s+/g, ''), 'base64');
      const tag = Buffer.from(parts[1].replace(/\s+/g, ''), 'base64');
      const ct = Buffer.from(parts[2].replace(/\s+/g, ''), 'base64');
      if (iv.length !== 12 || tag.length !== 16) {
        throw new Error('Invalid OHOS_AES_V1 iv/tag length');
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    }

    if (str.startsWith(PLAIN_PREFIX)) {
      const payload = str.slice(PLAIN_PREFIX.length).replace(/\s+/g, '');
      return Buffer.from(payload, 'base64').toString('utf8');
    }

    if (origDecrypt) {
      return origDecrypt(b);
    }
    throw new Error('Native safeStorage.decryptString unavailable (origAvail=' + (origAvail ? origAvail() : 'none') + ')');
  };

  console.info('[ohos-safe-storage] persistent AES-256-GCM + OHOS_PLAIN_V1 compat layer installed');
}

module.exports = { install, AES_PREFIX, PLAIN_PREFIX };
