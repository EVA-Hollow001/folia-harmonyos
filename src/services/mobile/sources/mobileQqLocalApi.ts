// src/services/mobile/sources/mobileQqLocalApi.ts
// 鸿蒙手机版内置免后端 QQ 音乐协议引擎 v2
// 通过原生 foliaMobile.httpFetch 完整实现：
// - QQ 扫码 4 步 OAuth（ptqrshow → ptqrlogin → check_sig → login_jump → authorize → QQConnectLogin.LoginServer/QQLogin）
// - 微信扫码 OAuth（open.weixin.qq.com → lp.open.weixin.qq.com → music.login.LoginServer/Login）
// - 完整凭证 QqMobileCredential 持久化（localStorage + PreferencesVault）
// - 规范 musicu RPC：GetLoginUserInfo / Login 续期 / VipQuery / 自建与收藏歌单 / 我喜欢 / 收藏专辑 / 曲库详情
// - 精确 HTTP 401 语义（绝不把未登录/残缺旧 Cookie 报成 502 读取账号失败）

import {
    clearDomainCookies,
    ensureMobileCookieJarHydrated,
    getCookieHeader,
    getCookieValue,
    ingestSetCookies,
    setManualCookie,
} from './mobileCookieJar';

export const MOBILE_QQ_INTERNAL_ORIGIN = 'https://folia-mobile-qq.internal';
const QQ_COOKIE_DOMAIN = 'qq.com';
const QQ_LOGIN_DOMAIN = 'ptlogin2.qq.com';
const CRED_STORAGE_KEY = 'folia_mobile_qq_cred_v2';
const MUSICU_URL = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const ANDROID_UA = 'QQMusic 13000508(android 10)';

// 公开网页 / 微信扫码协议常量（与 qq-music-api 一致）
const PTLOGIN_HOST = 'https://xui.ptlogin2.qq.com';
const PTLOGIN_APP_ID = '716027609';
const CONNECT_CLIENT_ID = '100497308';
const LOGIN_JUMP = 'https://graph.qq.com/oauth2.0/login_jump';
const AUTHORIZE_URL = 'https://graph.qq.com/oauth2.0/authorize';
const QQ_REDIRECT_URI = 'https://y.qq.com/portal/wx_redirect.html';
const QQ_SCOPE = 'get_user_info,get_app_friends';
const WECHAT_APP_ID = 'wx48db31d50e334801';
const WECHAT_CONNECT_URL = 'https://open.weixin.qq.com/connect/qrconnect';
const WECHAT_IMG_PREFIX = 'https://open.weixin.qq.com/connect/qrcode/';
const WECHAT_POLL_URL = 'https://lp.open.weixin.qq.com/connect/l/qrconnect';
const WECHAT_REDIRECT_URI = 'https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=https://y.qq.com/';
const WECHAT_STYLE_HREF = 'https://y.qq.com/mediastyle/music_v17/src/css/popup_wechat.css#wechat_redirect';
const CRED_REJECT_CODES = new Set([1000, 104400, 104401]);

interface MobileHttpResp {
    ok: boolean;
    status: number;
    headers: Record<string, string>;
    setCookies?: string[];
    body: string;
    isBase64: boolean;
    error?: string;
}

interface MobileBridge {
    httpFetch?: (req: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        responseType?: string;
        timeoutMs?: number;
        followRedirects?: boolean;
    }) => Promise<MobileHttpResp>;
    vaultGet?: (key: string) => Promise<string | null>;
    vaultSet?: (key: string, value: string) => Promise<boolean>;
}

interface QqMobileCredential {
    musicid: string;
    str_musicid: string;
    musickey: string;
    loginType: number; // 1 = WeChat, 2 = QQ Connect, 6 = QQ Music App
    encryptUin?: string;
    openid?: string;
    unionid?: string;
    refresh_key?: string;
    refresh_token?: string;
    nick?: string;
    logo?: string;
    expired_at?: number;
    sessionToken: string;
    savedAt: number;
}

interface QrSession {
    channel: 'qq' | 'wechat';
    qrsig?: string;
    uuid?: string;
    imageUrl?: string;
    createdAt: number;
}

const getBridge = (): MobileBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileBridge }).foliaMobile
        : undefined
);

let credCache: QqMobileCredential | null = null;
let credLoaded = false;
let credHydratePromise: Promise<void> | null = null;
const qrSessions = new Map<string, QrSession>();

