// src/services/cloudSync/cloudSyncProviders.ts
// 双端统一免 CORS 云同步驱动（Folia Sync v2）：
// 1) WebDAV（内置坚果云 / Alist·OpenList / 飞牛 fnOS / 群晖 / Nextcloud 预设）
// 2) 华为云 OBS（原生 REST + OBS V1 签名 + 区域预设）
// 3) 通用 S3 兼容（阿里云 OSS / 腾讯云 COS / Cloudflare R2 / MinIO，AWS4-HMAC-SHA256）
// 4) 百度网盘（官方 xpan API 真实分片上传 + dlink 二进制下载）
// 5) 夸克网盘（drive-pc.quark.cn Cookie 秒传 + 分片 OSS PUT + CompleteMultipart + 二进制下载）
// 6) 115 网盘（官方开放平台 Bearer Token 真实秒传/OSS V1 上传与下载 + Cookie 状态校验）
// 7) 局域网平板 ↔ 手机一键直传（http://<IP>:18923/folia-sync/*，支持 gzip v2）

import {
    decodeSyncSnapshotAuto,
    encodeSyncSnapshotGzip,
    type FoliaCloudSyncSnapshot,
} from './cloudSyncBundle';
import {
    base64ToBytes,
    buildMultipartFormData,
    bytesToBase64,
    bytesToHex,
    hmacSha1Base64,
    hmacSha256,
    md5Hex,
    sha1Hex,
    sha256Hex,
} from './cloudSyncCrypto';

export type CloudSyncProviderId = 'lan' | 'webdav' | 'huaweicloud-obs' | 's3' | 'baidu' | 'quark' | 'pan115';

export interface CloudSyncConfig {
    provider: CloudSyncProviderId;
    // WebDAV / Alist
    webdavUrl: string;
    webdavUser: string;
    webdavPass: string;
    remotePath: string;
    // Huawei Cloud OBS
    obsEndpoint: string;
    obsBucket: string;
    obsAccessKey: string;
    obsSecretKey: string;
    // Generic S3 compatible
    s3Endpoint: string;
    s3Region: string;
    s3Bucket: string;
    s3AccessKey: string;
    s3SecretKey: string;
    s3ForcePathStyle: boolean;
    // Baidu Pan
    baiduAccessToken: string;
    // Quark
    quarkCookie: string;
    // 115 Pan
    pan115Token: string;
    pan115Cookie: string;
    // LAN direct
    lanHost: string;
    lanPin: string;
    // Options
    includeSecrets: boolean;
    includeMods: boolean;
    includeDesktopMods: boolean;
    includeModsData: boolean;
    includeThemes: boolean;
    restoreMode: 'merge' | 'overwrite';
    lastSyncAt?: string;
    lastSyncSummary?: string;
}

export const CLOUD_SYNC_CFG_KEY = 'folia_cloud_sync_cfg_v1';

export const DEFAULT_CLOUD_SYNC_CONFIG: CloudSyncConfig = {
    provider: 'webdav',
    webdavUrl: '',
    webdavUser: '',
    webdavPass: '',
    remotePath: '/FoliaSync/folia-sync.folia-sync.gz',
    obsEndpoint: 'https://obs.cn-north-4.myhuaweicloud.com',
    obsBucket: '',
    obsAccessKey: '',
    obsSecretKey: '',
    s3Endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
    s3Region: 'auto',
    s3Bucket: '',
    s3AccessKey: '',
    s3SecretKey: '',
    s3ForcePathStyle: false,
    baiduAccessToken: '',
    quarkCookie: '',
    pan115Token: '',
    pan115Cookie: '',
    lanHost: '',
    lanPin: 'folia',
    includeSecrets: true,
    includeMods: true,
    includeDesktopMods: true,
    includeModsData: true,
    includeThemes: true,
    restoreMode: 'merge',
    lastSyncAt: '',
    lastSyncSummary: '',
};

export const WEBDAV_PRESETS: Array<{ label: string; url: string; path: string }> = [
    { label: '坚果云', url: 'https://dav.jianguoyun.com/dav', path: '/FoliaSync/folia-sync.folia-sync.gz' },
    { label: 'Alist/OpenList (115/百度/夸克)', url: 'http://192.168.1.10:5244/dav', path: '/FoliaSync/folia-sync.folia-sync.gz' },
    { label: '飞牛 fnOS', url: 'http://192.168.1.10:5005', path: '/FoliaSync/folia-sync.folia-sync.gz' },
    { label: '群晖 WebDAV', url: 'https://nas.example.com:5006', path: '/FoliaSync/folia-sync.folia-sync.gz' },
    { label: 'Nextcloud', url: 'https://cloud.example.com/remote.php/dav/files/USER', path: '/FoliaSync/folia-sync.folia-sync.gz' },
];

export const OBS_REGION_PRESETS: Array<{ label: string; endpoint: string }> = [
    { label: '北京四', endpoint: 'https://obs.cn-north-4.myhuaweicloud.com' },
    { label: '上海一', endpoint: 'https://obs.cn-east-3.myhuaweicloud.com' },
    { label: '广州', endpoint: 'https://obs.cn-south-1.myhuaweicloud.com' },
    { label: '贵阳一', endpoint: 'https://obs.cn-southwest-2.myhuaweicloud.com' },
    { label: '香港', endpoint: 'https://obs.ap-southeast-1.myhuaweicloud.com' },
];

export function loadCloudSyncConfig(): CloudSyncConfig {
    try {
        const raw = localStorage.getItem(CLOUD_SYNC_CFG_KEY);
        if (raw) return { ...DEFAULT_CLOUD_SYNC_CONFIG, ...(JSON.parse(raw) as Partial<CloudSyncConfig>) };
    } catch {
        // ignore
    }
    return { ...DEFAULT_CLOUD_SYNC_CONFIG };
}

export function saveCloudSyncConfig(cfg: CloudSyncConfig): void {
    try {
        localStorage.setItem(CLOUD_SYNC_CFG_KEY, JSON.stringify(cfg));
    } catch {
        // ignore
    }
}

interface HttpResult {
    ok: boolean;
    status: number;
    headers?: Record<string, string>;
    body: string;
    isBase64?: boolean;
    blobUrl?: string;
    rawBytes?: Uint8Array;
    byteLength?: number;
    error?: string;
}

interface CloudHttpInit {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    bodyBase64?: string;
    responseType?: 'text' | 'base64';
    timeoutMs?: number;
    followRedirects?: boolean;
    allowSelfSigned?: boolean;
}

function utf8ToBase64(str: string): string {
    return bytesToBase64(new TextEncoder().encode(str));
}

function safeJsonParse<T>(raw: string): T | null {
    try {
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}

function normalizeRespHeaders(raw?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [k, v] of Object.entries(raw)) {
        out[k.toLowerCase()] = String(v);
    }
    return out;
}

