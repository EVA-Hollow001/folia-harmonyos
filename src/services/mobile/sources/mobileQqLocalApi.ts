// src/services/mobile/sources/mobileQqLocalApi.ts
// 鸿蒙手机版内置免后端 QQ 音乐协议引擎
// 通过原生 foliaMobile.httpFetch 直连 ssl.ptlogin2.qq.com / u.y.qq.com / c.y.qq.com
// 向 sources/qq/core 暴露与 qq-music-api 兼容的 REST 响应，实现手机端零外部服务器扫码登录与播歌。

import {
    clearDomainCookies,
    getCookieHeader,
    getCookieValue,
    ingestSetCookies,
    setManualCookie,
} from './mobileCookieJar';

export const MOBILE_QQ_INTERNAL_ORIGIN = 'https://folia-mobile-qq.internal';
const QQ_COOKIE_DOMAIN = 'qq.com';
const QQ_LOGIN_DOMAIN = 'ptlogin2.qq.com';
const MUSICU_URL = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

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
}

const getBridge = (): MobileBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: MobileBridge }).foliaMobile
        : undefined
);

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

function hash33(str: string): number {
    let e = 0;
    for (let i = 0; i < str.length; i += 1) {
        e += (e << 5) + str.charCodeAt(i);
    }
    return 2147483647 & e;
}

function getUinNumber(): string {
    const raw = getCookieValue(QQ_COOKIE_DOMAIN, 'uin') || getCookieValue(QQ_COOKIE_DOMAIN, 'p_uin') || '';
    return raw.replace(/^[oO]+/, '').replace(/\D+/g, '') || '0';
}

function getGtk(): number {
    const skey = getCookieValue(QQ_COOKIE_DOMAIN, 'qqmusic_key')
        || getCookieValue(QQ_COOKIE_DOMAIN, 'qm_keyst')
        || getCookieValue(QQ_COOKIE_DOMAIN, 'p_skey')
        || '';
    let hash = 5381;
    for (let i = 0; i < skey.length; i += 1) {
        hash += (hash << 5) + skey.charCodeAt(i);
    }
    return hash & 0x7fffffff;
}

async function callMusicu(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cookie = getCookieHeader(QQ_COOKIE_DOMAIN);
    const uin = getUinNumber();
    const gTk = getGtk();
    const body = JSON.stringify({
        comm: {
            ct: 24,
            cv: 0,
            uin: Number(uin) || 0,
            format: 'json',
            inCharset: 'utf-8',
            outCharset: 'utf-8',
            g_tk: gTk,
            platform: 'yqq.json',
        },
        ...payload,
    });
    const resp = await nativeFetch(`${MUSICU_URL}?g_tk=${gTk}&format=json`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json;charset=UTF-8',
            Referer: 'https://y.qq.com/',
            Origin: 'https://y.qq.com',
            ...(cookie ? { Cookie: cookie } : {}),
        },
        body,
        cookieDomain: QQ_COOKIE_DOMAIN,
    });
    return JSON.parse(resp.body || '{}') as Record<string, unknown>;
}

const qrSessions = new Map<string, { qrsig: string; createdAt: number }>();

async function handleQrCreate(key: string): Promise<Record<string, unknown>> {
    const t = Math.random();
    const url = `https://ssl.ptlogin2.qq.com/ptqrshow?appid=716027609&e=2&l=M&s=4&d=72&v=4&t=${t}&daid=383&pt_3rd_aid=100497308`;
    const resp = await nativeFetch(url, {
        responseType: 'base64',
        headers: { Referer: 'https://xui.ptlogin2.qq.com/' },
        cookieDomain: QQ_LOGIN_DOMAIN,
    });
    let qrsig = '';
    for (const sc of resp.setCookies ?? []) {
        const m = /qrsig=([^;\s]+)/i.exec(sc);
        if (m) {
            qrsig = m[1];
            break;
        }
    }
    if (!qrsig) qrsig = getCookieValue(QQ_LOGIN_DOMAIN, 'qrsig');
    qrSessions.set(key, { qrsig, createdAt: Date.now() });
    const qrimg = resp.body ? `data:image/png;base64,${resp.body}` : '';
    return {
        code: 200,
        data: {
            qrurl: url,
            qrimg,
            qrsig,
        },
    };
}