function randomHex(bytesLen: number): string {
    const arr = new Uint8Array(bytesLen);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        crypto.getRandomValues(arr);
    } else {
        for (let i = 0; i < bytesLen; i += 1) arr[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

function makeUuid(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    const h = randomHex(16);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function hash33(str: string, initial = 0): number {
    let result = initial;
    for (let i = 0; i < str.length; i += 1) {
        result += (result << 5) + str.charCodeAt(i);
    }
    return result & 0x7fffffff;
}

function credMusicId(cred: QqMobileCredential | null): string {
    if (!cred) return '';
    const s = String(cred.str_musicid ?? '').trim();
    const n = String(cred.musicid ?? '').trim();
    return (s && s !== '0' ? s : '') || (n && n !== '0' ? n : '') || s || n;
}

function syncCredToCookieJar(cred: QqMobileCredential | null): void {
    if (!cred || !cred.musickey) return;
    const id = credMusicId(cred);
    const lines = [
        `uin=${id}`,
        `qqmusic_uin=${id}`,
        `qm_keyst=${cred.musickey}`,
        `qqmusic_key=${cred.musickey}`,
    ];
    if (cred.encryptUin) lines.push(`euin=${cred.encryptUin}`);
    ingestSetCookies(QQ_COOKIE_DOMAIN, lines);
}

function readCredFromLocalStorage(): QqMobileCredential | null {
    if (typeof window === 'undefined') return null;
    try {
        const raw = localStorage.getItem(CRED_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<QqMobileCredential>;
        if (parsed && typeof parsed.musickey === 'string' && parsed.musickey.trim()) {
            return {
                musicid: String(parsed.musicid ?? '0'),
                str_musicid: String(parsed.str_musicid ?? parsed.musicid ?? '0'),
                musickey: parsed.musickey.trim(),
                loginType: Number(parsed.loginType) || 2,
                encryptUin: parsed.encryptUin ? String(parsed.encryptUin) : undefined,
                openid: parsed.openid ? String(parsed.openid) : undefined,
                unionid: parsed.unionid ? String(parsed.unionid) : undefined,
                refresh_key: parsed.refresh_key ? String(parsed.refresh_key) : undefined,
                refresh_token: parsed.refresh_token ? String(parsed.refresh_token) : undefined,
                nick: parsed.nick ? String(parsed.nick) : undefined,
                logo: parsed.logo ? String(parsed.logo) : undefined,
                expired_at: typeof parsed.expired_at === 'number' ? parsed.expired_at : undefined,
                sessionToken: parsed.sessionToken ? String(parsed.sessionToken) : `qqmob_${randomHex(16)}`,
                savedAt: Number(parsed.savedAt) || Date.now(),
            };
        }
    } catch {
        // ignore
    }
    return null;
}

function saveCredential(cred: QqMobileCredential | null): void {
    credCache = cred;
    credLoaded = true;
    if (typeof window === 'undefined') return;
    if (!cred) {
        try { localStorage.removeItem(CRED_STORAGE_KEY); } catch { /* ignore */ }
        void getBridge()?.vaultSet?.(CRED_STORAGE_KEY, '')?.catch(() => undefined);
        return;
    }
    const raw = JSON.stringify(cred);
    try { localStorage.setItem(CRED_STORAGE_KEY, raw); } catch { /* ignore */ }
    void getBridge()?.vaultSet?.(CRED_STORAGE_KEY, raw)?.catch(() => undefined);
    syncCredToCookieJar(cred);
}

function ensureQqCredHydrated(): Promise<void> {
    if (credHydratePromise) return credHydratePromise;
    credHydratePromise = (async () => {
        if (!credLoaded) {
            credCache = readCredFromLocalStorage();
            credLoaded = true;
        }
        if (!credCache) {
            try {
                const raw = await getBridge()?.vaultGet?.(CRED_STORAGE_KEY);
                if (raw) {
                    const parsed = JSON.parse(raw) as Partial<QqMobileCredential>;
                    if (parsed && typeof parsed.musickey === 'string' && parsed.musickey.trim()) {
                        credCache = {
                            musicid: String(parsed.musicid ?? '0'),
                            str_musicid: String(parsed.str_musicid ?? parsed.musicid ?? '0'),
                            musickey: parsed.musickey.trim(),
                            loginType: Number(parsed.loginType) || 2,
                            encryptUin: parsed.encryptUin ? String(parsed.encryptUin) : undefined,
                            openid: parsed.openid ? String(parsed.openid) : undefined,
                            unionid: parsed.unionid ? String(parsed.unionid) : undefined,
                            refresh_key: parsed.refresh_key ? String(parsed.refresh_key) : undefined,
                            refresh_token: parsed.refresh_token ? String(parsed.refresh_token) : undefined,
                            nick: parsed.nick ? String(parsed.nick) : undefined,
                            logo: parsed.logo ? String(parsed.logo) : undefined,
                            expired_at: typeof parsed.expired_at === 'number' ? parsed.expired_at : undefined,
                            sessionToken: parsed.sessionToken ? String(parsed.sessionToken) : `qqmob_${randomHex(16)}`,
                            savedAt: Number(parsed.savedAt) || Date.now(),
                        };
                        try { localStorage.setItem(CRED_STORAGE_KEY, JSON.stringify(credCache)); } catch { /* ignore */ }
                    }
                }
            } catch {
                // ignore
            }
        }
        if (credCache) syncCredToCookieJar(credCache);
    })();
    return credHydratePromise;
}

function buildCredentialFromExchange(data: Record<string, unknown>, fallbackLoginType: number): QqMobileCredential {
    const musickey = String(data.musickey || '').trim();
    const rawMusicId = data.musicid !== undefined ? String(data.musicid).trim() : '';
    const strMusicId = data.str_musicid !== undefined ? String(data.str_musicid).trim() : '';
    const realId = (strMusicId && strMusicId !== '0' ? strMusicId : '') || (rawMusicId && rawMusicId !== '0' ? rawMusicId : '') || '0';
    if (!musickey || realId === '0') {
        throw new Error('QQ 登录换取凭据失败：缺少 musickey 或账号 ID');
    }
    const expSec = Number(data.expired_at ?? data.musickeyCreateTime ?? 0);
    return {
        musicid: rawMusicId || realId,
        str_musicid: strMusicId || realId,
        musickey,
        loginType: Number(data.loginType) || fallbackLoginType,
        encryptUin: data.encryptUin ? String(data.encryptUin) : undefined,
        openid: data.openid ? String(data.openid) : undefined,
        unionid: data.unionid ? String(data.unionid) : undefined,
        refresh_key: data.refresh_key ? String(data.refresh_key) : undefined,
        refresh_token: data.refresh_token ? String(data.refresh_token) : undefined,
        nick: data.nick ? String(data.nick) : (data.nickname ? String(data.nickname) : undefined),
        logo: data.logo ? String(data.logo) : (data.avatarUrl ? String(data.avatarUrl) : undefined),
        expired_at: Number.isFinite(expSec) && expSec > 0 ? expSec : undefined,
        sessionToken: `qqmob_${randomHex(16)}`,
        savedAt: Date.now(),
    };
}

// 从 CookieJar（含手动导入 Cookie）尝试构造只读凭证，兼容旧版手动粘贴 Cookie 登录
function getEffectiveCredential(): QqMobileCredential | null {
    if (credCache && credCache.musickey) return credCache;
    const key = getCookieValue(QQ_COOKIE_DOMAIN, 'qqmusic_key') || getCookieValue(QQ_COOKIE_DOMAIN, 'qm_keyst');
    const rawUin = getCookieValue(QQ_COOKIE_DOMAIN, 'uin')
        || getCookieValue(QQ_COOKIE_DOMAIN, 'qqmusic_uin')
        || getCookieValue(QQ_COOKIE_DOMAIN, 'p_uin')
        || getCookieValue(QQ_COOKIE_DOMAIN, 'wxuin')
        || '';
    const uin = rawUin.replace(/^[oO]+/, '').replace(/\D+/g, '');
    if (key && uin && uin !== '0') {
        return {
            musicid: uin,
            str_musicid: uin,
            musickey: key,
            loginType: getCookieValue(QQ_COOKIE_DOMAIN, 'wxuin') ? 1 : 2,
            encryptUin: getCookieValue(QQ_COOKIE_DOMAIN, 'euin') || undefined,
            sessionToken: `qqmob_cookie_${uin}`,
            savedAt: Date.now(),
        };
    }
    return null;
}

function credentialCookieHeader(cred: QqMobileCredential | null): string {
    if (cred && cred.musickey) {
        const id = credMusicId(cred);
        return [
            `uin=${id}`,
            `qqmusic_uin=${id}`,
            `qm_keyst=${cred.musickey}`,
            `qqmusic_key=${cred.musickey}`,
        ].join('; ');
    }
    return getCookieHeader(QQ_COOKIE_DOMAIN);
}

function headerValue(headers: Record<string, string> | undefined, name: string): string {
    if (!headers) return '';
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === lower) return String(v ?? '');
    }
    return '';
}

function extractSetCookiesForDomain(setCookies: readonly string[] | undefined, expectedDomain?: string): Record<string, string> {
    const out: Record<string, string> = {};
    if (!setCookies) return out;
    for (const line of setCookies) {
        const parts = String(line || '').split(';').map(p => p.trim());
        const eq = parts[0]?.indexOf('=') ?? -1;
        if (eq <= 0) continue;
        const name = parts[0].slice(0, eq).trim();
        const val = parts[0].slice(eq + 1).trim();
        if (expectedDomain) {
            const domAttr = parts.slice(1).find(p => /^domain=/i.test(p));
            if (domAttr) {
                const dom = domAttr.slice(7).toLowerCase().replace(/^\./, '');
                if (dom !== expectedDomain && !dom.endsWith(`.${expectedDomain}`)) continue;
            }
        }
        const expired = parts.slice(1).some(p => /^max-age=0$/i.test(p));
        if (expired || !val) delete out[name];
        else out[name] = val;
    }
    return out;
}

async function nativeFetch(
    url: string,
    opts?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        responseType?: string;
        followRedirects?: boolean;
        timeoutMs?: number;
        cookieDomain?: string;
    },
): Promise<MobileHttpResp> {
    const bridge = getBridge();
    if (!bridge?.httpFetch) {
        throw new Error('foliaMobile.httpFetch unavailable');
    }
    const headers: Record<string, string> = {
        'User-Agent': DESKTOP_UA,
        ...(opts?.headers ?? {}),
    };
    const resp = await bridge.httpFetch({
        url,
        method: opts?.method ?? 'GET',
        headers,
        body: opts?.body,
        responseType: opts?.responseType ?? 'text',
        followRedirects: opts?.followRedirects,
        timeoutMs: opts?.timeoutMs ?? 20000,
    });
    if (opts?.cookieDomain && resp.setCookies?.length) {
        ingestSetCookies(opts.cookieDomain, resp.setCookies);
    }
    return resp;
}

class QqUpstreamError extends Error {
    globalCode?: number;
    upstreamCode?: number;
    httpStatus: number;
    constructor(message: string, httpStatus: number, globalCode?: number, upstreamCode?: number) {
        super(message);
        this.httpStatus = httpStatus;
        this.globalCode = globalCode;
        this.upstreamCode = upstreamCode;
    }
}

function isCredentialRejected(err: unknown): boolean {
    if (!(err instanceof QqUpstreamError)) return false;
    return err.upstreamCode !== undefined && CRED_REJECT_CODES.has(err.upstreamCode);
}

function buildAndroidComm(cred: QqMobileCredential | null, loginTypeOverride?: number): Record<string, unknown> {
    const base: Record<string, unknown> = {
        ct: 11,
        cv: '13000508',
        v: '13000508',
        chid: '2005000982',
        tmeAppID: 'qqmusic',
        os_ver: '10',
        phonetype: 'MI 6',
        devicelevel: '29',
        newdevicelevel: '29',
        format: 'json',
        inCharset: 'utf-8',
        outCharset: 'utf-8',
    };
    if (cred) {
        base.qq = credMusicId(cred);
        base.authst = cred.musickey;
        base.tmeLoginType = loginTypeOverride ?? cred.loginType;
    } else if (loginTypeOverride !== undefined) {
        base.tmeLoginType = loginTypeOverride;
    }
    return base;
}

async function callMusicuRaw(
    payload: Record<string, unknown>,
    opts?: { cred?: QqMobileCredential | null; android?: boolean; loginTypeOverride?: number; timeoutMs?: number },
): Promise<{ status: number; body: Record<string, unknown> }> {
    const cred = opts?.cred !== undefined ? opts.cred : getEffectiveCredential();
    const useAndroid = opts?.android ?? Boolean(cred);
    const skey = cred?.musickey || getCookieValue(QQ_COOKIE_DOMAIN, 'qqmusic_key') || '';
    const gTk = hash33(skey, 5381);
    const cookie = credentialCookieHeader(cred);
    const comm = useAndroid
        ? buildAndroidComm(cred, opts?.loginTypeOverride)
        : {
            ct: 24,
            cv: 0,
            uin: Number(credMusicId(cred)) || 0,
            format: 'json',
            inCharset: 'utf-8',
            outCharset: 'utf-8',
            g_tk: gTk,
            platform: 'yqq.json',
        };
    const resp = await nativeFetch(`${MUSICU_URL}?g_tk=${gTk}&format=json`, {
        method: 'POST',
        headers: {
            'User-Agent': useAndroid ? ANDROID_UA : DESKTOP_UA,
            'Content-Type': 'application/json;charset=UTF-8',
            Referer: 'https://y.qq.com/',
            Origin: 'https://y.qq.com',
            ...(cookie ? { Cookie: cookie } : {}),
        },
        body: JSON.stringify({ comm, ...payload }),
        timeoutMs: opts?.timeoutMs ?? 20000,
    });
    let parsed: Record<string, unknown> = {};
    try {
        parsed = JSON.parse(resp.body || '{}') as Record<string, unknown>;
    } catch {
        throw new QqUpstreamError('QQ 上游返回非 JSON', resp.status || 502);
    }
    return { status: resp.status || 200, body: parsed };
}

async function callMusicuRpc(
    module: string,
    method: string,
    param: Record<string, unknown>,
    opts?: { cred?: QqMobileCredential | null; android?: boolean; loginTypeOverride?: number },
): Promise<Record<string, unknown>> {
    const { status, body } = await callMusicuRaw({ req_0: { module, method, param } }, opts);
    const req0 = (body.req_0 as Record<string, unknown> | undefined) ?? {};
    const globalCode = typeof body.code === 'number' ? body.code : 0;
    const upstreamCode = typeof req0.code === 'number' ? req0.code : undefined;
    if (!Object.keys(req0).length || globalCode !== 0 || (upstreamCode ?? 0) !== 0) {
        throw new QqUpstreamError(
            `${module}.${method} failed (HTTP ${status}, global=${globalCode}, code=${upstreamCode ?? 'unknown'})`,
            status,
            globalCode,
            upstreamCode,
        );
    }
    return (req0.data as Record<string, unknown> | undefined) ?? {};
}

async function callMusicuRpcWithAutoRefresh(
    module: string,
    method: string,
    param: Record<string, unknown>,
    opts: { cred: QqMobileCredential; android?: boolean; loginTypeOverride?: number },
): Promise<Record<string, unknown>> {
    try {
        return await callMusicuRpc(module, method, param, opts);
    } catch (err) {
        if (isCredentialRejected(err)) {
            const refreshed = await refreshStoredCredential(opts.cred);
            if (refreshed) {
                try {
                    return await callMusicuRpc(module, method, param, { ...opts, cred: refreshed });
                } catch (err2) {
                    if (isCredentialRejected(err2)) saveCredential(null);
                    throw err2;
                }
            }
            saveCredential(null);
        }
        throw err;
    }
}

function safeDecode(raw: string): string {
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

async function refreshStoredCredential(cred: QqMobileCredential): Promise<QqMobileCredential | null> {
    if (!cred.refresh_token && !cred.refresh_key) return null;
    try {
        const data = await callMusicuRpc(
            'music.login.LoginServer',
            'Login',
            {
                openid: cred.openid || '',
                refresh_token: cred.refresh_token || '',
                str_musicid: cred.str_musicid || cred.musicid,
                musickey: cred.musickey,
                unionid: cred.unionid || '',
                refresh_key: cred.refresh_key || '',
                loginMode: 2,
            },
            { cred, android: true, loginTypeOverride: cred.loginType },
        );
        const next = buildCredentialFromExchange(data, cred.loginType);
        saveCredential({
            ...cred,
            ...next,
            nick: next.nick || cred.nick,
            logo: next.logo || cred.logo,
            sessionToken: cred.sessionToken || next.sessionToken,
        });
        return credCache;
    } catch {
        return null;
    }
}

function publicProfileFromCred(cred: QqMobileCredential): Record<string, unknown> {
    const id = credMusicId(cred);
    return {
        userId: id,
        uin: id,
        musicid: id,
        str_musicid: id,
        ...(cred.nick ? { nickname: cred.nick, nick: cred.nick } : {}),
        ...(cred.logo ? { avatarUrl: cred.logo } : {}),
    };
}

function parsePtuiArgs(body: string): string[] | null {
    const outer = /^\s*ptuiCB\((.*)\);?\s*$/s.exec(body);
    if (!outer) return null;
    const out: string[] = [];
    const re = /'((?:[^'\\\r\n]|\\.)*)'/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(outer[1])) !== null) {
        out.push(m[1].replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|['\\nrt])/g, (_, esc: string) => {
            if (esc.startsWith('x') || esc.startsWith('u')) {
                return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
            }
            return ({ n: '\n', r: '\r', t: '\t' } as Record<string, string>)[esc] ?? esc;
        }));
    }
    return out.length >= 3 ? out : null;
}