async function cloudHttp(url: string, init: CloudHttpInit): Promise<HttpResult> {
    const mobile = (window as unknown as {
        foliaMobile?: {
            httpFetch?: (req: {
                url: string;
                method?: string;
                headers?: Record<string, string>;
                body?: string;
                bodyBase64?: string;
                responseType?: string;
                timeoutMs?: number;
                followRedirects?: boolean;
                allowSelfSigned?: boolean;
                streamToBlob?: boolean;
                preferBlobUrl?: boolean;
            }) => Promise<HttpResult>;
        };
    }).foliaMobile;
    if (mobile?.httpFetch) {
        const wantBlob = init.responseType === 'base64';
        const res = await mobile.httpFetch({
            url,
            method: init.method ?? 'GET',
            headers: init.headers ?? {},
            body: init.body,
            bodyBase64: init.bodyBase64,
            responseType: init.responseType,
            timeoutMs: init.timeoutMs ?? 120000,
            followRedirects: init.followRedirects,
            allowSelfSigned: init.allowSelfSigned !== false,
            ...(wantBlob ? { streamToBlob: true, preferBlobUrl: true } : {}),
        });
        if (res.blobUrl) {
            try {
                const r = await fetch(res.blobUrl);
                const ab = await r.arrayBuffer();
                return { ...res, headers: normalizeRespHeaders(res.headers), rawBytes: new Uint8Array(ab) };
            } catch (err) {
                return {
                    ...res,
                    ok: false,
                    headers: normalizeRespHeaders(res.headers),
                    error: `读取本地同步缓存失败: ${err instanceof Error ? err.message : String(err)}`,
                };
            }
        }
        return { ...res, headers: normalizeRespHeaders(res.headers) };
    }

    const invoke = (window as unknown as {
        electron?: {
            ohosHarmony?: {
                invoke?: (action: string, payload?: Record<string, unknown>) => Promise<HttpResult>;
            };
        };
    }).electron?.ohosHarmony?.invoke;
    if (invoke) {
        const res = await invoke('cloudHttpRequest', {
            url,
            method: init.method ?? 'GET',
            headers: init.headers ?? {},
            body: init.body,
            bodyBase64: init.bodyBase64,
            responseType: init.responseType,
            timeoutMs: init.timeoutMs ?? 120000,
            followRedirects: init.followRedirects,
        });
        return { ...res, headers: normalizeRespHeaders(res.headers) };
    }

    try {
        const bodyData = init.bodyBase64 ? (base64ToBytes(init.bodyBase64) as unknown as BodyInit) : init.body;
        const resp = await fetch(url, {
            method: init.method ?? 'GET',
            headers: init.headers,
            body: bodyData,
            redirect: init.followRedirects === false ? 'manual' : 'follow',
        });
        const headers: Record<string, string> = {};
        resp.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
        if (init.responseType === 'base64') {
            const ab = await resp.arrayBuffer();
            return { ok: resp.ok, status: resp.status, headers, body: bytesToBase64(new Uint8Array(ab)), isBase64: true };
        }
        return { ok: resp.ok, status: resp.status, headers, body: await resp.text(), isBase64: false };
    } catch (err) {
        return { ok: false, status: 0, headers: {}, body: '', error: err instanceof Error ? err.message : String(err) };
    }
}

function basicAuthHeader(user: string, pass: string): string {
    return `Basic ${utf8ToBase64(`${user}:${pass}`)}`;
}

function joinUrl(base: string, rel: string): string {
    const b = base.trim().replace(/\/+$/, '');
    const encodedRel = rel
        .trim()
        .replace(/^\/+/, '')
        .split('/')
        .filter(Boolean)
        .map((seg) => {
            try { return encodeURIComponent(decodeURIComponent(seg)); } catch { return encodeURIComponent(seg); }
        })
        .join('/');
    return encodedRel ? `${b}/${encodedRel}` : b;
}

function extractResponseBytes(res: HttpResult): Uint8Array | null {
    if (res.rawBytes && res.rawBytes.length > 0) return res.rawBytes;
    if (res.body && res.body.length > 0) return base64ToBytes(res.body);
    return null;
}

function remoteFileName(remotePath: string): string {
    const clean = remotePath.trim().replace(/\/+$/, '');
    const idx = clean.lastIndexOf('/');
    return idx >= 0 ? clean.slice(idx + 1) : (clean || 'folia-sync.folia-sync.gz');
}

function remoteFolderName(remotePath: string): string {
    const clean = remotePath.trim().replace(/^\/+/, '').replace(/\/+$/, '');
    const idx = clean.indexOf('/');
    return idx > 0 ? clean.slice(0, idx) : 'FoliaSync';
}

function buildObsUrl(cfg: CloudSyncConfig, overridePath?: string): { url: string; canonicalResource: string } {
    const ep = cfg.obsEndpoint.trim().replace(/\/+$/, '');
    const u = new URL(ep.startsWith('http') ? ep : `https://${ep}`);
    const bucket = cfg.obsBucket.trim();
    const encodedPath = (overridePath ?? cfg.remotePath)
        .trim()
        .replace(/^\/+/, '')
        .split('/')
        .map(encodeURIComponent)
        .join('/');
    const hostHasBucketPrefix = bucket.length > 0 && u.host.toLowerCase().startsWith(`${bucket.toLowerCase()}.`);
    const isStandardObsHost = /\.myhuaweicloud\.com$/i.test(u.host) && !hostHasBucketPrefix;
    const useVirtualHosted = isStandardObsHost || hostHasBucketPrefix;
    const host = isStandardObsHost ? `${bucket}.${u.host}` : u.host;
    return {
        url: useVirtualHosted ? `${u.protocol}//${host}/${encodedPath}` : `${u.protocol}//${host}/${bucket}/${encodedPath}`,
        canonicalResource: `/${bucket}/${encodedPath}`,
    };
}

