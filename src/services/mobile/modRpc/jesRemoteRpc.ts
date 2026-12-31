// src/services/mobile/modRpc/jesRemoteRpc.ts
// 鸿蒙移动端 JES 手机遥控后端：直连 NAS 远程中继 (wss://eva-01.cn:18080/jes-remote)
// 支持 6 位配对码、设备列表管理、实时播放状态广播与远端控制指令回传。

import { emitMobileModRpcMessage, readModState, writeModState } from './rpcBus';

const MOD_ID = 'just-enough-setting';
const STORE_KEY = '__mobile_jes_remote_v1';
const DEFAULT_RELAY_URL = 'https://eva-01.cn:18080/jes-remote';
const CODE_TTL_MS = 90 * 1000;

interface PairedDevice {
    tokenHash: string;
    token: string;
    deviceName: string;
    note: string;
    pairedAt: number;
    lastSeen: number;
    ip: string;
    platform: string;
    osVersion: string;
    appVersion: string;
}

interface StoredRemoteState {
    enabled: boolean;
    remoteMode: 'lan' | 'public' | 'relay';
    publicUrl: string;
    relayUrl: string;
    relayRoom: string;
    relaySecret: string;
    devices: PairedDevice[];
}

function randomHex(bytes: number): string {
    const arr = new Uint8Array(bytes);
    crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function makeCode(): string {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return String(buf[0] % 1000000).padStart(6, '0');
}

function buildShareUrl(st: StoredRemoteState): string {
    if (st.remoteMode === 'public' && st.publicUrl.trim()) {
        return st.publicUrl.trim().replace(/\/+$/, '');
    }
    const base = (st.relayUrl || DEFAULT_RELAY_URL).trim().replace(/\/+$/, '');
    return `${base}/?room=${encodeURIComponent(st.relayRoom)}`;
}

function buildRelayWsUrl(st: StoredRemoteState): string {
    const clean = (st.relayUrl || DEFAULT_RELAY_URL).trim().replace(/\/+$/, '');
    try {
        const parsed = new URL(clean);
        const proto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:';
        const p = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/, '');
        return `${proto}//${parsed.host}${p}/ws?role=host&room=${encodeURIComponent(st.relayRoom)}&secret=${encodeURIComponent(st.relaySecret)}`;
    } catch {
        return '';
    }
}

let stateCache: StoredRemoteState | null = null;
let code = makeCode();
let codeExpiresAt = Date.now() + CODE_TTL_MS;
let ws: WebSocket | null = null;
let relayConnected = false;
let relayError = '';
let reconnectTimer: number | null = null;
let latestSnapshot: Record<string, unknown> | null = null;
let latestQueue: Record<string, unknown> | null = null;
let latestTheme: Record<string, unknown> | null = null;
let latestConfig: Record<string, unknown> | null = null;
const activeHashes = new Set<string>();

async function ensureState(): Promise<StoredRemoteState> {
    if (stateCache) return stateCache;
    const saved = await readModState<Partial<StoredRemoteState> | null>(MOD_ID, STORE_KEY, null);
    stateCache = {
        enabled: saved?.enabled === true,
        remoteMode: saved?.remoteMode === 'public' ? 'public' : 'relay',
        publicUrl: typeof saved?.publicUrl === 'string' ? saved.publicUrl : '',
        relayUrl: typeof saved?.relayUrl === 'string' && saved.relayUrl.trim() ? saved.relayUrl.trim() : DEFAULT_RELAY_URL,
        relayRoom: typeof saved?.relayRoom === 'string' && saved.relayRoom.trim() ? saved.relayRoom.trim() : `folia_${randomHex(6)}`,
        relaySecret: typeof saved?.relaySecret === 'string' && saved.relaySecret.length >= 16 ? saved.relaySecret : randomHex(18),
        devices: Array.isArray(saved?.devices) ? saved.devices : [],
    };
    await writeModState(MOD_ID, STORE_KEY, stateCache);
    if (stateCache.enabled) connectRelay();
    return stateCache;
}

function saveState(): void {
    if (!stateCache) return;
    void writeModState(MOD_ID, STORE_KEY, stateCache);
}

function sendRelay(obj: Record<string, unknown>): void {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
        ws.send(JSON.stringify(obj));
    } catch {
        // ignore
    }
}

function stopRelay(): void {
    if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    relayConnected = false;
    activeHashes.clear();
    if (ws) {
        try { ws.close(); } catch { /* ignore */ }
        ws = null;
    }
}