async function handleQrCheck(key: string): Promise<Record<string, unknown>> {
    const sess = qrSessions.get(key);
    const qrsig = sess?.qrsig || getCookieValue(QQ_LOGIN_DOMAIN, 'qrsig');
    if (!qrsig) {
        return { code: 800, message: '二维码已失效' };
    }
    const token = hash33(qrsig);
    const checkUrl = `https://ssl.ptlogin2.qq.com/ptqrlogin?u1=https%3A%2F%2Fgraph.qq.com%2Foauth2.0%2Flogin_jump&ptqrtoken=${token}&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052&action=0-0-${Date.now()}&js_ver=23121414&js_type=1&login_sig=&pt_uistyle=40&aid=716027609&daid=383&pt_3rd_aid=100497308`;
    const resp = await nativeFetch(checkUrl, {
        headers: {
            Referer: 'https://xui.ptlogin2.qq.com/',
            Cookie: `qrsig=${qrsig}`,
        },
        cookieDomain: QQ_LOGIN_DOMAIN,
    });
    const text = resp.body || '';
    const m = /ptuiCB\(([^)]+)\)/.exec(text);
    if (!m) return { code: 801, message: '等待扫码' };
    const args = m[1].split(',').map(s => s.trim().replace(/^'|'$/g, ''));
    const statusCode = args[0];
    const jumpUrl = args[2] || '';
    const statusMsg = args[4] || '';
    if (statusCode === '66') return { code: 801, message: statusMsg || '二维码未失效，请扫码' };
    if (statusCode === '67') return { code: 802, message: statusMsg || '已扫码，请在手机 QQ 确认' };
    if (statusCode === '65') return { code: 800, message: statusMsg || '二维码已失效' };
    if (statusCode === '0') {
        if (jumpUrl) {
            await nativeFetch(jumpUrl, {
                followRedirects: false,
                headers: { Referer: 'https://xui.ptlogin2.qq.com/' },
                cookieDomain: QQ_COOKIE_DOMAIN,
            });
        }
        if (resp.setCookies?.length) ingestSetCookies(QQ_COOKIE_DOMAIN, resp.setCookies);
        const cookieStr = getCookieHeader(QQ_COOKIE_DOMAIN);
        const uin = getUinNumber();
        qrSessions.delete(key);
        return {
            code: 803,
            message: '授权登录成功',
            cookie: cookieStr || `qqmusic_session=local_${Date.now()}`,
            uin,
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

async function handleMusicPlay(songmid: string, quality: string): Promise<Record<string, unknown>> {
    const uin = getUinNumber();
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
    for (const c of candidates) {
        const filename = `${c.prefix}${songmid}${songmid}.${c.ext}`;
        const raw = await callMusicu({
            req_0: {
                module: 'music.vkey.GetVkeyServer',
                method: 'CgiGetVkey',
                param: {
                    guid,
                    songmid: [songmid],
                    songtype: [0],
                    uin,
                    loginflag: uin !== '0' ? 1 : 0,
                    platform: '20',
                    filename: [filename],
                },
            },
        });
        const data = (raw.req_0 as Record<string, unknown> | undefined)?.data as Record<string, unknown> | undefined;
        const list = Array.isArray(data?.midurlinfo) ? data.midurlinfo as Array<Record<string, unknown>> : [];
        const purl = String(list[0]?.purl || '');
        if (purl) {
            const sips = Array.isArray(data?.sip) ? data.sip as string[] : ['https://ws.stream.qqmusic.qq.com/'];
            const domain = sips[0] || 'https://ws.stream.qqmusic.qq.com/';
            const playUrl = `${domain.replace(/\/+$/, '')}/${purl.replace(/^\/+/, '')}`;
            return {
                data: {
                    playUrl: {
                        [songmid]: {
                            url: playUrl,
                            quality: c.key,
                        },
                    },
                },
            };
        }
    }
    return { data: { playUrl: {} } };
}

async function handleSearch(query: string, page: number, limit: number): Promise<Record<string, unknown>> {
    const raw = await callMusicu({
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
    });
    const body = ((raw.req_0 as Record<string, unknown> | undefined)?.data as Record<string, unknown> | undefined)?.body as Record<string, unknown> | undefined;
    const songBlock = (body?.song as Record<string, unknown> | undefined) ?? {};
    const list = Array.isArray(songBlock.list) ? songBlock.list as Array<Record<string, unknown>> : [];
    const total = Number((body?.meta as Record<string, unknown> | undefined)?.sum ?? songBlock.totalnum ?? list.length);
    const mapped = list.map(formatSongItem);
    return {
        items: mapped,
        total,
        more: page * limit < total,
        data: {
            song: {
                list: mapped,
                totalnum: total,
                curpage: page,
            },
            list: mapped,
            total,
        },
    };
}

function jsonResponse(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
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
}

export function hasMobileQqCookie(): boolean {
    return Boolean(getCookieValue(QQ_COOKIE_DOMAIN, 'qqmusic_key') || getCookieValue(QQ_COOKIE_DOMAIN, 'qm_keyst') || getCookieHeader(QQ_COOKIE_DOMAIN));
}

export async function handleMobileQqInternalRequest(urlStr: string): Promise<Response> {
    try {
        const u = new URL(urlStr);
        const path = u.pathname;
        const sp = u.searchParams;

        if (path === '/login/channels') {
            return jsonResponse({ data: { channels: ['qq'], qr: true, cookie: true, mobileBuiltin: true } });
        }
        if (path === '/login/qr/key') {
            return jsonResponse({ data: { unikey: `qq_qr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` } });
        }
        if (path === '/login/qr/create') {
            const key = sp.get('key') || `qq_qr_${Date.now()}`;
            return jsonResponse(await handleQrCreate(key));
        }
        if (path === '/login/qr/check') {
            const key = sp.get('key') || '';
            return jsonResponse(await handleQrCheck(key));
        }
        if (path === '/login/qr/cancel') {
            const key = sp.get('key') || '';
            qrSessions.delete(key);
            return jsonResponse({ code: 200 });
        }
        if (path === '/logout') {
            clearDomainCookies(QQ_COOKIE_DOMAIN);
            clearDomainCookies(QQ_LOGIN_DOMAIN);
            return jsonResponse({ code: 200 });
        }
        if (path === '/login/status') {
            const cookie = getCookieHeader(QQ_COOKIE_DOMAIN);
            const uin = getUinNumber();
            if (!cookie || uin === '0') {
                return jsonResponse({ data: { profile: null } });
            }
            const info = await nativeFetch(`https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?format=json&cid=205360838&userid=${uin}`, {
                headers: { Referer: 'https://y.qq.com/', Cookie: cookie },
            });
            const parsed = JSON.parse(info.body || '{}') as { data?: { creator?: { nick?: string; headpic?: string } } };
            const creator = parsed.data?.creator;
            return jsonResponse({
                data: {
                    profile: {
                        userId: uin,
                        uin,
                        nickname: creator?.nick || `QQ用户 ${uin}`,
                        avatarUrl: creator?.headpic || '',
                    },
                },
            });
        }
        if (path === '/search') {
            const q = sp.get('keywords') || sp.get('key') || sp.get('query') || '';
            const page = Number(sp.get('pageNo') || sp.get('page') || 1) || 1;
            const limit = Number(sp.get('pageSize') || sp.get('limit') || 30) || 30;
            return jsonResponse(await handleSearch(q, page, limit));
        }
        if (path.startsWith('/getMusicPlay/')) {
            const songmid = decodeURIComponent(path.slice('/getMusicPlay/'.length));
            const quality = sp.get('quality') || 'flac';
            return jsonResponse(await handleMusicPlay(songmid, quality));
        }
        if (path.startsWith('/getSongListDetail/')) {
            const disstid = decodeURIComponent(path.slice('/getSongListDetail/'.length));
            const resp = await nativeFetch(`https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&disstid=${encodeURIComponent(disstid)}&format=json`, {
                headers: { Referer: 'https://y.qq.com/', Cookie: getCookieHeader(QQ_COOKIE_DOMAIN) },
            });
            return jsonResponse({ response: JSON.parse(resp.body || '{}') });
        }
        if (path === '/user/playlist') {
            const uin = sp.get('uin') || getUinNumber();
            const resp = await nativeFetch(`https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?format=json&cid=205360838&userid=${encodeURIComponent(uin)}`, {
                headers: { Referer: 'https://y.qq.com/', Cookie: getCookieHeader(QQ_COOKIE_DOMAIN) },
            });
            const parsed = JSON.parse(resp.body || '{}') as { data?: { mydiss?: { list?: unknown[] } } };
            const plist = parsed.data?.mydiss?.list ?? [];
            return jsonResponse({ playlist: plist, total: plist.length, more: false, data: { list: plist } });
        }
        if (path === '/recommend/toplists') {
            const raw = await callMusicu({
                req_0: {
                    module: 'musicToplist.ToplistInfoServer',
                    method: 'GetAll',
                    param: {},
                },
            });
            return jsonResponse({ data: (raw.req_0 as Record<string, unknown> | undefined)?.data ?? {} });
        }
        if (path === '/recommend/toplist') {
            const topId = Number(sp.get('id') || sp.get('topId') || 26);
            const raw = await callMusicu({
                req_0: {
                    module: 'musicToplist.ToplistInfoServer',
                    method: 'GetDetail',
                    param: { topid: topId, offset: 0, num: 100, period: '' },
                },
            });
            return jsonResponse({ data: (raw.req_0 as Record<string, unknown> | undefined)?.data ?? {} });
        }
        return jsonResponse({ message: `mobile-qq route ${path} not implemented` }, 404);
    } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
}
