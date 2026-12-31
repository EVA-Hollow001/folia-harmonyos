// src/services/mobile/modRpc/mvRpc.ts
// 鸿蒙移动端 MV 模组（bili-mv-window / kugou-mv-cinema）RPC 后端：通过原生 httpFetch 直连 B站 / 酷狗公开接口

interface HttpBridge {
    httpFetch?: (req: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        timeoutMs?: number;
    }) => Promise<{ ok: boolean; status: number; body: string; error?: string }>;
}

const getBridge = (): HttpBridge | undefined => (
    typeof window !== 'undefined'
        ? (window as unknown as { foliaMobile?: HttpBridge }).foliaMobile
        : undefined
);

const BILI_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Linux; HarmonyOS) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    Referer: 'https://www.bilibili.com/',
};

function stripHtml(text: string): string {
    return String(text || '').replace(/<[^>]+>/g, '').trim();
}

async function fetchJson<T>(url: string, headers: Record<string, string> = BILI_HEADERS): Promise<T | null> {
    const api = getBridge();
    if (!api?.httpFetch) return null;
    try {
        const res = await api.httpFetch({ url, method: 'GET', headers, timeoutMs: 12000 });
        if (!res.ok || !res.body) return null;
        return JSON.parse(res.body) as T;
    } catch {
        return null;
    }
}

async function searchBiliCandidates(keyword: string) {
    const q = encodeURIComponent(`${keyword} MV`.trim());
    const data = await fetchJson<{
        data?: {
            result?: Array<{
                bvid?: string;
                aid?: number;
                title?: string;
                author?: string;
                pic?: string;
                duration?: string;
                play?: number;
            }>;
        };
    }>(`https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${q}&page=1&page_size=12`);
    const list = data?.data?.result || [];
    return list
        .filter((it) => it && it.bvid)
        .map((it) => ({
            bvid: String(it.bvid || ''),
            aid: Number(it.aid || 0),
            title: stripHtml(String(it.title || '')),
            author: String(it.author || ''),
            pic: it.pic ? (String(it.pic).startsWith('//') ? `https:${it.pic}` : String(it.pic)) : '',
            cover: it.pic ? (String(it.pic).startsWith('//') ? `https:${it.pic}` : String(it.pic)) : '',
            durationText: String(it.duration || ''),
            play: Number(it.play || 0),
        }));
}

async function resolveBiliPlayUrl(bvid: string) {
    const view = await fetchJson<{ data?: { bvid?: string; title?: string; cid?: number; pic?: string; owner?: { name?: string }; duration?: number } }>(
        `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`
    );
    const cid = view?.data?.cid;
    if (!cid) return null;
    const play = await fetchJson<{
        data?: {
            durl?: Array<{ url?: string; size?: number }>;
            dash?: { video?: Array<{ baseUrl?: string; base_url?: string; id?: number; mimeType?: string }> };
        };
    }>(`https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=64&fnval=1&platform=html5&high_quality=1`);
    const durl = play?.data?.durl?.[0]?.url || '';
    const dashVideo = play?.data?.dash?.video?.[0]?.baseUrl || play?.data?.dash?.video?.[0]?.base_url || '';
    const videoUrl = durl || dashVideo;
    if (!videoUrl) return null;
    return {
        ok: true,
        bvid,
        cid,
        title: view.data?.title || bvid,
        author: view.data?.owner?.name || '',
        cover: view.data?.pic || '',
        duration: view.data?.duration || 0,
        url: videoUrl,
        videoUrl,
        headers: BILI_HEADERS,
    };
}

export async function handleBiliMvRpc(name: string, args: unknown[]): Promise<unknown> {
    if (name === 'ping') return { ok: true };
    if (name === 'biliStatus' || name === 'refreshSession') {
        return { loggedIn: false, mid: 0, uname: '', vip: false, qualityLimit: '720p' };
    }
    if (name === 'cacheStats') return { count: 0, bytes: 0, maxBytes: 0, dir: 'mobile' };
    if (name === 'clearCache' || name === 'removeCache' || name === 'signOut') return { ok: true, removed: 0 };
    if (name === 'mvPreview') {
        const req = (args[0] && typeof args[0] === 'object') ? (args[0] as { query?: string; title?: string; artist?: string }) : {};
        const kw = String(req.query || `${req.title || ''} ${req.artist || ''}`).trim();
        const hits = kw ? await searchBiliCandidates(kw) : [];
        const hit = hits[0];
        return {
            ok: true,
            cover: hit?.cover || '',
            bvid: hit?.bvid || '',
            title: hit?.title || '',
            durationText: hit?.durationText || '',
        };
    }
    if (name === 'qrGenerate' || name === 'qrPoll') {
        return { ok: false, error: '移动端 MV 暂支持免登录 B站 HTML5 播放，无需扫码' };
    }
    if (name === 'searchCandidates') {
        const req = (args[0] && typeof args[0] === 'object') ? (args[0] as { query?: string; title?: string; artist?: string }) : {};
        const kw = String(req.query || `${req.title || ''} ${req.artist || ''}`).trim();
        const items = kw ? await searchBiliCandidates(kw) : [];
        return { ok: true, candidates: items, items };
    }
    if (name === 'resolveMv') {
        const req = (args[0] && typeof args[0] === 'object') ? (args[0] as { bvid?: string; title?: string; artist?: string; query?: string }) : {};
        let bvid = String(req.bvid || '').trim();
        if (!bvid) {
            const kw = String(req.query || `${req.title || ''} ${req.artist || ''}`).trim();
            const hits = kw ? await searchBiliCandidates(kw) : [];
            bvid = hits[0]?.bvid || '';
        }
        if (!bvid) return { ok: false, error: '未找到匹配的 B站 MV' };
        return (await resolveBiliPlayUrl(bvid)) ?? { ok: false, error: '无法解析 B站视频流' };
    }
    return { ok: false, error: `unsupported on mobile: ${name}` };
}

export async function handleKugouMvRpc(name: string, args: unknown[]): Promise<unknown> {
    if (name === 'qqLoginStatus' || name === 'biliLoginStatus') {
        return { loggedIn: false, nickname: '', vip: false };
    }
    if (name === 'qqLogout' || name === 'biliLogout') return { ok: true };
    if (name === 'qqLoginStart' || name === 'biliLoginStart') {
        return { ok: false, error: '移动端 MV 影院支持免登录直搜 B站/酷狗公开 MV' };
    }
    if (name === 'searchMv' || name === 'resolveBySong' || name === 'resolveByKey' || name === 'resolveByHash') {
        const req = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        const kw = String(req.keyword || req.query || `${req.title || req.name || ''} ${req.artist || ''}`).trim();
        const hits = kw ? await searchBiliCandidates(kw) : [];
        if (name === 'searchMv') return { ok: true, items: hits };
        const first = hits[0];
        if (!first?.bvid) return { ok: false, error: '未找到可播放 MV' };
        const resolved = await resolveBiliPlayUrl(first.bvid);
        return resolved ? { ...resolved, source: 'bilibili', candidates: hits } : { ok: false, error: 'MV 视频流解析失败' };
    }
    if (name === 'mvCovers') return {};
    if (name === 'biliStat' || name === 'biliOnline') return { ok: true, count: 0 };
    if (name === 'biliDanmaku') return [];
    if (name === 'biliLike' || name === 'biliCoin' || name === 'biliFav' || name === 'biliTriple' || name === 'biliSendDanmaku') {
        return { ok: false, error: '移动端免登录模式暂不支持互动操作' };
    }
    return { ok: false, error: `unsupported on mobile: ${name}` };
}