function connectRelay(): void {
    if (!stateCache || !stateCache.enabled) return;
    stopRelay();
    const url = buildRelayWsUrl(stateCache);
    if (!url) {
        relayError = '无效的中继地址';
        return;
    }
    try {
        const sock = new WebSocket(url);
        ws = sock;
        sock.onopen = () => {
            if (ws !== sock) return;
            relayConnected = true;
            relayError = '';
            emitMobileModRpcMessage(MOD_ID, 'remote.active', { active: true });
        };
        sock.onmessage = (ev) => {
            if (ws !== sock || !stateCache) return;
            let msg: Record<string, unknown>;
            try {
                msg = JSON.parse(String(ev.data || '{}')) as Record<string, unknown>;
            } catch {
                return;
            }
            const kind = String(msg.kind || '');
            const cid = String(msg.cid || '');
            const payload = (msg.payload && typeof msg.payload === 'object') ? (msg.payload as Record<string, unknown>) : msg;
            if (kind === 'pair') {
                const candidate = String(payload.code || '');
                if (!code || Date.now() > codeExpiresAt || candidate !== code) {
                    sendRelay({ kind: 'toClient', cid, payload: { kind: 'pairResult', ok: false, error: 'invalid-or-expired-code' } });
                    return;
                }
                const tok = randomHex(24);
                const tokHash = `m_${randomHex(10)}`;
                const dev: PairedDevice = {
                    tokenHash: tokHash,
                    token: tok,
                    deviceName: String(payload.deviceName || '网页遥控器').slice(0, 60),
                    note: '',
                    pairedAt: Date.now(),
                    lastSeen: Date.now(),
                    ip: 'relay',
                    platform: String(payload.platform || 'web'),
                    osVersion: '',
                    appVersion: '',
                };
                stateCache.devices = [...stateCache.devices.slice(-7), dev];
                code = makeCode();
                codeExpiresAt = Date.now() + CODE_TTL_MS;
                saveState();
                sendRelay({ kind: 'toClient', cid, payload: { kind: 'pairResult', ok: true, token: tok, tokenHash: tokHash } });
                return;
            }
            if (kind === 'auth') {
                const tok = String(payload.token || '');
                const hit = stateCache.devices.find((d) => d.token === tok);
                if (!hit) {
                    sendRelay({ kind: 'toClient', cid, payload: { kind: 'authFail' } });
                    return;
                }
                hit.lastSeen = Date.now();
                activeHashes.add(hit.tokenHash);
                sendRelay({ kind: 'authOk', cid, tokenHash: hit.tokenHash });
                if (latestSnapshot) sendRelay({ kind: 'toClient', cid, payload: latestSnapshot });
                if (latestConfig) sendRelay({ kind: 'toClient', cid, payload: latestConfig });
                if (latestQueue) sendRelay({ kind: 'toClient', cid, payload: latestQueue });
                if (latestTheme) sendRelay({ kind: 'toClient', cid, payload: latestTheme });
                return;
            }
            if (kind === 'command') {
                const tok = String(msg.token || '');
                const hit = stateCache.devices.find((d) => d.token === tok);
                if (!hit) {
                    sendRelay({ kind: 'toClient', cid, payload: { kind: 'revoked', reason: 'unauthorized' } });
                    return;
                }
                hit.lastSeen = Date.now();
                emitMobileModRpcMessage(MOD_ID, 'remote.command', payload);
                return;
            }
            if (kind === 'unpair') {
                const tok = String(msg.token || '');
                const before = stateCache.devices.length;
                stateCache.devices = stateCache.devices.filter((d) => d.token !== tok);
                if (stateCache.devices.length !== before) saveState();
            }
        };
        sock.onerror = () => {
            if (ws !== sock) return;
            relayError = '远程中继连接异常';
        };
        sock.onclose = () => {
            if (ws !== sock) return;
            ws = null;
            relayConnected = false;
            if (stateCache?.enabled) {
                reconnectTimer = window.setTimeout(() => connectRelay(), 3500);
            }
        };
    } catch (err) {
        relayError = err instanceof Error ? err.message : String(err);
        relayConnected = false;
    }
}

function buildStatus(st: StoredRemoteState) {
    const shareUrl = buildShareUrl(st);
    return {
        available: true,
        reason: '',
        enabled: st.enabled,
        running: st.enabled && relayConnected,
        host: shareUrl,
        port: 0,
        portFallback: null,
        addresses: [],
        online: activeHashes.size,
        code,
        expiresAt: codeExpiresAt,
        ttlMs: CODE_TTL_MS,
        discovery: false,
        remoteMode: st.remoteMode,
        publicUrl: st.publicUrl,
        relayUrl: st.relayUrl,
        relayRoom: st.relayRoom,
        relayConnected,
        relayError,
        remoteShareUrl: shareUrl,
        devices: st.devices.map((d) => ({
            tokenHash: d.tokenHash,
            deviceName: d.deviceName,
            note: d.note,
            pairedAt: d.pairedAt,
            lastSeen: d.lastSeen,
            ip: d.ip,
            platform: d.platform,
            osVersion: d.osVersion,
            appVersion: d.appVersion,
            online: activeHashes.has(d.tokenHash),
            connection: activeHashes.has(d.tokenHash) ? 'online' : 'offline',
        })),
    };
}

