// src/services/mobile/modRpc/togetherRpc.ts
// 鸿蒙移动端「Jiafee 一起听」原生 WebSocket 后端
// 走 ArkTS @kit.NetworkKit webSocket（可带 x-mineradio-authorization 自定义头且无浏览器 Origin 头），
// 直接兼容自建 NAS wss://eva-01.cn:18080/together 服务。

import { emitMobileModRpcMessage, makeId, readModState, writeModState } from './rpcBus';

const MOD_ID = 'jiafee-together-listen';
const CFG_KEY = 'config';

interface SavedServer {
    id: string;
    name: string;
    address: string;
    lastStatus?: string;
    requiresAuthorization?: boolean;
}

interface TogetherConfig {
    clientId: string;
    profile: { name: string; avatar: string; platform: string; uid: string };
    savedServers: SavedServer[];
}

interface MobileWsBridge {
    wsConnect?: (req: { id: string; url: string; headers?: Record<string, string> }) => Promise<{ ok: boolean }>;
    wsSend?: (id: string, data: string) => Promise<{ ok: boolean }>;
    wsClose?: (id: string, code?: number, reason?: string) => Promise<{ ok: boolean }>;
    httpFetch?: (req: { url: string; method?: string; timeoutMs?: number }) => Promise<{ ok: boolean; status: number; body: string }>;
    on?: (name: string, fn: (data: unknown) => void) => () => void;
}

const getBridge = (): MobileWsBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileWsBridge }).foliaMobile
        : undefined
);

let cfgCache: TogetherConfig | null = null;
let connectionState: 'idle' | 'connecting' | 'connected' = 'idle';
let roomState: Record<string, unknown> | null = null;
let activeSocketId = '';
let activeTargetDisplay = '';
let activeWsUrl = '';
let latencyMs = 0;
let heartbeatTimer = 0;
let pendingAdmission: { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number } | null = null;
let wsUnsubscribers: Array<() => void> = [];

async function ensureConfig(): Promise<TogetherConfig> {
    if (cfgCache) return cfgCache;
    const saved = await readModState<Partial<TogetherConfig>>(MOD_ID, CFG_KEY, {});
    const defaultServers: SavedServer[] = [
        {
            id: 'nas-default',
            name: '自建 NAS 一起听 (eva-01.cn)',
            address: 'wss://eva-01.cn:18080/together',
            requiresAuthorization: true,
        },
    ];
    cfgCache = {
        clientId: saved.clientId || makeId('mob'),
        profile: {
            name: saved.profile?.name || 'Folia 手机端',
            avatar: saved.profile?.avatar || '',
            platform: 'harmonyos-mobile',
            uid: saved.profile?.uid || makeId('uid'),
        },
        savedServers: Array.isArray(saved.savedServers) && saved.savedServers.length > 0
            ? saved.savedServers
            : defaultServers,
    };
    return cfgCache;
}

async function persistConfig(): Promise<void> {
    if (!cfgCache) return;
    await writeModState(MOD_ID, CFG_KEY, cfgCache);
}

function buildStatus(cfg: TogetherConfig) {
    return {
        connectionState,
        clientId: cfg.clientId,
        room: roomState,
        hosting: false,
        host: null,
        target: activeTargetDisplay,
        savedServers: cfg.savedServers.map((s) => ({ ...s, requiresAuthorization: true })),
        profile: { ...cfg.profile },
        latencyMs,
        transport: {
            kind: 'public',
            label: '公网 / WSS',
            latencyMs,
            quality: latencyMs > 0 && latencyMs <= 60 ? 'excellent' : (latencyMs > 0 && latencyMs <= 180 ? 'good' : 'measuring'),
            qualityLabel: latencyMs > 0 && latencyMs <= 60 ? '低延迟' : (latencyMs > 0 && latencyMs <= 180 ? '良好' : '检测中'),
            syncProfile: 'balanced',
        },
    };
}

