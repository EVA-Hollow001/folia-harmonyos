// src/services/mobile/sources/mobileCookieJar.ts
// 鸿蒙手机版轻量持久化 Cookie 容器（双写 localStorage + PreferencesVault）

const STORAGE_KEY = 'folia_mobile_cookie_jar_v1';

type JarMap = Record<string, Record<string, string>>;

interface VaultBridge {
    vaultGet?: (key: string) => Promise<string | null>;
    vaultSet?: (key: string, value: string) => Promise<boolean>;
}

const getVault = (): VaultBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: VaultBridge }).foliaMobile
        : undefined
);

let memoryJar: JarMap | null = null;

function readJar(): JarMap {
    if (memoryJar) return memoryJar;
    if (typeof window === 'undefined') {
        memoryJar = {};
        return memoryJar;
    }
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as JarMap;
            if (parsed && typeof parsed === 'object') {
                memoryJar = parsed;
                return memoryJar;
            }
        }
    } catch {
        // ignore
    }
    memoryJar = {};
    return memoryJar;
}

function persistJar(): void {
    if (!memoryJar || typeof window === 'undefined') return;
    const raw = JSON.stringify(memoryJar);
    try {
        localStorage.setItem(STORAGE_KEY, raw);
    } catch {
        // ignore
    }
    void getVault()?.vaultSet?.(STORAGE_KEY, raw)?.catch(() => undefined);
}

let hydratePromise: Promise<void> | null = null;

export function ensureMobileCookieJarHydrated(): Promise<void> {
    if (!hydratePromise) {
        hydratePromise = hydrateMobileCookieJar().catch(() => undefined);
    }
    return hydratePromise;
}

export async function hydrateMobileCookieJar(): Promise<void> {
    if (typeof window === 'undefined') return;
    const vault = getVault();
    if (!vault?.vaultGet) return;
    try {
        const raw = await vault.vaultGet(STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as JarMap;
        if (parsed && typeof parsed === 'object') {
            const current = readJar();
            const merged: JarMap = {};
            for (const [dom, bucket] of Object.entries(parsed)) {
                if (bucket && typeof bucket === 'object') {
                    merged[dom] = { ...bucket, ...(current[dom] || {}) };
                }
            }
            for (const [dom, bucket] of Object.entries(current)) {
                if (!(dom in merged) && bucket && typeof bucket === 'object') {
                    merged[dom] = { ...bucket };
                }
            }
            memoryJar = merged;
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(memoryJar));
            } catch {
                // ignore
            }
        }
    } catch {
        // ignore
    }
}

export function ingestSetCookies(domain: string, setCookies: readonly string[] | undefined): void {
    if (!setCookies || setCookies.length === 0) return;
    const jar = readJar();
    const bucket = jar[domain] ?? (jar[domain] = {});
    let changed = false;
    for (const line of setCookies) {
        const first = String(line || '').split(';')[0]?.trim();
        if (!first) continue;
        const eq = first.indexOf('=');
        if (eq <= 0) continue;
        const k = first.slice(0, eq).trim();
        const v = first.slice(eq + 1).trim();
        if (!k) continue;
        if (!v || v === '""') {
            if (k in bucket) {
                delete bucket[k];
                changed = true;
            }
        } else if (bucket[k] !== v) {
            bucket[k] = v;
            changed = true;
        }
    }
    if (changed) persistJar();
}

export function setManualCookie(domain: string, rawCookie: string): void {
    const jar = readJar();
    const bucket: Record<string, string> = {};
    for (const part of String(rawCookie || '').split(';')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const k = trimmed.slice(0, eq).trim();
        const v = trimmed.slice(eq + 1).trim();
        if (k && v) bucket[k] = v;
    }
    jar[domain] = bucket;
    persistJar();
}

export function getCookieRecord(domain: string): Record<string, string> {
    const jar = readJar();
    return { ...(jar[domain] ?? {}) };
}

export function getCookieValue(domain: string, name: string): string {
    const jar = readJar();
    return jar[domain]?.[name] ?? '';
}

export function getCookieHeader(domain: string): string {
    const jar = readJar();
    const bucket = jar[domain];
    if (!bucket) return '';
    return Object.entries(bucket)
        .filter(([k, v]) => Boolean(k) && Boolean(v))
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
}

export function clearDomainCookies(domain: string): void {
    const jar = readJar();
    if (domain in jar) {
        delete jar[domain];
        persistJar();
    }
}
