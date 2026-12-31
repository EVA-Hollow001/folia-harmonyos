// src/services/mobile/modRpc/rpcBus.ts
// 鸿蒙移动端 Mod RPC 推送总线与持久化工具

import type { ModRpcMessage } from '../../../mods/types';
import { mobileInvokeModStorage } from '../mobileModsBridge';

type RpcMsgListener = (msg: ModRpcMessage) => void;

const listeners = new Set<RpcMsgListener>();

export function subscribeMobileModRpcMessages(cb: RpcMsgListener): () => void {
    listeners.add(cb);
    return () => {
        listeners.delete(cb);
    };
}

export function emitMobileModRpcMessage(modId: string, name: string, payload: unknown): void {
    let json = 'null';
    try {
        json = JSON.stringify(payload ?? null);
    } catch {
        json = 'null';
    }
    const msg: ModRpcMessage = { modId, name, json };
    listeners.forEach((cb) => {
        try { cb(msg); } catch { /* ignore */ }
    });
}

export async function readModState<T>(modId: string, key: string, fallback: T): Promise<T> {
    try {
        const res = await mobileInvokeModStorage(modId, 'get', key);
        if (res.ok && res.result !== undefined && res.result !== null) {
            return res.result as T;
        }
    } catch {
        // fallback
    }
    return fallback;
}

export async function writeModState(modId: string, key: string, value: unknown): Promise<void> {
    await mobileInvokeModStorage(modId, 'set', key, value);
}

export function makeId(prefix = 'id'): string {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