// ---- QQ 扫码 4 步 OAuth 换取真实 QQ 音乐凭证 ----
async function exchangePtloginCredential(checkSigUrl: string): Promise<QqMobileCredential> {
    const checked = await nativeFetch(checkSigUrl, {
        method: 'GET',
        followRedirects: false,
        headers: { Referer: 'https://xui.ptlogin2.qq.com/' },
    });
    const jumpUrl = headerValue(checked.headers, 'location');
    if (checked.status !== 302 || !jumpUrl) {
        throw new Error(`check_sig 未返回 302 跳转 (status=${checked.status})`);
    }
    const graphCookies = extractSetCookiesForDomain(checked.setCookies, 'graph.qq.com');
    const pUin = graphCookies.p_uin || '';
    const pSkey = graphCookies.p_skey || '';
    const ptOauth = graphCookies.pt_oauth_token || '';
    if (!pUin || !pSkey || !ptOauth) {
        throw new Error(`check_sig 缺少 graph.qq.com 凭据 (${Object.keys(graphCookies).join(',')})`);
    }
    const cookieStr = `p_uin=${pUin}; p_skey=${pSkey}; pt_oauth_token=${ptOauth}`;

    await nativeFetch(jumpUrl, {
        method: 'GET',
        headers: { Cookie: cookieStr, Referer: 'https://xui.ptlogin2.qq.com/' },
    });

    const state = randomHex(16);
    const redirectUri = `${QQ_REDIRECT_URI}?login_type=1&surl=${encodeURIComponent('https://y.qq.com/')}`;
    const form = new URLSearchParams({
        response_type: 'code',
        client_id: CONNECT_CLIENT_ID,
        redirect_uri: redirectUri,
        scope: QQ_SCOPE,
        state,
        switch: '',
        from_ptlogin: '1',
        src: '1',
        update_auth: '1',
        openapi: '1010_1030',
        g_tk: String(hash33(pSkey, 5381)),
        auth_time: String(Date.now()),
        ui: makeUuid(),
    });
    const authorized = await nativeFetch(AUTHORIZE_URL, {
        method: 'POST',
        followRedirects: false,
        headers: {
            Cookie: cookieStr,
            'Content-Type': 'application/x-www-form-urlencoded',
            Referer: LOGIN_JUMP,
            Origin: 'https://graph.qq.com',
        },
        body: form.toString(),
    });
    const backLoc = headerValue(authorized.headers, 'location');
    if (authorized.status !== 302 || !backLoc) {
        throw new Error(`OAuth authorize 未返回 302 (status=${authorized.status})`);
    }
    const backUrl = new URL(backLoc, AUTHORIZE_URL);
    const code = backUrl.searchParams.get('code') || '';
    const backState = backUrl.searchParams.get('state') || '';
    if (!code || backState !== state) {
        throw new Error('OAuth authorize 返回的 code 或 state 无效');
    }

    const exchanged = await nativeFetch(MUSICU_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json;charset=UTF-8',
            Referer: 'https://y.qq.com/',
            Origin: 'https://y.qq.com',
        },
        body: JSON.stringify({
            comm: { g_tk: 5381, platform: 'yqq', ct: 24, cv: 0 },
            req: { module: 'QQConnectLogin.LoginServer', method: 'QQLogin', param: { code } },
        }),
    });
    const parsed = safeParseQqJson(exchanged.body || '{}') as {
        code?: number;
        req?: { code?: number; data?: Record<string, unknown> };
    };
    if (parsed.code !== 0 || parsed.req?.code !== 0 || !parsed.req.data) {
        throw new Error(`QQLogin 换票被拒 (global=${parsed.code}, code=${parsed.req?.code})`);
    }
    const cred = buildCredentialFromExchange(parsed.req.data, 2);
    saveCredential(cred);
    return cred;
}