async function s3SignedRequest(
    cfg: CloudSyncConfig,
    method: 'HEAD' | 'PUT' | 'GET',
    objPath: string,
    payloadBytes?: Uint8Array,
    contentType?: string,
    responseType?: 'text' | 'base64',
): Promise<HttpResult> {
    const ep = cfg.s3Endpoint.trim().replace(/\/+$/, '');
    const u = new URL(ep.startsWith('http') ? ep : `https://${ep}`);
    const bucket = cfg.s3Bucket.trim();
    const cleanKey = objPath
        .trim()
        .replace(/^\/+/, '')
        .split('/')
        .map(seg => encodeURIComponent(seg).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
        .join('/');
    const hostHasBucketPrefix = bucket.length > 0 && u.hostname.toLowerCase().startsWith(`${bucket.toLowerCase()}.`);
    const usePathStyle = !hostHasBucketPrefix && (cfg.s3ForcePathStyle || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) || u.hostname === 'localhost');
    const host = (usePathStyle || hostHasBucketPrefix) ? u.host : `${bucket}.${u.host}`;
    const canonicalUri = usePathStyle ? `/${bucket}/${cleanKey}` : `/${cleanKey}`;
    const url = `${u.protocol}//${host}${canonicalUri}`;
    const region = (cfg.s3Region || 'auto').trim();

    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = payloadBytes ? await sha256Hex(payloadBytes) : await sha256Hex(new Uint8Array(0));

    const headerMap: Record<string, string> = {
        host,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
    };
    if (contentType) headerMap['content-type'] = contentType;
    const sortedKeys = Object.keys(headerMap).sort();
    const canonicalHeaders = sortedKeys.map(k => `${k}:${headerMap[k]}\n`).join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, await sha256Hex(new TextEncoder().encode(canonicalRequest))].join('\n');

    const enc = new TextEncoder();
    const kDate = await hmacSha256(enc.encode(`AWS4${cfg.s3SecretKey.trim()}`), enc.encode(dateStamp));
    const kRegion = await hmacSha256(kDate, enc.encode(region));
    const kService = await hmacSha256(kRegion, enc.encode('s3'));
    const kSigning = await hmacSha256(kService, enc.encode('aws4_request'));
    const signature = bytesToHex(await hmacSha256(kSigning, enc.encode(stringToSign)));
    const auth = `AWS4-HMAC-SHA256 Credential=${cfg.s3AccessKey.trim()}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const reqHeaders: Record<string, string> = {
        'x-amz-date': amzDate,
        'x-amz-content-sha256': payloadHash,
        Authorization: auth,
    };
    if (contentType) reqHeaders['Content-Type'] = contentType;
    return cloudHttp(url, {
        method,
        headers: reqHeaders,
        bodyBase64: payloadBytes ? bytesToBase64(payloadBytes) : undefined,
        responseType,
    });
}

async function ensureWebDavDirs(baseUrl: string, remotePath: string, headers: Record<string, string>): Promise<void> {
    const clean = remotePath.trim().replace(/^\/+/, '');
    const parts = clean.split('/');
    if (parts.length <= 1) return;
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
        cur += `/${parts[i]}`;
        await cloudHttp(joinUrl(baseUrl, cur), { method: 'MKCOL', headers, timeoutMs: 15000 });
    }
}

export async function testCloudSyncConnection(cfg: CloudSyncConfig): Promise<{ ok: boolean; message: string }> {
    try {
        if (cfg.provider === 'webdav') {
            if (!cfg.webdavUrl.trim()) return { ok: false, message: '请填写 WebDAV 地址' };
            const headers: Record<string, string> = { Depth: '0' };
            if (cfg.webdavUser) headers.Authorization = basicAuthHeader(cfg.webdavUser, cfg.webdavPass);
            let res = await cloudHttp(cfg.webdavUrl.trim(), { method: 'PROPFIND', headers, timeoutMs: 15000 });
            if (!(res.status === 207 || res.ok)) {
                res = await cloudHttp(cfg.webdavUrl.trim(), { method: 'OPTIONS', headers: cfg.webdavUser ? { Authorization: basicAuthHeader(cfg.webdavUser, cfg.webdavPass) } : {}, timeoutMs: 15000 });
            }
            if (res.status === 207 || res.ok) return { ok: true, message: `WebDAV 连接成功 (HTTP ${res.status})` };
            return { ok: false, message: `WebDAV 连接失败: HTTP ${res.status} ${res.error || ''}`.trim() };
        }

        if (cfg.provider === 'huaweicloud-obs') {
            const obsAk = cfg.obsAccessKey.trim();
            const obsSk = cfg.obsSecretKey.trim();
            if (!cfg.obsBucket.trim() || !obsAk || !obsSk) return { ok: false, message: '请填写 Bucket 与 AK/SK' };
            const { url, canonicalResource } = buildObsUrl(cfg);
            const date = new Date().toUTCString();
            const sig = await hmacSha1Base64(obsSk, `HEAD\n\n\n${date}\n${canonicalResource}`);
            const res = await cloudHttp(url, {
                method: 'HEAD',
                headers: { Date: date, Authorization: `OBS ${obsAk}:${sig}` },
                timeoutMs: 15000,
            });
            if (res.ok || res.status === 404) return { ok: true, message: `华为云 OBS 鉴权成功 (HTTP ${res.status})` };
            return { ok: false, message: `华为云 OBS 连接失败: HTTP ${res.status} ${res.error || ''}`.trim() };
        }

        if (cfg.provider === 's3') {
            if (!cfg.s3Endpoint.trim() || !cfg.s3Bucket.trim() || !cfg.s3AccessKey.trim() || !cfg.s3SecretKey.trim()) {
                return { ok: false, message: '请填写 S3 Endpoint、Bucket、AK 与 SK' };
            }
            const res = await s3SignedRequest(cfg, 'HEAD', cfg.remotePath);
            if (res.ok || res.status === 404) return { ok: true, message: `S3 兼容存储鉴权成功 (HTTP ${res.status})` };
            return { ok: false, message: `S3 连接失败: HTTP ${res.status} ${res.error || ''}`.trim() };
        }

        if (cfg.provider === 'baidu') {
            if (!cfg.baiduAccessToken.trim()) return { ok: false, message: '请填写百度网盘 AccessToken' };
            const res = await cloudHttp(`https://pan.baidu.com/rest/2.0/xpan/nas?method=uinfo&access_token=${encodeURIComponent(cfg.baiduAccessToken.trim())}`, { method: 'GET', timeoutMs: 15000 });
            if (res.ok && res.body.includes('baidu_name')) {
                try {
                    const info = JSON.parse(res.body) as { baidu_name?: string; netdisk_name?: string };
                    return { ok: true, message: `百度网盘连接成功：${info.netdisk_name || info.baidu_name || '已授权'}` };
                } catch {
                    return { ok: true, message: '百度网盘授权有效' };
                }
            }
            return { ok: false, message: `百度网盘校验失败: HTTP ${res.status} ${res.error || ''}`.trim() };
        }

        if (cfg.provider === 'quark') {
            if (!cfg.quarkCookie.trim()) return { ok: false, message: '请填写夸克网盘 Cookie' };
            const res = await cloudHttp('https://drive-pc.quark.cn/1/clouddrive/member?pr=ucpro&fr=pc', {
                method: 'GET',
                headers: { Cookie: cfg.quarkCookie.trim(), 'User-Agent': 'Mozilla/5.0', Referer: 'https://pan.quark.cn/' },
                timeoutMs: 15000,
            });
            if (res.ok && res.body.includes('"code":0')) return { ok: true, message: '夸克网盘 Cookie 有效，支持完整分片同步' };
            return { ok: false, message: `夸克网盘校验失败 (HTTP ${res.status})，请检查 Cookie 是否过期` };
        }

        if (cfg.provider === 'pan115') {
            if (cfg.pan115Token.trim()) {
                const res = await cloudHttp('https://proapi.115.com/open/user/info', {
                    method: 'GET',
                    headers: { Authorization: `Bearer ${cfg.pan115Token.trim()}` },
                    timeoutMs: 15000,
                });
                if (res.ok && res.body.includes('"state":true')) {
                    try {
                        const j = JSON.parse(res.body) as { data?: { user_name?: string } };
                        return { ok: true, message: `115 开放平台连接成功：${j.data?.user_name || '已授权'}` };
                    } catch {
                        return { ok: true, message: '115 开放平台 Token 有效' };
                    }
                }
                return { ok: false, message: `115 Token 校验失败: HTTP ${res.status}` };
            }
            if (cfg.pan115Cookie.trim()) {
                const res = await cloudHttp('https://my.115.com/?ct=guide&ac=status', {
                    method: 'GET',
                    headers: { Cookie: cfg.pan115Cookie.trim(), 'User-Agent': 'Mozilla/5.0' },
                    timeoutMs: 15000,
                });
                if (res.ok) return { ok: true, message: '115 Cookie 有效（完整上传/下载请填开放平台 Token，或切到 Alist/OpenList WebDAV）' };
                return { ok: false, message: `115 Cookie 校验失败: HTTP ${res.status}` };
            }
            return { ok: false, message: '请填写 115 开放平台 Token 或 Cookie' };
        }

        // LAN
        const host = cfg.lanHost.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
        if (!host) return { ok: false, message: '请先填写局域网平板 IP 与端口（例如 192.168.1.10:18923）' };
        const res = await cloudHttp(`http://${host}/folia-sync/ping`, { method: 'GET', timeoutMs: 8000 });
        if (res.ok && res.body.includes('"Folia"')) return { ok: true, message: `局域网平板直连成功 (${host})` };
        return { ok: false, message: `连接平板失败 (${host}): ${res.error || `HTTP ${res.status}`}` };
    } catch (err) {
        return { ok: false, message: `连接检测异常：${err instanceof Error ? err.message : String(err)}` };
    }
}