function normalizeWsTarget(rawInput: string): { url: string; displayAddress: string } {
    let raw = String(rawInput || '').trim();
    if (!raw) throw new Error('请输入服务器地址（例如 wss://eva-01.cn:18080/together）');
    if (raw.startsWith('tcp://')) {
        throw new Error('手机端请使用 wss:// 或 ws:// 地址（如 wss://eva-01.cn:18080/together）');
    }
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        raw = `wss://${raw}`;
    }
    const parsed = new URL(raw);
    if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
        throw new Error('手机端仅支持 wss:// 或 ws:// 地址（推荐 wss://eva-01.cn:18080/together）');
    }
    if (!parsed.pathname || parsed.pathname === '/') {
        parsed.pathname = '/together';
    }
    parsed.search = '';
    const displayAddress = `${parsed.hostname}${parsed.port ? ':' + parsed.port : ''}`;
    return { url: parsed.toString(), displayAddress };
}

function stopHeartbeat(): void {
    if (heartbeatTimer) {
        window.clearInterval(heartbeatTimer);
        heartbeatTimer = 0;
    }
}

function startHeartbeat(cfg: TogetherConfig): void {
    stopHeartbeat();
    heartbeatTimer = window.setInterval(() => {
        if (!activeSocketId || connectionState !== 'connected') return;
        const sentAt = Date.now();
        void sendEnvelope(cfg, 'HEARTBEAT', { sentAt }, 'system', makeId('hb'));
    }, 10000);
}

async function sendEnvelope(
    cfg: TogetherConfig,
    action: string,
    payload: Record<string, unknown>,
    source: string,
    operationId: string,
): Promise<boolean> {
    const api = getBridge();
    if (!api?.wsSend || !activeSocketId) return false;
    const msg = {
        id: makeId('msg'),
        type: action,
        action,
        serverId: String(roomState?.serverId || ''),
        senderId: cfg.clientId,
        operationId: operationId || makeId('op'),
        timestamp: Date.now(),
        source: source === 'system' ? 'system' : 'local',
        version: Number(roomState?.version ?? roomState?.stateVersion ?? 0) || 0,
        stateVersion: Number(roomState?.stateVersion ?? roomState?.version ?? 0) || 0,
        payload,
    };
    try {
        const res = await api.wsSend(activeSocketId, JSON.stringify(msg));
        return res?.ok !== false;
    } catch {
        return false;
    }
}

function teardownWsListeners(): void {
    wsUnsubscribers.splice(0).forEach((fn) => {
        try { fn(); } catch { /* ignore */ }
    });
}

function handleIncomingJson(cfg: TogetherConfig, rawText: string): void {
    let msg: Record<string, unknown> | null = null;
    try {
        msg = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
        return;
    }
    if (!msg) return;
    const type = String(msg.type || msg.action || '').toUpperCase();
    const payload = (msg.payload && typeof msg.payload === 'object') ? (msg.payload as Record<string, unknown>) : {};

    if (type === 'HEARTBEAT') {
        const sentAt = Number(payload.sentAt || 0);
        if (sentAt > 0) latencyMs = Math.max(1, Date.now() - sentAt);
        return;
    }

    if (type === 'ROOM_STATE') {
        roomState = (payload.state && typeof payload.state === 'object')
            ? (payload.state as Record<string, unknown>)
            : payload;
        if (pendingAdmission) {
            const p = pendingAdmission;
            pendingAdmission = null;
            window.clearTimeout(p.timer);
            connectionState = 'connected';
            startHeartbeat(cfg);
            emitMobileModRpcMessage(MOD_ID, 'event', { kind: 'status', status: buildStatus(cfg) });
            p.resolve(buildStatus(cfg));
        }
        emitMobileModRpcMessage(MOD_ID, 'event', {
            kind: 'room-state',
            state: roomState,
            operationId: String(msg.operationId || ''),
        });
        return;
    }

    if (type === 'MESSAGE_SEND') {
        emitMobileModRpcMessage(MOD_ID, 'event', {
            kind: 'message',
            ...payload,
            senderId: msg.senderId,
            timestamp: msg.timestamp,
        });
        return;
    }

    if (type === 'ERROR') {
        const code = String(payload.code || payload.error || msg.code || 'ERROR');
        if (pendingAdmission) {
            const p = pendingAdmission;
            pendingAdmission = null;
            window.clearTimeout(p.timer);
            p.reject(new Error(`联机错误：${code}`));
        }
        emitMobileModRpcMessage(MOD_ID, 'event', {
            kind: 'error',
            code,
            operationId: String(msg.operationId || ''),
        });
    }
}