// ---- 微信扫码 OAuth 换取真实 QQ 音乐凭证 ----
async function exchangeWechatCredential(wxCode: string): Promise<QqMobileCredential> {
    const data = await callMusicuRpc(
        'music.login.LoginServer',
        'Login',
        { code: wxCode, strAppid: WECHAT_APP_ID },
        { cred: null, android: true, loginTypeOverride: 1 },
    );
    let cred = buildCredentialFromExchange(data, 1);
    try {
        await callMusicuRpc('music.UserInfo.userInfoServer', 'GetLoginUserInfo', {}, { cred, android: true });
    } catch (err) {
        if (isCredentialRejected(err)) {
            const refreshed = await refreshStoredCredential(cred);
            if (refreshed) cred = refreshed;
        }
    }
    saveCredential(cred);
    return cred;
}

function safeParseQqJson(raw: string): Record<string, unknown> {
    const text = String(raw || '').trim();
    if (!text) return {};
    try {
        const direct = JSON.parse(text);
        return direct && typeof direct === 'object' ? direct as Record<string, unknown> : {};
    } catch {
        const m = /^[a-zA-Z0-9_$.]+\s*\(([\s\S]*)\)\s*;?$/.exec(text);
        if (m) {
            try {
                const unwrapped = JSON.parse(m[1]);
                return unwrapped && typeof unwrapped === 'object' ? unwrapped as Record<string, unknown> : {};
            } catch {
                return {};
            }
        }
        return {};
    }
}

async function handleQrCreate(key: string): Promise<Record<string, unknown>> {
    const now = Date.now();
    for (const [k, s] of qrSessions.entries()) {
        if (now - s.createdAt > 10 * 60 * 1000) qrSessions.delete(k);
    }
    const existing = qrSessions.get(key);
    const channel: 'qq' | 'wechat' = existing?.channel === 'wechat' ? 'wechat' : 'qq';
    if (channel === 'wechat') {
        const pageUrl = `${WECHAT_CONNECT_URL}?appid=${WECHAT_APP_ID}&redirect_uri=${encodeURIComponent(WECHAT_REDIRECT_URI)}&response_type=code&scope=snsapi_login&state=STATE&href=${encodeURIComponent(WECHAT_STYLE_HREF)}`;
        const page = await nativeFetch(pageUrl, { headers: { Referer: 'https://y.qq.com/' } });
        const uuidMatch = /uuid=(.+?)"/.exec(page.body || '');
        const uuid = uuidMatch?.[1] || '';
        if (!uuid) {
            return { code: 502, message: '微信二维码获取失败（缺少 uuid）' };
        }
        const imgResp = await nativeFetch(`${WECHAT_IMG_PREFIX}${uuid}`, {
            responseType: 'base64',
            headers: { Referer: WECHAT_CONNECT_URL },
        });
        const qrimg = imgResp.body ? `data:image/jpeg;base64,${imgResp.body}` : '';
        qrSessions.set(key, { channel: 'wechat', uuid, imageUrl: qrimg, createdAt: Date.now() });
        return { code: 200, data: { qrurl: `${WECHAT_IMG_PREFIX}${uuid}`, qrimg } };
    }

    const url = `${PTLOGIN_HOST}/ssl/ptqrshow?appid=${PTLOGIN_APP_ID}&e=2&l=M&s=3&d=72&v=4&t=${Math.random()}&daid=383&pt_3rd_aid=${CONNECT_CLIENT_ID}&u1=${encodeURIComponent(LOGIN_JUMP)}`;
    const resp = await nativeFetch(url, {
        responseType: 'base64',
        headers: { Referer: `${PTLOGIN_HOST}/` },
        cookieDomain: QQ_LOGIN_DOMAIN,
    });
    const loginCookies = extractSetCookiesForDomain(resp.setCookies, 'ptlogin2.qq.com');
    const qrsig = loginCookies.qrsig || getCookieValue(QQ_LOGIN_DOMAIN, 'qrsig');
    if (!qrsig) {
        return { code: 502, message: 'QQ 二维码获取失败（未收到 qrsig）' };
    }
    qrSessions.set(key, { channel: 'qq', qrsig, createdAt: Date.now() });
    const qrimg = resp.body ? `data:image/png;base64,${resp.body}` : '';
    return { code: 200, data: { qrurl: url, qrimg, qrsig } };
}