export async function handleJesRemoteRpc(name: string, args: unknown[]): Promise<unknown> {
    const st = await ensureState();
    if (name === 'remote.status') return buildStatus(st);
    if (name === 'remote.regenerate' || name === 'remote.addDevice') {
        code = makeCode();
        codeExpiresAt = Date.now() + CODE_TTL_MS;
        return name === 'remote.addDevice'
            ? { ok: st.enabled, error: st.enabled ? undefined : 'not-enabled', status: buildStatus(st) }
            : buildStatus(st);
    }
    if (name === 'remote.setEnabled') {
        st.enabled = Boolean(args[0]);
        saveState();
        if (st.enabled) connectRelay();
        else {
            stopRelay();
            emitMobileModRpcMessage(MOD_ID, 'remote.active', { active: false });
        }
        return { ok: true, status: buildStatus(st) };
    }
    if (name === 'remote.setRemoteConfig') {
        const patch = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        if (patch.remoteMode === 'lan' || patch.remoteMode === 'public' || patch.remoteMode === 'relay') {
            st.remoteMode = patch.remoteMode === 'lan' ? 'relay' : patch.remoteMode;
        }
        if (typeof patch.publicUrl === 'string') st.publicUrl = patch.publicUrl.trim();
        if (typeof patch.relayUrl === 'string' && patch.relayUrl.trim()) st.relayUrl = patch.relayUrl.trim();
        saveState();
        if (st.enabled) connectRelay();
        return { ok: true, status: buildStatus(st) };
    }
    if (name === 'remote.revoke') {
        const hash = String(args[0] || '');
        const before = st.devices.length;
        st.devices = st.devices.filter((d) => d.tokenHash !== hash);
        activeHashes.delete(hash);
        if (st.devices.length !== before) {
            saveState();
            sendRelay({ kind: 'kick', tokenHash: hash, payload: { kind: 'revoked', reason: 'revoked-by-host' } });
        }
        return { ok: st.devices.length !== before, status: buildStatus(st) };
    }
    if (name === 'remote.disconnect') {
        const hash = String(args[0] || '');
        activeHashes.delete(hash);
        sendRelay({ kind: 'kick', tokenHash: hash, payload: { kind: 'disconnected', reason: 'by-host' } });
        return { ok: true, closed: 1, status: buildStatus(st) };
    }
    if (name === 'remote.note') {
        const p = (args[0] && typeof args[0] === 'object') ? (args[0] as { tokenHash?: string; note?: string }) : {};
        const hit = st.devices.find((d) => d.tokenHash === p.tokenHash);
        if (hit) {
            hit.note = String(p.note || '').slice(0, 40);
            saveState();
        }
        return { ok: Boolean(hit), status: buildStatus(st) };
    }
    if (name === 'remote.state') {
        const p = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        latestSnapshot = { ...(latestSnapshot || {}), ...p, kind: 'state' };
        sendRelay({ kind: 'broadcast', payload: latestSnapshot });
        return { ok: true };
    }
    if (name === 'remote.position') {
        const p = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        sendRelay({ kind: 'broadcast', payload: { ...p, kind: 'position' } });
        return { ok: true };
    }
    if (name === 'remote.lyrics') {
        const p = (args[0] && typeof args[0] === 'object') ? (args[0] as { lines?: unknown[] }) : {};
        if (latestSnapshot && Array.isArray(p.lines)) {
            latestSnapshot = { ...latestSnapshot, lyrics: p.lines };
            sendRelay({ kind: 'broadcast', payload: latestSnapshot });
        }
        return { ok: true };
    }
    if (name === 'remote.queue') {
        const p = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        latestQueue = { ...p, kind: 'queue' };
        sendRelay({ kind: 'broadcast', payload: latestQueue });
        return { ok: true };
    }
    if (name === 'remote.theme') {
        const p = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        latestTheme = { ...p, kind: 'theme' };
        sendRelay({ kind: 'broadcast', payload: latestTheme });
        return { ok: true };
    }
    if (name === 'remote.config') {
        const p = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        latestConfig = { ...p, kind: 'config' };
        sendRelay({ kind: 'broadcast', payload: latestConfig });
        return { ok: true };
    }
    if (name === 'remote.appLinks') {
        return {
            ok: true,
            android: { version: '', tag: '', url: 'https://github.com/minecraftmc22/folia-remote/releases/latest', apkUrl: '' },
            ios: { version: '', tag: '', url: 'https://github.com/minecraftmc22/folia-remote/releases?q=ios-', apkUrl: '' },
            fetchedAt: Date.now(),
        };
    }
    return { ok: true };
}