// ---- 百度网盘真实分片上传 / 下载 ----
async function uploadToBaidu(token: string, remotePath: string, gzBytes: Uint8Array, onProgress?: (msg: string) => void): Promise<{ ok: boolean; message: string }> {
    const fileName = remoteFileName(remotePath);
    const fullPath = `/apps/FoliaSync/${fileName}`;
    const CHUNK = 4 * 1024 * 1024;
    const slices: Uint8Array[] = [];
    const blockList: string[] = [];
    for (let off = 0; off < gzBytes.length; off += CHUNK) {
        const slice = gzBytes.subarray(off, Math.min(off + CHUNK, gzBytes.length));
        slices.push(slice);
        blockList.push(md5Hex(slice));
    }
    if (slices.length === 0) {
        slices.push(new Uint8Array(0));
        blockList.push(md5Hex(new Uint8Array(0)));
    }
    onProgress?.('百度网盘：预创建上传任务…');
    const preBody = `path=${encodeURIComponent(fullPath)}&size=${gzBytes.length}&isdir=0&autoinit=1&rtype=3&block_list=${encodeURIComponent(JSON.stringify(blockList))}`;
    const preRes = await cloudHttp(`https://pan.baidu.com/rest/2.0/xpan/file?method=precreate&access_token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: preBody,
    });
    if (!preRes.ok) return { ok: false, message: `百度网盘预创建失败: HTTP ${preRes.status}` };
    const preJson = safeJsonParse<{ errno?: number; uploadid?: string; return_type?: number }>(preRes.body);
    if (!preJson) return { ok: false, message: '百度网盘预创建响应解析失败' };
    if (preJson.errno && preJson.errno !== 0) return { ok: false, message: `百度网盘预创建错误 errno=${preJson.errno}` };
    if (preJson.return_type === 2) {
        return { ok: true, message: `百度网盘秒传成功：${fullPath}` };
    }
    const uploadId = String(preJson.uploadid || '');
    for (let i = 0; i < slices.length; i++) {
        onProgress?.(`百度网盘：正在上传分片 ${i + 1}/${slices.length}…`);
        const mp = buildMultipartFormData('file', fileName, slices[i]);
        const upUrl = `https://d.pcs.baidu.com/rest/2.0/pcs/superfile2?method=upload&access_token=${encodeURIComponent(token)}&type=tmpfile&path=${encodeURIComponent(fullPath)}&uploadid=${encodeURIComponent(uploadId)}&partseq=${i}`;
        const upRes = await cloudHttp(upUrl, {
            method: 'POST',
            headers: { 'Content-Type': mp.contentType },
            bodyBase64: bytesToBase64(mp.body),
            timeoutMs: 180000,
        });
        if (!upRes.ok) return { ok: false, message: `百度网盘分片 ${i + 1} 上传失败: HTTP ${upRes.status}` };
        const upJson = safeJsonParse<{ error_code?: number; error_msg?: string; errno?: number }>(upRes.body);
        if (upJson && ((upJson.error_code && upJson.error_code !== 0) || (upJson.errno && upJson.errno !== 0))) {
            return { ok: false, message: `百度网盘分片 ${i + 1} 错误: ${upJson.error_msg || upJson.error_code || upJson.errno}` };
        }
    }
    onProgress?.('百度网盘：正在合并文件…');
    const createBody = `path=${encodeURIComponent(fullPath)}&size=${gzBytes.length}&isdir=0&rtype=3&uploadid=${encodeURIComponent(uploadId)}&block_list=${encodeURIComponent(JSON.stringify(blockList))}`;
    const createRes = await cloudHttp(`https://pan.baidu.com/rest/2.0/xpan/file?method=create&access_token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: createBody,
    });
    if (!createRes.ok) return { ok: false, message: `百度网盘合并失败: HTTP ${createRes.status}` };
    const cJson = safeJsonParse<{ errno?: number }>(createRes.body);
    if (!cJson) return { ok: false, message: '百度网盘合并响应解析失败' };
    if (cJson.errno && cJson.errno !== 0) return { ok: false, message: `百度网盘合并错误 errno=${cJson.errno}` };
    return { ok: true, message: `已上传至百度网盘 ${fullPath}（${Math.round(gzBytes.length / 1024)} KB）` };
}

async function downloadFromBaidu(token: string, remotePath: string): Promise<{ ok: boolean; bytes?: Uint8Array; message: string }> {
    const fileName = remoteFileName(remotePath);
    const listRes = await cloudHttp(
        `https://pan.baidu.com/rest/2.0/xpan/file?method=list&access_token=${encodeURIComponent(token)}&dir=${encodeURIComponent('/apps/FoliaSync')}&order=time&desc=1`,
        { method: 'GET' },
    );
    if (!listRes.ok) return { ok: false, message: `百度网盘列目录失败: HTTP ${listRes.status}` };
    const listJson = safeJsonParse<{ errno?: number; list?: Array<{ fs_id: number; server_filename: string }> }>(listRes.body);
    if (!listJson) return { ok: false, message: '百度网盘列目录响应解析失败' };
    if (listJson.errno && listJson.errno !== 0) return { ok: false, message: `百度网盘列目录错误 errno=${listJson.errno}` };
    const hit = (listJson.list || []).find(f => f.server_filename === fileName) || (listJson.list || []).find(f => f.server_filename.includes('folia-sync'));
    if (!hit) return { ok: false, message: `百度网盘 /apps/FoliaSync 未找到同步文件 ${fileName}` };
    const metaRes = await cloudHttp(
        `https://pan.baidu.com/rest/2.0/xpan/multimedia?method=filemetas&access_token=${encodeURIComponent(token)}&fsids=${encodeURIComponent(JSON.stringify([hit.fs_id]))}&dlink=1`,
        { method: 'GET' },
    );
    if (!metaRes.ok) return { ok: false, message: `百度网盘获取下载链接失败: HTTP ${metaRes.status}` };
    const metaJson = safeJsonParse<{ list?: Array<{ dlink?: string }> }>(metaRes.body);
    const dlink = metaJson?.list?.[0]?.dlink;
    if (!dlink) return { ok: false, message: '百度网盘未返回 dlink' };
    const dlRes = await cloudHttp(`${dlink}${dlink.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`, {
        method: 'GET',
        headers: { 'User-Agent': 'pan.baidu.com' },
        responseType: 'base64',
        timeoutMs: 180000,
    });
    if (!dlRes.ok) return { ok: false, message: `百度网盘下载失败: HTTP ${dlRes.status} ${dlRes.error || ''}`.trim() };
    const baiduBytes = extractResponseBytes(dlRes);
    if (!baiduBytes) return { ok: false, message: '百度网盘下载响应为空' };
    return { ok: true, bytes: baiduBytes, message: '百度网盘拉取成功' };
}

// ---- 夸克网盘 Cookie 真实上传 / 下载 ----
async function quarkEnsureFolder(cookie: string, folderName: string): Promise<string> {
    const headers = { Cookie: cookie, 'User-Agent': 'Mozilla/5.0', Referer: 'https://pan.quark.cn/' };
    const listRes = await cloudHttp('https://drive-pc.quark.cn/1/clouddrive/file/sort?pr=ucpro&fr=pc&pdir_fid=0&_page=1&_size=100', { method: 'GET', headers });
    if (listRes.ok) {
        const j = safeJsonParse<{ data?: { list?: Array<{ fid: string; file_name: string; dir: boolean }> } }>(listRes.body);
        const hit = (j?.data?.list || []).find(x => x.dir && x.file_name === folderName);
        if (hit) return hit.fid;
    }
    const mkRes = await cloudHttp('https://drive-pc.quark.cn/1/clouddrive/file?pr=ucpro&fr=pc', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pdir_fid: '0', file_name: folderName, dir_path: '', dir_init_lock: false }),
    });
    const mkJson = safeJsonParse<{ data?: { fid?: string } }>(mkRes.body);
    return String(mkJson?.data?.fid || '0');
}