async function handleQrCheck(key: string): Promise<Record<string, unknown>> {
    const sess = qrSessions.get(key);
    if (!sess) return { code: 800, message: '二维码已失效' };

    if (sess.channel === 'wechat') {
        if (!sess.uuid) return { code: 800, message: '二维码已失效' };
        const resp = await nativeFetch(`${WECHAT_POLL_URL}?uuid=${encodeURIComponent(sess.uuid)}&_=${Date.now()}`, {
            headers: { Referer: 'https://open.weixin.qq.com/' },
            timeoutMs: 18000,
        });
        const m = /window\.wx_errcode=(\d+);window\.wx_code='([^']*)'/.exec(resp.body || '');
        if (!m) return { code: 801, message: '等待扫码' };
        const code = Number(m[1]);
        const wxCode = m[2] || '';
        if (code === 408) return { code: 801, message: '等待微信扫码' };
        if (code === 404) return { code: 802, message: '已扫码，请在微信确认登录' };
        if (code === 402 || code === 403) {
            qrSessions.delete(key);
            return { code: 800, message: code === 403 ? '已取消授权' : '二维码已失效' };
        }
        if (code === 405 && wxCode) {
            const cred = await exchangeWechatCredential(wxCode);
            qrSessions.delete(key);
            return {
                code: 803,
                message: '微信授权登录成功',
                cookie: `qqmusic_session=${cred.sessionToken}`,
                uin: credMusicId(cred),
            };
        }
        return { code: 801, message: '等待确认' };
    }

    const qrsig = sess.qrsig || getCookieValue(QQ_LOGIN_DOMAIN, 'qrsig');
    if (!qrsig) return { code: 800, message: '二维码已失效' };
    const token = hash33(qrsig, 0);
    const checkUrl = `${PTLOGIN_HOST}/ssl/ptqrlogin?u1=${encodeURIComponent(LOGIN_JUMP)}&from_ui=1&aid=${PTLOGIN_APP_ID}&daid=383&pt_3rd_aid=${CONNECT_CLIENT_ID}&ptqrtoken=${token}`;
    const resp = await nativeFetch(checkUrl, {
        headers: { Referer: `${PTLOGIN_HOST}/`, Cookie: `qrsig=${qrsig}` },
        cookieDomain: QQ_LOGIN_DOMAIN,
    });
    const args = parsePtuiArgs(resp.body || '');
    if (!args) return { code: 801, message: '等待扫码' };
    const statusCode = args[0];
    const checkSigUrl = args[2] || '';
    const statusMsg = args[4] || '';
    if (statusCode === '66') return { code: 801, message: statusMsg || '二维码未失效，请扫码' };
    if (statusCode === '67') return { code: 802, message: statusMsg || '已扫码，请在手机 QQ 确认' };
    if (statusCode === '65') {
        qrSessions.delete(key);
        return { code: 800, message: statusMsg || '二维码已失效' };
    }
    if (statusCode === '0') {
        if (!checkSigUrl) {
            qrSessions.delete(key);
            return { code: 800, message: '未收到 QQ 授权跳转链接', failureStage: 'qr-poll' };
        }
        const cred = await exchangePtloginCredential(checkSigUrl);
        qrSessions.delete(key);
        return {
            code: 803,
            message: '授权登录成功',
            cookie: `qqmusic_session=${cred.sessionToken}`,
            uin: credMusicId(cred),
        };
    }
    return { code: 801, message: statusMsg || '等待确认' };
}

function formatSongItem(s: Record<string, unknown>): Record<string, unknown> {
    const album = (s.album as Record<string, unknown> | undefined) ?? {};
    const singers = Array.isArray(s.singer) ? s.singer as Array<Record<string, unknown>> : [];
    const file = (s.file as Record<string, unknown> | undefined) ?? {};
    const albumMid = String(album.mid || s.albummid || '');
    return {
        id: s.id ?? s.songid ?? 0,
        mid: String(s.mid || s.songmid || ''),
        songid: s.id ?? s.songid ?? 0,
        songmid: String(s.mid || s.songmid || ''),
        name: String(s.name || s.songname || ''),
        songname: String(s.name || s.songname || ''),
        title: String(s.title || s.name || s.songname || ''),
        subtitle: String(s.subtitle || ''),
        interval: Number(s.interval ?? 0),
        singer: singers.map(a => ({ id: a.id ?? 0, mid: String(a.mid || ''), name: String(a.name || '') })),
        album: {
            id: album.id ?? s.albumid ?? 0,
            mid: albumMid,
            name: String(album.name || s.albumname || ''),
        },
        albummid: albumMid,
        albumname: String(album.name || s.albumname || ''),
        file: {
            media_mid: String(file.media_mid || s.strMediaMid || s.mid || ''),
            size_128mp3: Number(file.size_128mp3 ?? s.size128 ?? 0),
            size_320mp3: Number(file.size_320mp3 ?? s.size320 ?? 0),
            size_flac: Number(file.size_flac ?? s.sizeflac ?? 0),
        },
        pay: s.pay ?? { pay_play: 0 },
        vip: s.pay ? Number((s.pay as Record<string, unknown>).pay_play ?? 0) : 0,
    };
}

function withPlaylistCover(item: Record<string, unknown>): Record<string, unknown> {
    const cover = String(item.bigpicUrl || item.picUrl || item.picurl || item.coverUrl || item.logo || item.albumPicUrl || '').trim();
    return cover ? { ...item, bigpicUrl: cover, picUrl: cover } : item;
}

function hydrateCredIdentityFromProfile(cred: QqMobileCredential, info: Record<string, unknown>): QqMobileCredential {
    const nextEncryptUin = String(info.encryptUin || info.euin || '').trim();
    const nextNick = String(info.nick || info.nickname || '').trim();
    const nextLogo = String(info.logo || info.avatarUrl || info.headurl || '').trim();
    let changed = false;
    const updated: QqMobileCredential = { ...cred };
    if (nextEncryptUin && nextEncryptUin !== cred.encryptUin) {
        updated.encryptUin = nextEncryptUin;
        changed = true;
    }
    if (nextNick && nextNick !== cred.nick) {
        updated.nick = nextNick;
        changed = true;
    }
    if (nextLogo && nextLogo !== cred.logo) {
        updated.logo = nextLogo;
        changed = true;
    }
    if (changed) {
        saveCredential(updated);
    }
    return updated;
}

async function resolveProfileWithRefresh(cred: QqMobileCredential): Promise<{ profile: Record<string, unknown> | null; rejected: boolean }> {
    try {
        const info = await callMusicuRpc('music.UserInfo.userInfoServer', 'GetLoginUserInfo', {}, { cred, android: true });
        const updated = hydrateCredIdentityFromProfile(cred, info);
        return { profile: { ...publicProfileFromCred(updated), ...info }, rejected: false };
    } catch (err) {
        if (isCredentialRejected(err)) {
            const refreshed = await refreshStoredCredential(cred);
            if (refreshed) {
                try {
                    const info = await callMusicuRpc('music.UserInfo.userInfoServer', 'GetLoginUserInfo', {}, { cred: refreshed, android: true });
                    const updated = hydrateCredIdentityFromProfile(refreshed, info);
                    return { profile: { ...publicProfileFromCred(updated), ...info }, rejected: false };
                } catch (err2) {
                    if (isCredentialRejected(err2)) return { profile: null, rejected: true };
                }
            }
            return { profile: null, rejected: true };
        }
        // 临时网络抖动但本地凭证字段齐全：退回凭证内的公开身份字段，不报错打断用户
        if (credMusicId(cred) && credMusicId(cred) !== '0') {
            return { profile: publicProfileFromCred(cred), rejected: false };
        }
        throw err;
    }
}