async function closeActiveSocket(cfg: TogetherConfig): Promise<void> {
    stopHeartbeat();
    if (pendingAdmission) {
        const p = pendingAdmission;
        pendingAdmission = null;
        window.clearTimeout(p.timer);
        p.reject(new Error('连接已取消'));
    }
    const sid = activeSocketId;
    activeSocketId = '';
    teardownWsListeners();
    if (sid) {
        await getBridge()?.wsClose?.(sid, 1000, 'leave')?.catch(() => {});
    }
    connectionState = 'idle';
    roomState = null;
    emitMobileModRpcMessage(MOD_ID, 'event', { kind: 'status', status: buildStatus(cfg) });
}

export async function handleTogetherRpc(name: string, args: unknown[]): Promise<unknown> {
    const cfg = await ensureConfig();

    if (name === 'status') return buildStatus(cfg);
    if (name === 'getProfile') return { ...cfg.profile };
    if (name === 'saveProfile') {
        const p = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        cfg.profile = {
            ...cfg.profile,
            name: String(p.name ?? cfg.profile.name).trim().slice(0, 64) || 'Folia 手机端',
            avatar: String(p.avatar ?? cfg.profile.avatar),
        };
        await persistConfig();
        return { ...cfg.profile };
    }
    if (name === 'listSaved') {
        return cfg.savedServers.map((s) => ({ ...s, requiresAuthorization: true }));
    }
    if (name === 'saveServer') {
        const s = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        const address = String(s.address || '').trim();
        if (!address) throw new Error('地址不能为空');
        const id = typeof s.id === 'string' && s.id ? s.id : makeId('srv');
        const entry: SavedServer = {
            id,
            name: String(s.name || address).slice(0, 64),
            address,
            requiresAuthorization: true,
        };
        const idx = cfg.savedServers.findIndex((x) => x.id === id);
        if (idx >= 0) cfg.savedServers[idx] = entry; else cfg.savedServers.push(entry);
        await persistConfig();
        return { ...entry };
    }
    if (name === 'deleteServer') {
        const id = String(args[0] || '');
        cfg.savedServers = cfg.savedServers.filter((x) => x.id !== id);
        await persistConfig();
        return { ok: true };
    }
    if (name === 'discover') {
        return [];
    }
    if (name === 'createRoom') {
        throw new Error('手机端暂不支持本机开房，请直接连接 NAS 自建房间（默认已填入 wss://eva-01.cn:18080/together）');
    }
    if (name === 'probe' || name === 'diagnose') {
        const target = normalizeWsTarget(String(args[0] || ''));
        const httpUrl = target.url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/together$/, '/status');
        const api = getBridge();
        if (!api?.httpFetch) return { ok: false, error: 'httpFetch unavailable' };
        const t0 = Date.now();
        const res = await api.httpFetch({ url: httpUrl, method: 'GET', timeoutMs: 8000 });
        return {
            ok: res.ok,
            status: res.status,
            latencyMs: Date.now() - t0,
            url: httpUrl,
            detail: res.body?.slice(0, 240) || '',
        };
    }
    if (name === 'leave') {
        await closeActiveSocket(cfg);
        return buildStatus(cfg);
    }
    if (name === 'sendOperation') {
        const action = String(args[0] || '').toUpperCase();
        const payload = (args[1] && typeof args[1] === 'object') ? (args[1] as Record<string, unknown>) : {};
        const source = String(args[2] || 'local');
        const operationId = String(args[3] || makeId('op'));
        const ok = await sendEnvelope(cfg, action, payload, source, operationId);
        return { ok, operationId };
    }
    if (name === 'connect') {
        const target = normalizeWsTarget(String(args[0] || ''));
        const opts = (args[1] && typeof args[1] === 'object') ? (args[1] as Record<string, unknown>) : {};
        const authCode = String(opts.authorizationCode || '').trim();
        if (!/^\d{6}$/.test(authCode)) {
            throw new Error('请输入服务器显示的 6 位授权码');
        }
        const api = getBridge();
        if (!api?.wsConnect || !api?.on) {
            throw new Error('移动端原生 WebSocket 桥未就绪');
        }

        await closeActiveSocket(cfg);
        const sid = makeId('ws');
        activeSocketId = sid;
        activeWsUrl = target.url;
        activeTargetDisplay = target.displayAddress;
        connectionState = 'connecting';
        emitMobileModRpcMessage(MOD_ID, 'event', { kind: 'status', status: buildStatus(cfg) });

        return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
                if (pendingAdmission) {
                    pendingAdmission = null;
                    void closeActiveSocket(cfg);
                    reject(new Error(`连接超时：请检查 ${activeWsUrl} 与授权码`));
                }
            }, 10000);
            pendingAdmission = { resolve, reject, timer };

            wsUnsubscribers.push(api.on!('ws:open', (ev) => {
                const d = ev as { id?: string } | null;
                if (d?.id !== sid) return;
                void sendEnvelope(cfg, 'HELLO', {
                    name: cfg.profile.name,
                    avatar: cfg.profile.avatar,
                    platform: cfg.profile.platform,
                    uid: cfg.profile.uid,
                }, 'system', makeId('hello'));
            }));
            wsUnsubscribers.push(api.on!('ws:message', (ev) => {
                const d = ev as { id?: string; data?: string } | null;
                if (d?.id !== sid || typeof d.data !== 'string') return;
                handleIncomingJson(cfg, d.data);
            }));
            wsUnsubscribers.push(api.on!('ws:error', (ev) => {
                const d = ev as { id?: string; message?: string } | null;
                if (d?.id !== sid) return;
                if (pendingAdmission) {
                    const p = pendingAdmission;
                    pendingAdmission = null;
                    window.clearTimeout(p.timer);
                    void closeActiveSocket(cfg);
                    p.reject(new Error(d.message || 'WebSocket 连接失败'));
                }
            }));
            wsUnsubscribers.push(api.on!('ws:close', (ev) => {
                const d = ev as { id?: string; code?: number; reason?: string } | null;
                if (d?.id !== sid) return;
                stopHeartbeat();
                teardownWsListeners();
                activeSocketId = '';
                connectionState = 'idle';
                roomState = null;
                if (pendingAdmission) {
                    const p = pendingAdmission;
                    pendingAdmission = null;
                    window.clearTimeout(p.timer);
                    p.reject(new Error(`连接已关闭 (${d.code ?? 0} ${d.reason ?? ''})`));
                }
                emitMobileModRpcMessage(MOD_ID, 'event', { kind: 'status', status: buildStatus(cfg) });
            }));

            void api.wsConnect!({
                id: sid,
                url: target.url,
                headers: { 'x-mineradio-authorization': authCode },
            }).then((res) => {
                if (!res?.ok && pendingAdmission) {
                    const p = pendingAdmission;
                    pendingAdmission = null;
                    window.clearTimeout(p.timer);
                    void closeActiveSocket(cfg);
                    p.reject(new Error('无法建立 WSS 连接'));
                }
            }).catch((err) => {
                if (pendingAdmission) {
                    const p = pendingAdmission;
                    pendingAdmission = null;
                    window.clearTimeout(p.timer);
                    void closeActiveSocket(cfg);
                    p.reject(err instanceof Error ? err : new Error(String(err)));
                }
            });
        });
    }

    return buildStatus(cfg);
}