async function uploadToQuark(cookie: string, remotePath: string, gzBytes: Uint8Array, onProgress?: (msg: string) => void): Promise<{ ok: boolean; message: string }> {
    const headers = { Cookie: cookie, 'User-Agent': 'Mozilla/5.0', Referer: 'https://pan.quark.cn/', 'Content-Type': 'application/json' };
    const folderName = remoteFolderName(remotePath);
    const fileName = remoteFileName(remotePath);
    onProgress?.('夸克网盘：定位同步目录…');
    const pdirFid = await quarkEnsureFolder(cookie, folderName);
    const md5 = md5Hex(gzBytes);
    const sha1 = await sha1Hex(gzBytes);
    const now = Date.now();
    const preRes = await cloudHttp('https://drive-pc.quark.cn/1/clouddrive/file/upload/pre?pr=ucpro&fr=pc', {
        method: 'POST',
        headers,
        body: JSON.stringify({
            ccp_hash_update: true,
            dir_name: '',
            file_name: fileName,
            format_type: 'application/gzip',
            l_created_at: now,
            l_updated_at: now,
            pdir_fid: pdirFid,
            size: gzBytes.length,
        }),
    });
    if (!preRes.ok) return { ok: false, message: `夸克预上传失败: HTTP ${preRes.status}` };
    const preJson = safeJsonParse<{ data?: { task_id: string; upload_id: string; bucket: string; obj_key: string; upload_url: string; callback?: unknown }; metadata?: { part_size?: number } }>(preRes.body);
    const d = preJson?.data;
    if (!d?.task_id) return { ok: false, message: '夸克预上传未返回 task_id' };

    const hashRes = await cloudHttp('https://drive-pc.quark.cn/1/clouddrive/file/update/hash?pr=ucpro&fr=pc', {
        method: 'POST',
        headers,
        body: JSON.stringify({ md5, sha1, task_id: d.task_id }),
    });
    if (hashRes.ok && hashRes.body.includes('"finish":true')) {
        return { ok: true, message: `夸克网盘秒传成功：/${folderName}/${fileName}` };
    }

    const partSize = preJson?.metadata?.part_size || 10 * 1024 * 1024;
    const totalParts = Math.max(1, Math.ceil(gzBytes.length / partSize));
    const ossHost = new URL(d.upload_url).host;
    const uploadHost = ossHost.toLowerCase().startsWith(`${d.bucket.toLowerCase()}.`) ? ossHost : `${d.bucket}.${ossHost}`;
    const etags: Array<{ part: number; etag: string }> = [];
    for (let i = 0; i < totalParts; i++) {
        onProgress?.(`夸克网盘：上传分片 ${i + 1}/${totalParts}…`);
        const partNumber = i + 1;
        const slice = gzBytes.subarray(i * partSize, Math.min((i + 1) * partSize, gzBytes.length));
        const authDate = new Date().toUTCString();
        const authMeta = `PUT\n\napplication/octet-stream\n${authDate}\nx-oss-date:${authDate}\nx-oss-user-agent:aliyun-sdk-js/6.6.1\n/${d.bucket}/${d.obj_key}?partNumber=${partNumber}&uploadId=${d.upload_id}`;
        const authRes = await cloudHttp('https://drive-pc.quark.cn/1/clouddrive/file/upload/auth?pr=ucpro&fr=pc', {
            method: 'POST',
            headers,
            body: JSON.stringify({ auth_info: '', auth_meta: authMeta, task_id: d.task_id }),
        });
        if (!authRes.ok) return { ok: false, message: `夸克分片 ${partNumber} 鉴权失败: HTTP ${authRes.status}` };
        const authJson = safeJsonParse<{ data?: { auth_key?: string } }>(authRes.body);
        const authKey = authJson?.data?.auth_key || '';
        const putRes = await cloudHttp(`https://${uploadHost}/${d.obj_key}?partNumber=${partNumber}&uploadId=${d.upload_id}`, {
            method: 'PUT',
            headers: {
                Authorization: authKey,
                'Content-Type': 'application/octet-stream',
                'x-oss-date': authDate,
                'x-oss-user-agent': 'aliyun-sdk-js/6.6.1',
            },
            bodyBase64: bytesToBase64(slice),
            timeoutMs: 180000,
        });
        if (!putRes.ok) return { ok: false, message: `夸克分片 ${partNumber} 上传失败: HTTP ${putRes.status}` };
        const rawEtag = (putRes.headers?.etag || '').trim();
        if (!rawEtag) return { ok: false, message: `夸克分片 ${partNumber} 未返回 ETag` };
        const quotedEtag = rawEtag.startsWith('"') && rawEtag.endsWith('"') ? rawEtag : `"${rawEtag.replace(/^"+|"+$/g, '')}"`;
        etags.push({ part: partNumber, etag: quotedEtag });
    }

    onProgress?.('夸克网盘：合并分片并完成上传…');
    const escXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const xml = `<CompleteMultipartUpload>${etags.map(x => `<Part><PartNumber>${x.part}</PartNumber><ETag>${escXml(x.etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
    const cbB64 = d.callback ? utf8ToBase64(JSON.stringify(d.callback)) : '';
    const cDate = new Date().toUTCString();
    const cbHeaderLine = cbB64 ? `x-oss-callback:${cbB64}\n` : '';
    const cMeta = `POST\n\napplication/xml\n${cDate}\n${cbHeaderLine}x-oss-date:${cDate}\n/${d.bucket}/${d.obj_key}?uploadId=${d.upload_id}`;
    const cAuthRes = await cloudHttp('https://drive-pc.quark.cn/1/clouddrive/file/upload/auth?pr=ucpro&fr=pc', {
        method: 'POST',
        headers,
        body: JSON.stringify({ auth_info: '', auth_meta: cMeta, task_id: d.task_id }),
    });
    if (!cAuthRes.ok) return { ok: false, message: `夸克合并鉴权失败: HTTP ${cAuthRes.status}` };
    const cAuthJson = safeJsonParse<{ data?: { auth_key?: string } }>(cAuthRes.body);
    const completeHeaders: Record<string, string> = {
        Authorization: cAuthJson?.data?.auth_key || '',
        'Content-Type': 'application/xml',
        'x-oss-date': cDate,
    };
    if (cbB64) completeHeaders['x-oss-callback'] = cbB64;
    const completeRes = await cloudHttp(`https://${uploadHost}/${d.obj_key}?uploadId=${d.upload_id}`, {
        method: 'POST',
        headers: completeHeaders,
        body: xml,
    });
    if (!completeRes.ok) return { ok: false, message: `夸克合并分片失败: HTTP ${completeRes.status}` };
    const finishRes = await cloudHttp('https://drive-pc.quark.cn/1/clouddrive/file/upload/finish?pr=ucpro&fr=pc', {
        method: 'POST',
        headers,
        body: JSON.stringify({ obj_key: d.obj_key, task_id: d.task_id }),
    });
    if (!finishRes.ok) return { ok: false, message: `夸克完成上传失败: HTTP ${finishRes.status}` };
    return { ok: true, message: `已上传至夸克网盘 /${folderName}/${fileName}（${Math.round(gzBytes.length / 1024)} KB）` };
}

async function downloadFromQuark(cookie: string, remotePath: string): Promise<{ ok: boolean; bytes?: Uint8Array; message: string }> {
    const headers = { Cookie: cookie, 'User-Agent': 'Mozilla/5.0', Referer: 'https://pan.quark.cn/', 'Content-Type': 'application/json' };
    const folderName = remoteFolderName(remotePath);
    const fileName = remoteFileName(remotePath);
    const pdirFid = await quarkEnsureFolder(cookie, folderName);
    const listRes = await cloudHttp(`https://drive-pc.quark.cn/1/clouddrive/file/sort?pr=ucpro&fr=pc&pdir_fid=${encodeURIComponent(pdirFid)}&_page=1&_size=100&_sort=updated_at:desc`, { method: 'GET', headers });
    if (!listRes.ok) return { ok: false, message: `夸克列目录失败: HTTP ${listRes.status}` };
    const listJson = safeJsonParse<{ data?: { list?: Array<{ fid: string; file_name: string; dir: boolean }> } }>(listRes.body);
    const hit = (listJson?.data?.list || []).find(f => !f.dir && f.file_name === fileName) || (listJson?.data?.list || []).find(f => !f.dir && f.file_name.includes('folia-sync'));
    if (!hit) return { ok: false, message: `夸克网盘 /${folderName} 未找到同步文件` };
    const dlMeta = await cloudHttp('https://drive-pc.quark.cn/1/clouddrive/file/download?pr=ucpro&fr=pc', {
        method: 'POST',
        headers,
        body: JSON.stringify({ fids: [hit.fid] }),
    });
    if (!dlMeta.ok) return { ok: false, message: `夸克获取下载地址失败: HTTP ${dlMeta.status}` };
    const metaJson = safeJsonParse<{ data?: Array<{ download_url?: string }> }>(dlMeta.body);
    const dlUrl = metaJson?.data?.[0]?.download_url;
    if (!dlUrl) return { ok: false, message: '夸克未返回下载地址' };
    const fileRes = await cloudHttp(dlUrl, {
        method: 'GET',
        headers: { Cookie: cookie, Referer: 'https://pan.quark.cn/', 'User-Agent': 'Mozilla/5.0' },
        responseType: 'base64',
        timeoutMs: 180000,
    });
    if (!fileRes.ok) return { ok: false, message: `夸克下载失败: HTTP ${fileRes.status} ${fileRes.error || ''}`.trim() };
    const quarkBytes = extractResponseBytes(fileRes);
    if (!quarkBytes) return { ok: false, message: '夸克下载响应为空' };
    return { ok: true, bytes: quarkBytes, message: '夸克网盘拉取成功' };
}

// ---- 115 开放平台 Bearer Token 真实上传 / 下载 ----
async function pan115EnsureFolder(token: string, folderName: string): Promise<string> {
    const auth = { Authorization: `Bearer ${token}` };
    const listRes = await cloudHttp('https://proapi.115.com/open/ufile/files?cid=0&limit=200', { method: 'GET', headers: auth });
    if (listRes.ok) {
        const j = safeJsonParse<{ data?: Array<{ fid?: string; fn?: string; fc?: string }> }>(listRes.body);
        const hit = (j?.data || []).find(x => x.fn === folderName && x.fc === '0');
        if (hit?.fid) return String(hit.fid);
    }
    const mkRes = await cloudHttp('https://proapi.115.com/open/folder/add', {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `pid=0&file_name=${encodeURIComponent(folderName)}`,
    });
    const mkJson = safeJsonParse<{ data?: { file_id?: string } }>(mkRes.body);
    return String(mkJson?.data?.file_id || '0');
}

async function uploadTo115(token: string, remotePath: string, gzBytes: Uint8Array, onProgress?: (msg: string) => void): Promise<{ ok: boolean; message: string }> {
    const folderName = remoteFolderName(remotePath);
    const fileName = remoteFileName(remotePath);
    onProgress?.('115 网盘：定位同步目录…');
    const cid = await pan115EnsureFolder(token, folderName);
    const fullSha1 = (await sha1Hex(gzBytes)).toUpperCase();
    const preSha1 = (await sha1Hex(gzBytes.subarray(0, Math.min(gzBytes.length, 128 * 1024)))).toUpperCase();
    const initRes = await cloudHttp('https://proapi.115.com/open/upload/init', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `file_name=${encodeURIComponent(fileName)}&file_size=${gzBytes.length}&target=U_1_${cid}&fileid=${fullSha1}&preid=${preSha1}`,
    });
    if (!initRes.ok) return { ok: false, message: `115 初始化上传失败: HTTP ${initRes.status}` };
    const initJson = safeJsonParse<{
        state?: boolean;
        message?: string;
        data?: { status?: number; bucket?: string; object?: string; callback?: { callback?: string; callback_var?: string } };
    }>(initRes.body);
    if (!initJson?.state) return { ok: false, message: initJson?.message || '115 初始化上传被拒绝' };
    if (initJson.data?.status === 2) {
        return { ok: true, message: `115 网盘秒传成功：/${folderName}/${fileName}` };
    }

    onProgress?.('115 网盘：获取 STS 并直传 OSS…');
    const tokRes = await cloudHttp('https://proapi.115.com/open/upload/get_token', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!tokRes.ok) return { ok: false, message: `115 获取上传凭证失败: HTTP ${tokRes.status}` };
    const tokJson = safeJsonParse<{ data?: { AccessKeyId: string; AccessKeySecret: string; SecurityToken: string; endpoint: string } }>(tokRes.body);
    const sts = tokJson?.data;
    const bucket = initJson.data?.bucket || '';
    const objectKey = initJson.data?.object || '';
    if (!sts?.AccessKeyId || !bucket || !objectKey) return { ok: false, message: '115 未返回完整 STS 上传凭证' };

    const epHost = sts.endpoint.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const targetHost = epHost.toLowerCase().startsWith(`${bucket.toLowerCase()}.`) ? epHost : `${bucket}.${epHost}`;
    const date = new Date().toUTCString();
    const cbB64 = initJson.data?.callback?.callback ? utf8ToBase64(initJson.data.callback.callback) : '';
    const cbVarB64 = initJson.data?.callback?.callback_var ? utf8ToBase64(initJson.data.callback.callback_var) : '';
    const ossHeaders: Record<string, string> = {
        'x-oss-security-token': sts.SecurityToken,
    };
    if (cbB64) ossHeaders['x-oss-callback'] = cbB64;
    if (cbVarB64) ossHeaders['x-oss-callback-var'] = cbVarB64;
    const canonHeaders = Object.keys(ossHeaders).sort().map(k => `${k}:${ossHeaders[k]}\n`).join('');
    const strToSign = `PUT\n\napplication/gzip\n${date}\n${canonHeaders}/${bucket}/${objectKey}`;
    const sig = await hmacSha1Base64(sts.AccessKeySecret, strToSign);
    const putRes = await cloudHttp(`https://${targetHost}/${objectKey}`, {
        method: 'PUT',
        headers: {
            ...ossHeaders,
            Date: date,
            'Content-Type': 'application/gzip',
            Authorization: `OSS ${sts.AccessKeyId}:${sig}`,
        },
        bodyBase64: bytesToBase64(gzBytes),
        timeoutMs: 180000,
    });
    if (!putRes.ok) return { ok: false, message: `115 OSS 上传失败: HTTP ${putRes.status}` };
    return { ok: true, message: `已上传至 115 网盘 /${folderName}/${fileName}（${Math.round(gzBytes.length / 1024)} KB）` };
}

async function downloadFrom115(token: string, remotePath: string): Promise<{ ok: boolean; bytes?: Uint8Array; message: string }> {
    const folderName = remoteFolderName(remotePath);
    const fileName = remoteFileName(remotePath);
    const cid = await pan115EnsureFolder(token, folderName);
    const listRes = await cloudHttp(`https://proapi.115.com/open/ufile/files?cid=${encodeURIComponent(cid)}&limit=200`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!listRes.ok) return { ok: false, message: `115 列目录失败: HTTP ${listRes.status}` };
    const j = safeJsonParse<{ data?: Array<{ fn?: string; pc?: string; fc?: string }> }>(listRes.body);
    const hit = (j?.data || []).find(x => x.fc !== '0' && x.fn === fileName) || (j?.data || []).find(x => x.fc !== '0' && String(x.fn || '').includes('folia-sync'));
    if (!hit?.pc) return { ok: false, message: `115 网盘 /${folderName} 未找到同步文件` };
    const dlMeta = await cloudHttp('https://proapi.115.com/open/ufile/downurl', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `pick_code=${encodeURIComponent(hit.pc)}`,
    });
    if (!dlMeta.ok) return { ok: false, message: `115 获取下载地址失败: HTTP ${dlMeta.status}` };
    const metaJson = safeJsonParse<{ data?: Record<string, { url?: { url?: string } }> }>(dlMeta.body);
    const firstKey = metaJson?.data ? Object.keys(metaJson.data)[0] : '';
    const dlUrl = firstKey ? metaJson?.data?.[firstKey]?.url?.url : '';
    if (!dlUrl) return { ok: false, message: '115 未返回下载地址' };
    const fileRes = await cloudHttp(dlUrl, { method: 'GET', responseType: 'base64', timeoutMs: 180000 });
    if (!fileRes.ok) return { ok: false, message: `115 下载失败: HTTP ${fileRes.status} ${fileRes.error || ''}`.trim() };
    const p115Bytes = extractResponseBytes(fileRes);
    if (!p115Bytes) return { ok: false, message: '115 下载响应为空' };
    return { ok: true, bytes: p115Bytes, message: '115 网盘拉取成功' };
}