async function handleMusicPlay(songmid: string, quality: string, mediaMidHint = ''): Promise<Record<string, unknown>> {
    let cred = getEffectiveCredential();
    let uin = cred ? credMusicId(cred) : '0';
    let mediaMid = mediaMidHint.trim();
    let sizeTry = 0;

    if (!mediaMid) {
        try {
            const detail = await callMusicuRpc(
                'music.pf_song_detail_svr',
                'get_song_detail_yqq',
                { song_type: 0, song_mid: songmid },
                { cred, android: false },
            );
            const trackInfo = (detail.track_info as Record<string, unknown> | undefined) ?? {};
            const fileInfo = (trackInfo.file as Record<string, unknown> | undefined) ?? {};
            const fetchedMid = String(fileInfo.media_mid || '').trim();
            if (fetchedMid) mediaMid = fetchedMid;
            sizeTry = Number(fileInfo.size_try ?? 0) || 0;
        } catch {
            // 详情查询失败时回退使用 songmid，不阻断播放链路
        }
    }

    const candidates: Array<{ prefix: string; ext: string; key: string }> = quality === 'flac' || quality === 'lossless'
        ? [
            { prefix: 'F000', ext: 'flac', key: 'flac' },
            { prefix: 'M800', ext: 'mp3', key: '320' },
            { prefix: 'M500', ext: 'mp3', key: '128' },
            { prefix: 'C400', ext: 'm4a', key: 'm4a' },
        ]
        : quality === '320' || quality === 'exhigh'
            ? [
                { prefix: 'M800', ext: 'mp3', key: '320' },
                { prefix: 'M500', ext: 'mp3', key: '128' },
                { prefix: 'C400', ext: 'm4a', key: 'm4a' },
            ]
            : [
                { prefix: 'M500', ext: 'mp3', key: '128' },
                { prefix: 'C400', ext: 'm4a', key: 'm4a' },
            ];
    const guid = '7391482650';
    // 与 qq-music-api playbackFiles.js 严格一致：完整音质为 prefix + songmid + (media_mid || songmid) + ext
    const fullSecondId = mediaMid || songmid;
    const requestVkey = async (filename: string, activeCred: QqMobileCredential | null, activeUin: string): Promise<string> => {
        const { body: raw } = await callMusicuRaw({
            req_0: {
                module: 'music.vkey.GetVkeyServer',
                method: 'CgiGetVkey',
                param: {
                    guid,
                    songmid: [songmid],
                    songtype: [0],
                    uin: activeUin,
                    loginflag: activeUin !== '0' ? 1 : 0,
                    platform: '20',
                    filename: [filename],
                },
            },
        }, { cred: activeCred, android: false });
        const data = (raw.req_0 as Record<string, unknown> | undefined)?.data as Record<string, unknown> | undefined;
        const list = Array.isArray(data?.midurlinfo) ? data.midurlinfo as Array<Record<string, unknown>> : [];
        const purl = String(list[0]?.purl || '');
        if (!purl) return '';
        const sips = Array.isArray(data?.sip) ? data.sip as string[] : ['https://ws.stream.qqmusic.qq.com/'];
        const domain = sips[0] || 'https://ws.stream.qqmusic.qq.com/';
        return `${domain.replace(/\/+$/, '')}/${purl.replace(/^\/+/, '')}`;
    };

    const tryCandidates = async (activeCred: QqMobileCredential | null, activeUin: string): Promise<Record<string, unknown> | null> => {
        for (const c of candidates) {
            const playUrl = await requestVkey(`${c.prefix}${songmid}${fullSecondId}.${c.ext}`, activeCred, activeUin);
            if (playUrl) {
                return { data: { playUrl: { [songmid]: { url: playUrl, quality: c.key, mediaMid: fullSecondId } } } };
            }
        }
        return null;
    };

    const firstHit = await tryCandidates(cred, uin);
    if (firstHit) return firstHit;

    // 若主音质均未拿到 purl 且存在可续签凭据，刷新凭据后重查一次 Vkey
    if (cred && (cred.refresh_token || cred.refresh_key)) {
        const refreshed = await refreshStoredCredential(cred);
        if (refreshed) {
            cred = refreshed;
            uin = credMusicId(refreshed);
            const retryHit = await tryCandidates(cred, uin);
            if (retryHit) return retryHit;
        }
    }

    // 完整音质均不可用且存在试听文件时，使用 RS02 + 真实 media_mid 试听兜底（不能用 songmid 替代）
    if (sizeTry > 0 && mediaMid && mediaMid !== songmid) {
        const previewUrl = await requestVkey(`RS02${mediaMid}.mp3`, cred, uin);
        if (previewUrl) {
            return { data: { playUrl: { [songmid]: { url: previewUrl, quality: 'preview', isPreview: true, mediaMid } } } };
        }
    }
    return { data: { playUrl: {} } };
}

async function handleSearch(query: string, page: number, limit: number): Promise<Record<string, unknown>> {
    const { body: raw } = await callMusicuRaw({
        req_0: {
            module: 'music.search.SearchCgiService',
            method: 'DoSearchForQQMusicDesktop',
            param: {
                search_type: 0,
                query,
                page_num: Math.max(1, page),
                num_per_page: Math.max(1, Math.min(60, limit)),
                remoteplace: 'txt.yqq.song',
            },
        },
    }, { android: true });
    const body = ((raw.req_0 as Record<string, unknown> | undefined)?.data as Record<string, unknown> | undefined)?.body as Record<string, unknown> | undefined;
    const songBlock = (body?.song as Record<string, unknown> | undefined) ?? {};
    const list = Array.isArray(songBlock.list) ? songBlock.list as Array<Record<string, unknown>> : [];
    const total = Number((body?.meta as Record<string, unknown> | undefined)?.sum ?? songBlock.totalnum ?? list.length);
    const mapped = list.map(formatSongItem);
    return {
        items: mapped,
        total,
        more: page * limit < total,
        data: { song: { list: mapped, totalnum: total, curpage: page }, list: mapped, total },
    };
}

function jsonResponse(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
}

function parseRequestBody(init?: RequestInit): Record<string, unknown> {
    if (!init?.body) return {};
    if (typeof init.body === 'string') {
        try {
            const parsed = JSON.parse(init.body) as unknown;
            return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
        } catch {
            return {};
        }
    }
    return {};
}

