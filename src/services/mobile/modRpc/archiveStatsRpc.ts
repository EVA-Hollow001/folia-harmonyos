// src/services/mobile/modRpc/archiveStatsRpc.ts
// 鸿蒙移动端数据/统计/档案/AI推荐类 Mod RPC 后端（持久化在 vault/localStorage）

import { makeId, readModState, writeModState } from './rpcBus';
import { mobileGetSettings } from '../harmonyMobileHost';

function triggerDownloadText(filename: string, content: string, mime = 'application/json;charset=utf-8'): void {
    try {
        const blob = new Blob([content], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
        // ignore
    }
}

export async function handleDaily30Rpc(name: string, args: unknown[]): Promise<unknown> {
    const modId = 'daily-30';
    const days = await readModState<Record<string, Record<string, unknown>>>(modId, '__mobile_days_v1', {});
    if (name === 'archive.list') {
        return Object.values(days)
            .map((d) => ({
                platform: d.platform,
                date: d.date,
                count: Array.isArray(d.songs) ? d.songs.length : 0,
                savedAt: d.savedAt || 0,
            }))
            .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    }
    if (name === 'archive.get') {
        const key = `${String(args[0] || '')}:${String(args[1] || '')}`;
        return days[key] ?? null;
    }
    if (name === 'archive.save') {
        const day = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : null;
        if (!day || !day.platform || !day.date) return null;
        const key = `${String(day.platform)}:${String(day.date)}`;
        days[key] = { ...day, savedAt: Date.now() };
        await writeModState(modId, '__mobile_days_v1', days);
        return days[key];
    }
    if (name === 'archive.delete') {
        const key = `${String(args[0] || '')}:${String(args[1] || '')}`;
        const existed = key in days;
        delete days[key];
        await writeModState(modId, '__mobile_days_v1', days);
        return { deleted: existed };
    }
    if (name === 'archive.search') {
        const q = String(args[0] || '').trim().toLowerCase();
        const results: Array<Record<string, unknown>> = [];
        for (const day of Object.values(days)) {
            const songs = Array.isArray(day.songs) ? (day.songs as Array<Record<string, unknown>>) : [];
            for (const s of songs) {
                const hay = `${s.name || ''} ${s.artist || ''} ${s.album || ''}`.toLowerCase();
                if (!q || hay.includes(q)) {
                    results.push({ ...s, date: day.date, platform: day.platform });
                }
            }
        }
        return results.slice(0, 200);
    }
    if (name === 'archive.export') {
        const json = JSON.stringify({ format: 'daily-30', exportedAt: new Date().toISOString(), days: Object.values(days) }, null, 2);
        triggerDownloadText(`daily-30-backup-${new Date().toISOString().slice(0, 10)}.json`, json);
        return { ok: true, count: Object.keys(days).length };
    }
    return null;
}

interface ArchiveRecord {
    id: string;
    revision: number;
    closed: boolean;
    startedAt: number;
    endedAt: number;
    duration: number;
    song: { id: string | null; title: string; artist: string; album: string | null; source: string | null };
    segments: Array<{ start: number; end: number; seconds: number; offset: number }>;
}

const neteaseArchiveState = {
    config: { endpoint: 'Folium platform.raw', accountKey: '', mappings: {} as Record<string, unknown> },
    loggedIn: false,
    nickname: '',
    ranks: {} as Record<string, unknown>,
    reports: {} as Record<string, unknown>,
};

function recordSeconds(rec: ArchiveRecord): number {
    return (rec.segments || []).reduce((sum, s) => sum + (Number(s?.seconds) || 0), 0);
}

export async function handleListeningArchiveRpc(name: string, args: unknown[]): Promise<unknown> {
    const modId = 'listening-archive';
    if (name === 'netease.state') return structuredClone(neteaseArchiveState);
    if (name === 'netease.invalidate') {
        neteaseArchiveState.loggedIn = false;
        neteaseArchiveState.ranks = {};
        neteaseArchiveState.reports = {};
        return structuredClone(neteaseArchiveState);
    }
    if (name === 'netease.configure' || name === 'netease.account' || name === 'netease.rank' || name === 'netease.report') {
        return structuredClone(neteaseArchiveState);
    }

    const records = await readModState<Record<string, ArchiveRecord>>(modId, '__mobile_records_v1', {});
    const artworks = await readModState<Record<string, { url: string }>>(modId, '__mobile_artworks_v1', {});
    const settings = await readModState<{ lowPerformance: boolean }>(modId, '__mobile_settings_v1', { lowPerformance: true });

    if (name === 'archive.settings') {
        const patch = (args[0] && typeof args[0] === 'object') ? (args[0] as { lowPerformance?: boolean }) : null;
        if (patch && typeof patch.lowPerformance === 'boolean') {
            settings.lowPerformance = patch.lowPerformance;
            await writeModState(modId, '__mobile_settings_v1', settings);
        }
        return settings;
    }
    if (name === 'archive.artworks') {
        const keys = Array.isArray(args[0]) ? args[0].map(String) : [];
        const out: Record<string, { url: string }> = {};
        for (const k of keys) {
            if (artworks[k]) out[k] = artworks[k];
        }
        return out;
    }
    if (name === 'archive.artwork.save') {
        const k = String(args[0] || '');
        const url = String(args[1] || '');
        if (k && url.length <= 256 * 1024) {
            artworks[k] = { url };
            await writeModState(modId, '__mobile_artworks_v1', artworks);
        }
        return null;
    }
    if (name === 'archive.record') {
        const rec = args[0] as ArchiveRecord | null;
        if (!rec || !rec.id) return { accepted: false, revision: 0 };
        const prev = records[rec.id];
        if (prev && (rec.revision <= prev.revision || prev.closed)) {
            return { accepted: false, revision: prev.revision };
        }
        records[rec.id] = rec;
        await writeModState(modId, '__mobile_records_v1', records);
        return { accepted: true, revision: rec.revision };
    }
    if (name === 'archive.records') {
        const q = (args[0] && typeof args[0] === 'object') ? (args[0] as { start?: number; end?: number }) : {};
        const start = Number(q.start) || 0;
        const end = Number(q.end) || Date.now() + 86400000;
        return Object.values(records).filter((r) => r.startedAt >= start && r.startedAt <= end && recordSeconds(r) > 0);
    }
    if (name === 'archive.songs') {
        const list = Array.isArray(args[0]) ? new Set(args[0].map(String)) : new Set<string>();
        const out: Record<string, ArchiveRecord['song']> = {};
        for (const r of Object.values(records)) {
            const k = JSON.stringify([r.song.title.trim().toLowerCase(), [r.song.artist.trim().toLowerCase()]]);
            if (list.has(k)) out[k] = r.song;
        }
        return out;
    }
    if (name === 'archive.query') {
        const q = (args[0] && typeof args[0] === 'object') ? (args[0] as { start?: number; end?: number }) : {};
        const start = Number(q.start) || 0;
        const end = Number(q.end) || Date.now() + 86400000;
        const filtered = Object.values(records).filter((r) => r.startedAt >= start && r.startedAt <= end && recordSeconds(r) > 0);
        let totalSeconds = 0;
        const bySong = new Map<string, { title: string; artist: string; album: string; source: string; seconds: number; plays: number }>();
        const byArtist = new Map<string, { name: string; seconds: number; plays: number }>();
        const byHour = new Array<number>(24).fill(0);
        const byWeekday = new Array<number>(7).fill(0);
        const byDay: Record<string, number> = {};
        for (const r of filtered) {
            const sec = recordSeconds(r);
            totalSeconds += sec;
            const sk = `${r.song.title}::${r.song.artist}`;
            const curS = bySong.get(sk) || { title: r.song.title, artist: r.song.artist, album: r.song.album || '', source: r.song.source || '', seconds: 0, plays: 0 };
            curS.seconds += sec;
            curS.plays += 1;
            bySong.set(sk, curS);
            const ak = r.song.artist || '未知歌手';
            const curA = byArtist.get(ak) || { name: ak, seconds: 0, plays: 0 };
            curA.seconds += sec;
            curA.plays += 1;
            byArtist.set(ak, curA);
            const dt = new Date(r.startedAt);
            byHour[dt.getHours()] += sec;
            byWeekday[dt.getDay()] += sec;
            const dayKey = dt.toISOString().slice(0, 10);
            byDay[dayKey] = (byDay[dayKey] || 0) + sec;
        }
        return {
            totalSeconds,
            totalPlays: filtered.length,
            uniqueSongs: bySong.size,
            uniqueArtists: byArtist.size,
            songs: [...bySong.values()].sort((a, b) => b.seconds - a.seconds).slice(0, 100),
            artists: [...byArtist.values()].sort((a, b) => b.seconds - a.seconds).slice(0, 50),
            byHour,
            byWeekday,
            byDay,
            daily: Object.entries(byDay).map(([date, seconds]) => ({ date, seconds })).sort((a, b) => a.date.localeCompare(b.date)),
        };
    }
    if (name === 'archive.trajectory') {
        const songKey = String(args[0] || '');
        const points: Array<{ date: string; seconds: number; plays: number }> = [];
        for (const r of Object.values(records)) {
            const k = JSON.stringify([r.song.title.trim().toLowerCase(), [r.song.artist.trim().toLowerCase()]]);
            if (k === songKey || `${r.song.title}::${r.song.artist}` === songKey) {
                points.push({ date: new Date(r.startedAt).toISOString().slice(0, 10), seconds: recordSeconds(r), plays: 1 });
            }
        }
        return points;
    }
    if (name === 'archive.export') {
        const payload = { format: 'folia-listening-archive', version: 1, exportedAt: new Date().toISOString(), records: Object.values(records) };
        triggerDownloadText(`listening-archive-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(payload, null, 2));
        return { path: 'downloads', records: Object.keys(records).length };
    }
    if (name === 'archive.import') {
        const raw = typeof args[0] === 'string' ? JSON.parse(args[0]) as { records?: ArchiveRecord[] } : {};
        let added = 0;
        for (const r of raw.records || []) {
            if (r && r.id && !records[r.id]) {
                records[r.id] = { ...r, closed: true };
                added += 1;
            }
        }
        if (added > 0) await writeModState(modId, '__mobile_records_v1', records);
        return { added, total: Object.keys(records).length };
    }
    return null;
}

interface StatsState {
    completePercent: number;
    customIcon: string | null;
    songs: Record<string, { title: string; artist: string; album: string; source: string; plays: number; skips: number; seconds: number; lastAt: number }>;
    days: Record<string, { seconds: number; plays: number; skips: number }>;
    hours: number[];
    recent: Array<{ key: string; title: string; artist: string; album: string; source: string; seconds: number; skipped: boolean; at: number }>;
    totals: { seconds: number; plays: number; skips: number };
}

const DEFAULT_STATS: StatsState = {
    completePercent: 50,
    customIcon: null,
    songs: {},
    days: {},
    hours: new Array<number>(24).fill(0),
    recent: [],
    totals: { seconds: 0, plays: 0, skips: 0 },
};

export async function handleListeningStatsRpc(name: string, args: unknown[]): Promise<unknown> {
    const modId = 'listening-stats';
    const st = await readModState<StatsState>(modId, '__mobile_stats_v1', structuredClone(DEFAULT_STATS));
    if (!Array.isArray(st.hours) || st.hours.length !== 24) st.hours = new Array<number>(24).fill(0);
    if (!st.totals) st.totals = { seconds: 0, plays: 0, skips: 0 };
    if (!st.songs) st.songs = {};
    if (!st.days) st.days = {};
    if (!st.recent) st.recent = [];

    if (name === 'getCompletePercent') return st.completePercent || 50;
    if (name === 'setCompletePercent') {
        const pct = Math.max(10, Math.min(100, Math.round(Number(args[0]) || 50)));
        st.completePercent = pct;
        await writeModState(modId, '__mobile_stats_v1', st);
        return pct;
    }
    if (name === 'getCustomIcon') return st.customIcon || '';
    if (name === 'chooseCustomIcon') return { canceled: true };
    if (name === 'resetCustomIcon') {
        st.customIcon = null;
        await writeModState(modId, '__mobile_stats_v1', st);
        return '';
    }
    if (name === 'openDir') return { ok: false, error: '移动端暂不支持打开沙箱文件夹' };
    if (name === 'clear') {
        await writeModState(modId, '__mobile_stats_v1', structuredClone(DEFAULT_STATS));
        return { ok: true };
    }
    if (name === 'heartbeat') {
        return { ok: true };
    }
    if (name === 'finalize') {
        const payload = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        const song = (payload.song && typeof payload.song === 'object') ? (payload.song as Record<string, unknown>) : {};
        const title = String(song.title || song.name || '').trim();
        if (!title) return { ok: false };
        const artist = String(song.artist || '').trim();
        const album = String(song.album || '').trim();
        const source = String(song.source || 'local').trim();
        const seconds = Math.max(0, Number(payload.playedSec ?? payload.seconds ?? 0) || 0);
        const skipped = payload.skipped === true;
        const key = `${source}:${title}::${artist}`;
        const now = Date.now();
        const cur = st.songs[key] || { title, artist, album, source, plays: 0, skips: 0, seconds: 0, lastAt: now };
        cur.seconds += seconds;
        if (skipped) cur.skips += 1; else cur.plays += 1;
        cur.lastAt = now;
        st.songs[key] = cur;
        const dayKey = new Date(now).toISOString().slice(0, 10);
        const dCur = st.days[dayKey] || { seconds: 0, plays: 0, skips: 0 };
        dCur.seconds += seconds;
        if (skipped) dCur.skips += 1; else dCur.plays += 1;
        st.days[dayKey] = dCur;
        st.hours[new Date(now).getHours()] += seconds;
        st.totals.seconds += seconds;
        if (skipped) st.totals.skips += 1; else st.totals.plays += 1;
        st.recent.unshift({ key, title, artist, album, source, seconds, skipped, at: now });
        if (st.recent.length > 150) st.recent.length = 150;
        await writeModState(modId, '__mobile_stats_v1', st);
        return { ok: true };
    }
    if (name === 'snapshot' || name === 'aggRange') {
        const topSongs = Object.entries(st.songs)
            .map(([key, v]) => ({ key, ...v }))
            .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds);
        return {
            totals: st.totals,
            days: st.days,
            hours: st.hours,
            songs: topSongs.slice(0, 100),
            recent: st.recent.slice(0, 100),
            completePercent: st.completePercent || 50,
            totalSongs: Object.keys(st.songs).length,
        };
    }
    if (name === 'export') {
        triggerDownloadText(`listening-stats-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(st, null, 2));
        return { ok: true };
    }
    return null;
}

export async function handleLxFavoritesSyncRpc(name: string, args: unknown[]): Promise<unknown> {
    const modId = 'lx-favorites-sync';
    if (name === 'lx.read-settings') return readModState(modId, 'settings', { mode: 'merge' });
    if (name === 'lx.write-settings') {
        await writeModState(modId, 'settings', args[0] ?? { mode: 'merge' });
        return { ok: true };
    }
    if (name === 'lx.read-status') return readModState(modId, 'status', null);
    if (name === 'lx.write-status') {
        await writeModState(modId, 'status', args[0] ?? null);
        return { ok: true };
    }
    if (name === 'lx.read-backup-list') return readModState(modId, '__mobile_backups', []);
    if (name === 'lx.write-backup') {
        const list = await readModState<Array<Record<string, unknown>>>(modId, '__mobile_backups', []);
        const entry = { id: makeId('bak'), createdAt: Date.now(), data: args[0] ?? null };
        list.unshift(entry);
        if (list.length > 10) list.length = 10;
        await writeModState(modId, '__mobile_backups', list);
        return { ok: true, id: entry.id };
    }
    if (name === 'lx.append-log') return { ok: true };
    if (name === 'lx.read-favorites') {
        return { ok: false, error: '移动端无法读取桌面端 LX Music SQLite 数据库，请使用「洛雪歌单转换」或设置中的「全量云同步」' };
    }
    return { ok: true };
}

export async function handleLxmc2FoliaRpc(name: string, args: unknown[]): Promise<unknown> {
    if (name === 'save-file') {
        const payload = (args[0] && typeof args[0] === 'object') ? (args[0] as { defaultName?: string; content?: string }) : {};
        const fileName = String(payload.defaultName || `folia-playlist-${Date.now()}.json`);
        const content = String(payload.content ?? '');
        triggerDownloadText(fileName, content, 'application/octet-stream');
        return { ok: true, filePath: fileName };
    }
    return { ok: true };
}

export async function handleBilingualRubyRpc(name: string): Promise<unknown> {
    if (name === 'readEmbedded') return null;
    return null;
}

export async function handleAiRecommendRpc(name: string, args: unknown[]): Promise<unknown> {
    if (name === 'archiveProfile') {
        const records = await readModState<Record<string, ArchiveRecord>>('listening-archive', '__mobile_records_v1', {});
        const arr = Object.values(records);
        return { available: arr.length > 0, totalPlays: arr.length, songs: arr.slice(0, 50).map((r) => ({ title: r.song.title, artist: r.song.artist })) };
    }
    if (name === 'statsProfile') {
        const st = await readModState<StatsState>('listening-stats', '__mobile_stats_v1', DEFAULT_STATS);
        const top = Object.values(st.songs || {}).sort((a, b) => b.plays - a.plays).slice(0, 40);
        return { available: top.length > 0, totalPlays: st.totals?.plays || 0, topSongs: top };
    }
    if (name === 'kugouProfile') {
        return { available: false, reason: 'mobile-no-local-export' };
    }
    if (name === 'tool-search-result') return { ok: true };
    if (name === 'recommend') {
        const req = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        const count = Math.max(1, Math.min(20, Number(req.count ?? req.want ?? 8) || 8));
        const apiUrl = String(req.apiUrl || req.baseUrl || '').trim();
        const model = String(req.model || 'gpt-4o-mini').trim();
        const apiKey = String(req.apiKey || '').trim();
        if (!apiKey) {
            const mobileAi = await mobileGetSettings();
            if (!mobileAi.AI_API_KEYS_CONFIGURED.OPENAI_API_KEY && !mobileAi.AI_API_KEYS_CONFIGURED.GEMINI_API_KEY) {
                throw new Error('请先在 AI 推荐设置或 Folia AI 服务设置中填写 API Key');
            }
        }
        const bridge = (window as unknown as {
            foliaMobile?: { httpFetch?: (r: { url: string; method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }) => Promise<{ ok: boolean; status: number; body: string }> };
        }).foliaMobile;
        if (!bridge?.httpFetch || !apiUrl || !apiKey) {
            throw new Error('请在模组设置中填写 OpenAI 兼容接口地址与 API Key');
        }
        const cleanBase = apiUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
        const endpoint = /\/v\d+$/i.test(cleanBase) ? `${cleanBase}/chat/completions` : `${cleanBase}/v1/chat/completions`;
        const prompt = String(req.prompt || req.profileText || `请推荐 ${count} 首高质量中文或英文录音室歌曲`);
        const res = await bridge.httpFetch({
            url: endpoint,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model,
                messages: [
                    { role: 'system', content: '只返回 JSON 对象：{"songs":[{"title":"歌名","artist":"歌手","reason":"理由"}]}' },
                    { role: 'user', content: prompt },
                ],
                temperature: Number(req.temperature) || 0.8,
            }),
            timeoutMs: 60000,
        });
        if (!res.ok) throw new Error(`AI HTTP ${res.status}: ${(res.body || '').slice(0, 160)}`);
        const outer = JSON.parse(res.body) as { choices?: Array<{ message?: { content?: string } }> };
        const text = outer.choices?.[0]?.message?.content || '';
        const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
        const parsed = JSON.parse((fence ? fence[1] : text).trim()) as { songs?: unknown[] };
        return { ok: true, songs: Array.isArray(parsed.songs) ? parsed.songs : [] };
    }
    return null;
}