export async function uploadCloudSync(
    cfg: CloudSyncConfig,
    snap: FoliaCloudSyncSnapshot,
    onProgress?: (msg: string) => void,
): Promise<{ ok: boolean; message: string; sizeBytes?: number }> {
    onProgress?.('正在 gzip 压缩全量快照…');
    const gzBytes = encodeSyncSnapshotGzip(snap);
    const kb = Math.round(gzBytes.length / 1024);

    if (cfg.provider === 'webdav') {
        if (!cfg.webdavUrl.trim()) return { ok: false, message: '请填写 WebDAV 地址' };
        const fullUrl = joinUrl(cfg.webdavUrl, cfg.remotePath);
        const headers: Record<string, string> = {};
        if (cfg.webdavUser) headers.Authorization = basicAuthHeader(cfg.webdavUser, cfg.webdavPass);
        onProgress?.('WebDAV：正在创建远端目录并上传…');
        await ensureWebDavDirs(cfg.webdavUrl, cfg.remotePath, headers);
        const putRes = await cloudHttp(fullUrl, {
            method: 'PUT',
            headers: { ...headers, 'Content-Type': 'application/gzip' },
            bodyBase64: bytesToBase64(gzBytes),
            timeoutMs: 180000,
        });
        if (putRes.ok || putRes.status === 201 || putRes.status === 204) {
            return { ok: true, sizeBytes: gzBytes.length, message: `已上传至 WebDAV（${kb} KB，${snap.stats?.modsTotal ?? snap.pureMods.length} 个模组）` };
        }
        return { ok: false, message: `WebDAV 上传失败: HTTP ${putRes.status} ${putRes.error || ''}`.trim() };
    }

    if (cfg.provider === 'huaweicloud-obs') {
        if (!cfg.obsEndpoint.trim() || !cfg.obsBucket.trim() || !cfg.obsAccessKey.trim() || !cfg.obsSecretKey.trim()) {
            return { ok: false, message: '请填写 OBS Endpoint、Bucket 与 AK/SK' };
        }
        onProgress?.('华为云 OBS：正在上传全量快照…');
        let obsTarget: { url: string; canonicalResource: string };
        try {
            obsTarget = buildObsUrl(cfg);
        } catch (err) {
            return { ok: false, message: `OBS 地址格式无效：${err instanceof Error ? err.message : String(err)}` };
        }
        const date = new Date().toUTCString();
        const ct = 'application/gzip';
        const obsAk = cfg.obsAccessKey.trim();
        const obsSk = cfg.obsSecretKey.trim();
        const sig = await hmacSha1Base64(obsSk, `PUT\n\n${ct}\n${date}\n${obsTarget.canonicalResource}`);
        const res = await cloudHttp(obsTarget.url, {
            method: 'PUT',
            headers: { Date: date, 'Content-Type': ct, Authorization: `OBS ${obsAk}:${sig}` },
            bodyBase64: bytesToBase64(gzBytes),
            timeoutMs: 180000,
        });
        if (res.ok) return { ok: true, sizeBytes: gzBytes.length, message: `已上传至华为云 OBS（${kb} KB）` };
        return { ok: false, message: `华为云 OBS 上传失败: HTTP ${res.status}` };
    }

    if (cfg.provider === 's3') {
        if (!cfg.s3Endpoint.trim() || !cfg.s3Bucket.trim() || !cfg.s3AccessKey.trim() || !cfg.s3SecretKey.trim()) {
            return { ok: false, message: '请填写 S3 Endpoint、Bucket、AK 与 SK' };
        }
        onProgress?.('S3 兼容存储：正在上传全量快照…');
        let res: HttpResult;
        try {
            res = await s3SignedRequest(cfg, 'PUT', cfg.remotePath, gzBytes, 'application/gzip');
        } catch (err) {
            return { ok: false, message: `S3 地址格式无效：${err instanceof Error ? err.message : String(err)}` };
        }
        if (res.ok) return { ok: true, sizeBytes: gzBytes.length, message: `已上传至 S3 兼容存储（${kb} KB）` };
        return { ok: false, message: `S3 上传失败: HTTP ${res.status} ${res.error || ''}`.trim() };
    }

    if (cfg.provider === 'lan') {
        onProgress?.('局域网快传：正在推送到平板端…');
        const host = cfg.lanHost.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
        if (!host) return { ok: false, message: '请先填写局域网平板 IP 与端口（例如 192.168.1.10:18923）' };
        const res = await cloudHttp(`http://${host}/folia-sync/push`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/gzip', 'X-Folia-Sync-Pin': cfg.lanPin.trim() },
            bodyBase64: bytesToBase64(gzBytes),
            timeoutMs: 120000,
        });
        if (res.ok) return { ok: true, sizeBytes: gzBytes.length, message: `已推送至平板端 ${host}（${kb} KB）` };
        return { ok: false, message: `局域网推送失败: HTTP ${res.status} ${res.error || ''}`.trim() };
    }

    if (cfg.provider === 'baidu') {
        if (!cfg.baiduAccessToken.trim()) return { ok: false, message: '请填写百度网盘 AccessToken' };
        return uploadToBaidu(cfg.baiduAccessToken.trim(), cfg.remotePath, gzBytes, onProgress);
    }

    if (cfg.provider === 'quark') {
        if (!cfg.quarkCookie.trim()) return { ok: false, message: '请填写夸克网盘 Cookie' };
        return uploadToQuark(cfg.quarkCookie.trim(), cfg.remotePath, gzBytes, onProgress);
    }

    // 115
    if (cfg.pan115Token.trim()) {
        return uploadTo115(cfg.pan115Token.trim(), cfg.remotePath, gzBytes, onProgress);
    }
    return { ok: false, message: '115 上传需要填写「开放平台 AccessToken」（或点快捷切换使用 Alist/OpenList WebDAV 挂载 115）' };
}