export function setMobileQqManualCookie(rawCookie: string): void {
    setManualCookie(QQ_COOKIE_DOMAIN, rawCookie);
    if (rawCookie.trim()) {
        try {
            localStorage.setItem('folia_qq_cookie', rawCookie.trim());
        } catch {
            // ignore
        }
    }
    // 尝试提取 key + uin 同步进 QqMobileCredential，保证 /login/status 即刻识别
    const parts = rawCookie.split(';').map(s => s.trim());
    const map: Record<string, string> = {};
    for (const part of parts) {
        const eq = part.indexOf('=');
        if (eq > 0) map[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
    const key = map.qqmusic_key || map.qm_keyst || '';
    const uin = (map.uin || map.qqmusic_uin || map.p_uin || map.wxuin || '').replace(/^[oO]+/, '').replace(/\D+/g, '');
    if (key && uin && uin !== '0') {
        saveCredential({
            musicid: uin,
            str_musicid: uin,
            musickey: key,
            loginType: map.wxuin ? 1 : 2,
            encryptUin: map.euin || undefined,
            sessionToken: `qqmob_cookie_${uin}`,
            savedAt: Date.now(),
        });
    }
}

export function hasMobileQqCookie(): boolean {
    return Boolean(getEffectiveCredential());
}

export async function handleMobileQqInternalRequest(urlStr: string, init?: RequestInit): Promise<Response> {
    await ensureMobileCookieJarHydrated();
    await ensureQqCredHydrated();

    try {
        const u = new URL(urlStr);
        const path = u.pathname;
        const sp = u.searchParams;
        const body = parseRequestBody(init);

        // 若外部显式带 ?cookie= 传来了包含真实 qqmusic_key/qm_keyst 的 cookie 串，先吸收进去
        const qCookie = sp.get('cookie') || '';
        if (qCookie && !qCookie.startsWith('qqmusic_session=') && (qCookie.includes('qqmusic_key=') || qCookie.includes('qm_keyst='))) {
            setMobileQqManualCookie(qCookie);
        }

        if (path === '/login/channels') {
            return jsonResponse({ data: { channels: ['qq', 'wechat'], qr: true, cookie: true, mobileBuiltin: true } });
        }
        if (path === '/login/qr/key') {
            const rawChannel = String(sp.get('channel') || body.channel || 'qq').toLowerCase();
            const channel: 'qq' | 'wechat' = rawChannel === 'wechat' || rawChannel === 'wx' ? 'wechat' : 'qq';
            const unikey = `qq_qr_${channel}_${Date.now()}_${randomHex(4)}`;
            qrSessions.set(unikey, { channel, createdAt: Date.now() });
            return jsonResponse({ data: { unikey } });
        }
        if (path === '/login/qr/create') {
            const key = sp.get('key') || String(body.key || `qq_qr_qq_${Date.now()}`);
            if (!qrSessions.has(key)) {
                qrSessions.set(key, { channel: key.includes('_wechat_') ? 'wechat' : 'qq', createdAt: Date.now() });
            }
            return jsonResponse(await handleQrCreate(key));
        }
        if (path === '/login/qr/check') {
            const key = sp.get('key') || String(body.key || '');
            return jsonResponse(await handleQrCheck(key));
        }
        if (path === '/login/qr/cancel') {
            const key = sp.get('key') || String(body.key || '');
            qrSessions.delete(key);
            return jsonResponse({ code: 200 });
        }
        if (path === '/login/refresh') {
            const cred = getEffectiveCredential();
            if (!cred) return jsonResponse({ message: 'unauthorized' }, 401);
            const refreshed = await refreshStoredCredential(cred);
            if (!refreshed) return jsonResponse({ message: 'refresh failed' }, 401);
            return jsonResponse({ code: 200, data: { profile: publicProfileFromCred(refreshed) } });
        }
        if (path === '/logout') {
            saveCredential(null);
            clearDomainCookies(QQ_COOKIE_DOMAIN);
            clearDomainCookies(QQ_LOGIN_DOMAIN);
            return jsonResponse({ code: 200 });
        }
        if (path === '/login/status' || path === '/user/detail') {
            const cred = getEffectiveCredential();
            // 无有效 musickey（包括旧版残缺的 local_... 假会话）统一回 401，qqProvider 会干净置为未登录，不弹「读取账号失败」
            if (!cred) {
                return jsonResponse({ code: 401, message: 'session missing or invalid' }, 401);
            }
            const { profile, rejected } = await resolveProfileWithRefresh(cred);
            if (rejected || !profile) {
                saveCredential(null);
                return jsonResponse({ code: 401, message: 'credential rejected' }, 401);
            }
            return jsonResponse({ data: { profile } });
        }
        if (path === '/user/vip') {
            const cred = getEffectiveCredential();
            if (!cred) return jsonResponse({ message: 'unauthorized' }, 401);
            const uin = credMusicId(cred);
            const data = await callMusicuRpcWithAutoRefresh(
                'userInfo.VipQueryServer',
                'SRFVipQuery_V2',
                { uin_list: [uin] },
                { cred, android: true },
            );
            const infoMap = (data.infoMap as Record<string, Record<string, unknown>> | undefined) ?? {};
            const info = infoMap[uin] ?? {};
            const huge = Number(info.HugeVip);
            const vip = Number(info.iVipFlag);
            const vipLevel = huge === 1 ? 'super' : (huge === 0 ? (vip === 1 ? 'green' : (vip === 0 ? 'free' : 'unknown')) : 'unknown');
            return jsonResponse({ isVip: vip === 1, vipLevel, upstream: info });
        }
        if (path === '/user/playlist') {
            const cred = getEffectiveCredential();
            if (!cred) return jsonResponse({ message: 'unauthorized' }, 401);
            const uin = credMusicId(cred);
            const createdData = await callMusicuRpcWithAutoRefresh(
                'music.musicasset.PlaylistBaseRead',
                'GetPlaylistByUin',
                { uin },
                { cred, android: true },
            );
            const createdList = (Array.isArray(createdData.v_playlist) ? createdData.v_playlist : [])
                .map(x => withPlaylistCover((x ?? {}) as Record<string, unknown>));
            let favList: Array<Record<string, unknown>> = [];
            const activeCred = getEffectiveCredential() || cred;
            if (activeCred.encryptUin) {
                try {
                    const favData = await callMusicuRpcWithAutoRefresh(
                        'music.musicasset.PlaylistFavRead',
                        'CgiGetPlaylistFavInfo',
                        { uin: activeCred.encryptUin, offset: 0, size: 100 },
                        { cred: activeCred, android: true },
                    );
                    favList = (Array.isArray(favData.v_list) ? favData.v_list : [])
                        .map(x => withPlaylistCover((x ?? {}) as Record<string, unknown>));
                } catch {
                    // 收藏歌单失败不影响自建歌单展示
                }
            }
            const seen = new Set<string>();
            const merged = [...createdList, ...favList].filter((item) => {
                const id = String(item.tid ?? item.dissid ?? item.id ?? item.dirId ?? item.dirid ?? '');
                if (!id) return true;
                if (seen.has(id)) return false;
                seen.add(id);
                return true;
            });
            return jsonResponse({ playlist: merged, total: merged.length, more: false, data: { list: merged, v_playlist: merged } });
        }
        if (path === '/user/playlist-detail') {
            const cred = getEffectiveCredential();
            if (!cred) return jsonResponse({ message: 'unauthorized' }, 401);
            const disstid = Number(sp.get('tid') || sp.get('disstid') || 0);
            if (!Number.isFinite(disstid) || disstid <= 0) {
                return jsonResponse({ songs: [], total: 0, more: false });
            }
            const offset = Math.max(0, Number(sp.get('offset') || 0) || 0);
            const limit = Math.min(1000, Math.max(1, Number(sp.get('limit') || 100) || 100));
            const data = await callMusicuRpcWithAutoRefresh(
                'music.srfDissInfo.aiDissInfo',
                'uniform_get_Dissinfo',
                { disstid, userinfo: 1, tag: 1, orderlist: 1, song_begin: offset, song_num: limit, onlysonglist: 0, enc_host_uin: '' },
                { cred, android: true },
            );
            const songs = Array.isArray(data.songlist) ? data.songlist : [];
            const total = Number(data.total_song_num ?? songs.length);
            return jsonResponse({
                songs,
                total,
                more: Boolean(data.hasmore) && offset + songs.length < total,
                ...(data.dirinfo && typeof data.dirinfo === 'object' ? { play_cnt: (data.dirinfo as Record<string, unknown>).listennum } : {}),
            });
        }
        if (path === '/user/liked-songs') {
            const cred = getEffectiveCredential();
            if (!cred) return jsonResponse({ message: 'unauthorized' }, 401);
            const offset = Math.max(0, Number(sp.get('offset') || 0) || 0);
            const limit = Math.min(100, Math.max(1, Number(sp.get('limit') || 100) || 100));
            if (cred.encryptUin) {
                const data = await callMusicuRpcWithAutoRefresh(
                    'music.srfDissInfo.DissInfo',
                    'CgiGetDiss',
                    { disstid: 0, dirid: 201, tag: true, song_begin: offset, song_num: limit, userinfo: true, orderlist: true, enc_host_uin: cred.encryptUin },
                    { cred, android: true },
                );
                const songs = Array.isArray(data.songlist) ? data.songlist : [];
                const total = Number(data.total_song_num ?? songs.length);
                return jsonResponse({ songs, total, more: offset + songs.length < total });
            }
            return jsonResponse({ songs: [], total: 0, more: false });
        }
        if (path === '/user/albums') {
            const cred = getEffectiveCredential();
            if (!cred) return jsonResponse({ message: 'unauthorized' }, 401);
            const offset = Math.max(0, Number(sp.get('offset') || 0) || 0);
            const limit = Math.min(100, Math.max(1, Number(sp.get('limit') || 20) || 20));
            const resp = await nativeFetch(
                `https://c.y.qq.com/fav/fcgi-bin/fcg_get_profile_order_asset.fcg?ct=20&cid=205360956&userid=${encodeURIComponent(credMusicId(cred))}&reqtype=2&sin=${offset}&ein=${offset + limit - 1}&format=json`,
                { headers: { Referer: 'https://y.qq.com/', Cookie: credentialCookieHeader(cred) } },
            );
            const parsed = safeParseQqJson(resp.body || '{}') as { code?: number; data?: { albumlist?: unknown[]; totalalbum?: number } };
            if (parsed.code && parsed.code !== 0) {
                if (CRED_REJECT_CODES.has(parsed.code)) return jsonResponse({ message: 'unauthorized' }, 401);
                return jsonResponse({ albums: [], total: 0, more: false });
            }
            const albums = Array.isArray(parsed.data?.albumlist) ? parsed.data!.albumlist! : [];
            const total = Number(parsed.data?.totalalbum ?? albums.length);
            return jsonResponse({ albums, total, more: offset + albums.length < total });
        }
        if (path === '/user/subscription-status') {
            const ids = (sp.get('ids') || '').split(',').map(s => s.trim()).filter(Boolean);
            return jsonResponse({ items: ids.map(id => ({ id, status: 'unknown' })) });
        }
        if (path === '/search') {
            const q = sp.get('keywords') || sp.get('key') || sp.get('query') || '';
            const page = Number(sp.get('pageNo') || sp.get('page') || 1) || 1;
            const limit = Number(sp.get('pageSize') || sp.get('limit') || 30) || 30;
            return jsonResponse(await handleSearch(q, page, limit));
        }
        if (path.startsWith('/getMusicPlay/')) {
            const songmid = safeDecode(path.slice('/getMusicPlay/'.length));
            const quality = sp.get('quality') || 'flac';
            const mediaMidHint = sp.get('mediaMid') || sp.get('media_mid') || '';
            return jsonResponse(await handleMusicPlay(songmid, quality, mediaMidHint));
        }
        if (path.startsWith('/getSongListDetail/')) {
            const disstid = safeDecode(path.slice('/getSongListDetail/'.length));
            const resp = await nativeFetch(`https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&disstid=${encodeURIComponent(disstid)}&format=json`, {
                headers: { Referer: 'https://y.qq.com/', Cookie: credentialCookieHeader(getEffectiveCredential()) },
            });
            return jsonResponse({ response: safeParseQqJson(resp.body || '{}') });
        }
        if (path.startsWith('/getSongInfo/')) {
            const segs = path.slice('/getSongInfo/'.length).split('/').filter(Boolean);
            const songmid = safeDecode(segs[0] || '');
            const data = await callMusicuRpc(
                'music.pf_song_detail_svr',
                'get_song_detail_yqq',
                { song_type: 0, song_mid: songmid },
                { cred: getEffectiveCredential(), android: false },
            );
            return jsonResponse({ response: { code: 0, data } });
        }
        if (path === '/getAlbumInfo') {
            const albummid = sp.get('albummid') || '';
            const resp = await nativeFetch(
                `https://c.y.qq.com/v8/fcg-bin/fcg_v8_album_info_cp.fcg?albummid=${encodeURIComponent(albummid)}&format=json&outCharset=utf-8`,
                { headers: { Referer: 'https://y.qq.com/' } },
            );
            return jsonResponse({ response: safeParseQqJson(resp.body || '{}') });
        }
        if (path === '/getSingerHotsong') {
            const singermid = sp.get('singermid') || '';
            const limit = Math.max(1, Math.min(100, Number(sp.get('limit') || 30) || 30));
            const page = Math.max(1, Number(sp.get('page') || 1) || 1);
            const data = await callMusicuRpc(
                'music.web_singer_info_svr',
                'get_singer_detail_info',
                { singermid, sin: (page - 1) * limit, num: limit },
                { cred: getEffectiveCredential(), android: false },
            );
            return jsonResponse({ response: { code: 0, singer: { code: 0, data } } });
        }
        if (path === '/getSingerAlbum') {
            const singermid = sp.get('singermid') || '';
            const limit = Math.max(1, Math.min(100, Number(sp.get('limit') || 30) || 30));
            const page = Math.max(1, Number(sp.get('page') || 1) || 1);
            const begin = sp.has('begin') ? Math.max(0, Number(sp.get('begin') || 0) || 0) : (page - 1) * limit;
            const data = await callMusicuRpc(
                'music.web_singer_info_svr',
                'get_singer_album',
                { singermid, order: 'time', begin, num: limit },
                { cred: getEffectiveCredential(), android: false },
            );
            return jsonResponse({ response: { code: 0, singer: { code: 0, data } } });
        }
        if (path === '/recommend/toplists') {
            const { body: raw } = await callMusicuRaw({
                req_0: { module: 'musicToplist.ToplistInfoServer', method: 'GetAll', param: {} },
            });
            return jsonResponse({ data: (raw.req_0 as Record<string, unknown> | undefined)?.data ?? {} });
        }
        if (path === '/recommend/toplist') {
            const topId = Number(sp.get('id') || sp.get('topId') || 26);
            const { body: raw } = await callMusicuRaw({
                req_0: { module: 'musicToplist.ToplistInfoServer', method: 'GetDetail', param: { topid: topId, offset: 0, num: 100, period: '' } },
            });
            return jsonResponse({ data: (raw.req_0 as Record<string, unknown> | undefined)?.data ?? {} });
        }
        return jsonResponse({ message: `mobile-qq route ${path} not implemented` }, 404);
    } catch (err) {
        if (isCredentialRejected(err)) {
            saveCredential(null);
            return jsonResponse({ code: 401, message: 'credential rejected' }, 401);
        }
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
}