export async function downloadCloudSync(
    cfg: CloudSyncConfig,
    onProgress?: (msg: string) => void,
): Promise<{ ok: boolean; snapshot?: FoliaCloudSyncSnapshot; rawBytes?: Uint8Array; message: string }> {
    const parseBytes = (bytes: Uint8Array, okMsg: string) => {
        try {
            return { ok: true, snapshot: decodeSyncSnapshotAuto(bytes), rawBytes: bytes, message: okMsg };
        } catch (e) {
            return { ok: false, message: `同步快照解析失败：${e instanceof Error ? e.message : String(e)}` };
        }
    };

    if (cfg.provider === 'webdav') {
        if (!cfg.webdavUrl.trim()) return { ok: false, message: '请填写 WebDAV 地址' };
        onProgress?.('WebDAV：正在拉取全量快照…');
        const headers: Record<string, string> = {};
        if (cfg.webdavUser) headers.Authorization = basicAuthHeader(cfg.webdavUser, cfg.webdavPass);
        const tryPaths: string[] = [cfg.remotePath];
        const cleanBase = cfg.webdavUrl.trim().replace(/\/+$/, '');
        const cleanRemote = cfg.remotePath.trim();
        if (/\/FoliaSync$/i.test(cleanBase) && /^\/?FoliaSync\//i.test(cleanRemote)) {
            tryPaths.push(cleanRemote.replace(/^\/?FoliaSync/i, ''));
        }
        if (cleanRemote.endsWith('.gz')) {
            tryPaths.push('/FoliaSync/folia-sync.json');
            if (/\/FoliaSync$/i.test(cleanBase)) tryPaths.push('/folia-sync.json');
        }
        let res: HttpResult = { ok: false, status: 0, body: '', error: '未发起请求' };
        for (let i = 0; i < tryPaths.length; i++) {
            res = await cloudHttp(joinUrl(cfg.webdavUrl, tryPaths[i]), {
                method: 'GET',
                headers,
                responseType: 'base64',
                timeoutMs: 180000,
            });
            if (res.ok || res.status !== 404) break;
        }
        if (!res.ok) return { ok: false, message: `WebDAV 拉取失败: HTTP ${res.status} ${res.error || ''}`.trim() };
        const bytes = extractResponseBytes(res);
        if (!bytes) return { ok: false, message: 'WebDAV 返回空文件' };
        return parseBytes(bytes, 'WebDAV 拉取成功');
    }

    if (cfg.provider === 'huaweicloud-obs') {
        if (!cfg.obsEndpoint.trim() || !cfg.obsBucket.trim() || !cfg.obsAccessKey.trim() || !cfg.obsSecretKey.trim()) {
            return { ok: false, message: '请填写 OBS Endpoint、Bucket 与 AK/SK' };
        }
        onProgress?.('华为云 OBS：正在拉取全量快照…');
        let obsTarget: { url: string; canonicalResource: string };
        try {
            obsTarget = buildObsUrl(cfg);
        } catch (err) {
            return { ok: false, message: `OBS 地址格式无效：${err instanceof Error ? err.message : String(err)}` };
        }
        const date = new Date().toUTCString();
        const obsAk = cfg.obsAccessKey.trim();
        const obsSk = cfg.obsSecretKey.trim();
        const sig = await hmacSha1Base64(obsSk, `GET\n\n\n${date}\n${obsTarget.canonicalResource}`);
        let res = await cloudHttp(obsTarget.url, {
            method: 'GET',
            headers: { Date: date, Authorization: `OBS ${obsAk}:${sig}` },
            responseType: 'base64',
            timeoutMs: 180000,
        });
        if (res.status === 404 && cfg.remotePath.endsWith('.gz')) {
            const leg = buildObsUrl(cfg, '/FoliaSync/folia-sync.json');
            const sig2 = await hmacSha1Base64(obsSk, `GET\n\n\n${date}\n${leg.canonicalResource}`);
            res = await cloudHttp(leg.url, { method: 'GET', headers: { Date: date, Authorization: `OBS ${obsAk}:${sig2}` }, responseType: 'base64', timeoutMs: 180000 });
        }
        if (!res.ok) return { ok: false, message: `华为云 OBS 拉取失败: HTTP ${res.status} ${res.error || ''}`.trim() };
        const obsBytes = extractResponseBytes(res);
        if (!obsBytes) return { ok: false, message: '华为云 OBS 返回空文件' };
        return parseBytes(obsBytes, '华为云 OBS 拉取成功');
    }

    if (cfg.provider === 's3') {
        if (!cfg.s3Endpoint.trim() || !cfg.s3Bucket.trim() || !cfg.s3AccessKey.trim() || !cfg.s3SecretKey.trim()) {
            return { ok: false, message: '请填写 S3 Endpoint、Bucket、AK 与 SK' };
        }
        onProgress?.('S3 兼容存储：正在拉取全量快照…');
        let res: HttpResult;
        try {
            res = await s3SignedRequest(cfg, 'GET', cfg.remotePath, undefined, undefined, 'base64');
        } catch (err) {
            return { ok: false, message: `S3 地址格式无效：${err instanceof Error ? err.message : String(err)}` };
        }
        if (!res.ok) return { ok: false, message: `S3 拉取失败: HTTP ${res.status} ${res.error || ''}`.trim() };
        const s3Bytes = extractResponseBytes(res);
        if (!s3Bytes) return { ok: false, message: 'S3 返回空文件' };
        return parseBytes(s3Bytes, 'S3 拉取成功');
    }

    if (cfg.provider === 'lan') {
        onProgress?.('局域网快传：正在从平板拉取…');
        const host = cfg.lanHost.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
        if (!host) return { ok: false, message: '请先填写局域网平板 IP 与端口（例如 192.168.1.10:18923）' };
        const res = await cloudHttp(`http://${host}/folia-sync/pull`, {
            method: 'GET',
            headers: { 'X-Folia-Sync-Pin': cfg.lanPin.trim(), 'X-Folia-Sync-Gzip': '1' },
            responseType: 'base64',
            timeoutMs: 120000,
        });
        if (!res.ok) return { ok: false, message: `从平板拉取失败: HTTP ${res.status} ${res.error || ''}`.trim() };
        const bytes = extractResponseBytes(res);
        if (!bytes) return { ok: false, message: '平板返回空响应' };
        if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
            return parseBytes(bytes, '从平板拉取成功');
        }
        try {
            const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { ok?: boolean; snapshot?: FoliaCloudSyncSnapshot; error?: string };
            if (parsed.snapshot) return { ok: true, snapshot: parsed.snapshot, message: '从平板拉取成功' };
            return { ok: false, message: parsed.error || '平板返回空快照' };
        } catch {
            return parseBytes(bytes, '从平板拉取成功');
        }
    }

    if (cfg.provider === 'baidu') {
        if (!cfg.baiduAccessToken.trim()) return { ok: false, message: '请填写百度网盘 AccessToken' };
        onProgress?.('百度网盘：正在下载全量快照…');
        const dl = await downloadFromBaidu(cfg.baiduAccessToken.trim(), cfg.remotePath);
        if (!dl.ok || !dl.bytes) return { ok: false, message: dl.message };
        return parseBytes(dl.bytes, dl.message);
    }

    if (cfg.provider === 'quark') {
        if (!cfg.quarkCookie.trim()) return { ok: false, message: '请填写夸克网盘 Cookie' };
        onProgress?.('夸克网盘：正在下载全量快照…');
        const dl = await downloadFromQuark(cfg.quarkCookie.trim(), cfg.remotePath);
        if (!dl.ok || !dl.bytes) return { ok: false, message: dl.message };
        return parseBytes(dl.bytes, dl.message);
    }

    if (cfg.pan115Token.trim()) {
        onProgress?.('115 网盘：正在下载全量快照…');
        const dl = await downloadFrom115(cfg.pan115Token.trim(), cfg.remotePath);
        if (!dl.ok || !dl.bytes) return { ok: false, message: dl.message };
        return parseBytes(dl.bytes, dl.message);
    }
    return { ok: false, message: '115 拉取需要填写「开放平台 AccessToken」（或改用 Alist/OpenList WebDAV 挂载 115）' };
}
