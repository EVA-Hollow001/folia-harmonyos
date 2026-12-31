// src/services/mobile/modRpc/archiveStatsRpc.ts
// 鸿蒙移动端数据/统计/档案/AI推荐类 Mod RPC 后端（持久化在 vault/localStorage）

import { makeId, readModState, writeModState } from './rpcBus';
import { mobileGetSettings } from '../harmonyMobileHost';
import { getNavidromeConfig, navidromeApi } from '../../navidromeService';
import type { NavidromeConfig, SubsonicSong } from '../../../types/navidrome';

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
        const q = (args[0] && typeof args[0] === 'object') ? (args[0] as {
            start?: number;
            end?: number;
            offset?: number;
            limit?: number;
            filter?: { songKey?: string; artistKey?: string; albumKey?: string; weekday?: number; hour?: number };
        }) : {};
        const start = Number(q.start) || 0;
        const end = Number(q.end) || Date.now() + 86400000;
        const offset = Math.max(0, Number(q.offset) || 0);
        const limit = Math.max(1, Math.min(200, Number(q.limit) || 30));
        const flt = q.filter || {};
        const matched = Object.values(records)
            .filter((r) => {
                const sec = recordSeconds(r);
                if (sec <= 0 || r.startedAt < start || r.startedAt > end) return false;
                const songKey = JSON.stringify([r.song.title.trim().toLowerCase(), [String(r.song.artist || '').trim().toLowerCase()]]);
                const artistKey = String(r.song.artist || '').trim().toLowerCase();
                const albumKey = String(r.song.album || '').trim().toLowerCase();
                if (flt.songKey && flt.songKey !== songKey && flt.songKey !== `${r.song.title}::${r.song.artist}`) return false;
                if (flt.artistKey && flt.artistKey.toLowerCase() !== artistKey) return false;
                if (flt.albumKey && flt.albumKey.toLowerCase() !== albumKey) return false;
                if (typeof flt.weekday === 'number' || typeof flt.hour === 'number') {
                    const dt = new Date(r.startedAt);
                    const wd = (dt.getDay() + 6) % 7;
                    if (typeof flt.weekday === 'number' && flt.weekday !== wd) return false;
                    if (typeof flt.hour === 'number' && flt.hour !== dt.getHours()) return false;
                }
                return true;
            })
            .sort((a, b) => b.startedAt - a.startedAt)
            .map((r) => {
                const seconds = recordSeconds(r);
                const dur = Number(r.duration) || 0;
                return {
                    ...r,
                    seconds,
                    counted: seconds >= 10,
                    completed: dur > 0 ? seconds >= dur * 0.85 : seconds >= 120,
                };
            });
        return { items: matched.slice(offset, offset + limit), total: matched.length };
    }
    if (name === 'archive.songs') {
        const list = Array.isArray(args[0]) ? new Set(args[0].map(String)) : new Set<string>();
        const out: Record<string, ArchiveRecord['song']> = {};
        for (const r of Object.values(records)) {
            const k = JSON.stringify([r.song.title.trim().toLowerCase(), [String(r.song.artist || '').trim().toLowerCase()]]);
            if (list.has(k)) out[k] = r.song;
        }
        return out;
    }
    if (name === 'archive.query') {
        const q = (args[0] && typeof args[0] === 'object') ? (args[0] as {
            start?: number;
            end?: number;
            period?: 'day' | 'week' | 'month' | 'year';
            filter?: { songKey?: string; artistKey?: string; albumKey?: string; weekday?: number; hour?: number };
        }) : {};
        const period = q.period === 'day' || q.period === 'week' || q.period === 'month' ? q.period : 'year';
        const start = Number(q.start) || new Date(new Date().getFullYear(), 0, 1).getTime();
        const end = Number(q.end) || (start + (period === 'day' ? 86400000 : period === 'week' ? 7 * 86400000 : period === 'month' ? 31 * 86400000 : 365 * 86400000));
        const flt = q.filter || {};
        const allValid = Object.values(records).filter((r) => recordSeconds(r) > 0);
        const firstRecorded = allValid.length > 0 ? Math.min(...allValid.map((r) => r.startedAt)) : null;
        const firstSeenBySong = new Map<string, number>();
        for (const r of allValid) {
            const sk = JSON.stringify([r.song.title.trim().toLowerCase(), [String(r.song.artist || '').trim().toLowerCase()]]);
            const prev = firstSeenBySong.get(sk);
            if (prev === undefined || r.startedAt < prev) firstSeenBySong.set(sk, r.startedAt);
        }
        const filtered = allValid.filter((r) => {
            if (r.startedAt < start || r.startedAt >= end) return false;
            const sk = JSON.stringify([r.song.title.trim().toLowerCase(), [String(r.song.artist || '').trim().toLowerCase()]]);
            const ak = String(r.song.artist || '').trim().toLowerCase();
            const bk = String(r.song.album || '').trim().toLowerCase();
            if (flt.songKey && flt.songKey !== sk) return false;
            if (flt.artistKey && flt.artistKey.toLowerCase() !== ak) return false;
            if (flt.albumKey && flt.albumKey.toLowerCase() !== bk) return false;
            return true;
        });

        let totalSeconds = 0;
        const bySong = new Map<string, { key: string; name: string; subtitle: string; plays: number; seconds: number; songKeys: string[] }>();
        const byArtist = new Map<string, { key: string; name: string; subtitle: string; plays: number; seconds: number; songKeys: Set<string> }>();
        const byAlbum = new Map<string, { key: string; name: string; subtitle: string; plays: number; seconds: number; songKeys: Set<string> }>();
        const habits = new Array<number>(168).fill(0);

        for (const r of filtered) {
            const sec = recordSeconds(r);
            totalSeconds += sec;
            const title = r.song.title || '未知歌曲';
            const artist = r.song.artist || '未知歌手';
            const album = r.song.album || '未知专辑';
            const sk = JSON.stringify([title.trim().toLowerCase(), [artist.trim().toLowerCase()]]);

            const curS = bySong.get(sk) || { key: sk, name: title, subtitle: artist, plays: 0, seconds: 0, songKeys: [sk] };
            curS.seconds += sec;
            curS.plays += 1;
            bySong.set(sk, curS);

            const ak = artist.trim().toLowerCase();
            const curA = byArtist.get(ak) || { key: ak, name: artist, subtitle: '歌手', plays: 0, seconds: 0, songKeys: new Set<string>() };
            curA.seconds += sec;
            curA.plays += 1;
            curA.songKeys.add(sk);
            byArtist.set(ak, curA);

            const bk = album.trim().toLowerCase();
            const curB = byAlbum.get(bk) || { key: bk, name: album, subtitle: artist, plays: 0, seconds: 0, songKeys: new Set<string>() };
            curB.seconds += sec;
            curB.plays += 1;
            curB.songKeys.add(sk);
            byAlbum.set(bk, curB);

            const dt = new Date(r.startedAt);
            const weekdayMon = (dt.getDay() + 6) % 7;
            habits[weekdayMon * 24 + dt.getHours()] += sec;
        }

        // Build heat & trend buckets matching listening-archive/client.mjs (year/month: daily, week/day: hourly)
        const stepMs = (period === 'day' || period === 'week') ? 3600000 : 86400000;
        const heat: Array<{ key: string; label: string; start: number; end: number; seconds: number; plays: number }> = [];
        const bucketMap = new Map<number, { key: string; label: string; start: number; end: number; seconds: number; plays: number }>();
        const cursor = new Date(start);
        cursor.setMinutes(0, 0, 0);
        if (stepMs === 86400000) cursor.setHours(0, 0, 0, 0);
        let guard = 0;
        while (cursor.getTime() < end && guard < 400) {
            const bStart = cursor.getTime();
            const next = new Date(bStart);
            if (stepMs === 86400000) next.setDate(next.getDate() + 1);
            else next.setHours(next.getHours() + 1);
            const bEnd = next.getTime();
            const label = period === 'day'
                ? `${String(cursor.getHours()).padStart(2, '0')}:00`
                : period === 'week'
                    ? `${['一', '二', '三', '四', '五', '六', '日'][(cursor.getDay() + 6) % 7]} ${cursor.getHours()}h`
                    : `${cursor.getMonth() + 1}/${cursor.getDate()}`;
            const b = { key: `${period}:${bStart}`, label, start: bStart, end: bEnd, seconds: 0, plays: 0 };
            heat.push(b);
            bucketMap.set(heat.length - 1, b);
            cursor.setTime(bEnd);
            guard += 1;
        }
        for (const r of filtered) {
            const sec = recordSeconds(r);
            for (let i = 0; i < heat.length; i += 1) {
                const b = heat[i];
                if (r.startedAt >= b.start && r.startedAt < b.end) {
                    b.seconds += sec;
                    b.plays += 1;
                    break;
                }
            }
        }
        void bucketMap;

        const songsList = [...bySong.values()].sort((a, b) => b.seconds - a.seconds || b.plays - a.plays);
        const artistsList = [...byArtist.values()]
            .map((a) => ({ key: a.key, name: a.name, subtitle: `${a.songKeys.size} 首`, plays: a.plays, seconds: a.seconds, songKeys: [...a.songKeys] }))
            .sort((a, b) => b.seconds - a.seconds || b.plays - a.plays);
        const albumsList = [...byAlbum.values()]
            .map((a) => ({ key: a.key, name: a.name, subtitle: a.subtitle, plays: a.plays, seconds: a.seconds, songKeys: [...a.songKeys] }))
            .sort((a, b) => b.seconds - a.seconds || b.plays - a.plays);
        let newSongs = 0;
        for (const sk of bySong.keys()) {
            const firstAt = firstSeenBySong.get(sk);
            if (firstAt !== undefined && firstAt >= start && firstAt < end) newSongs += 1;
        }
        const topSeconds = songsList.slice(0, 5).reduce((sum, s) => sum + s.seconds, 0);

        return {
            summary: {
                seconds: totalSeconds,
                plays: filtered.length,
                songs: songsList.length,
                artists: artistsList.length,
                albums: albumsList.length,
                newShare: songsList.length > 0 ? newSongs / songsList.length : 0,
                topShare: totalSeconds > 0 ? topSeconds / totalSeconds : 0,
            },
            heat,
            buckets: period === 'year'
                ? Array.from({ length: 12 }, (_, m) => {
                    const ms = new Date(new Date(start).getFullYear(), m, 1).getTime();
                    const me = new Date(new Date(start).getFullYear(), m + 1, 1).getTime();
                    const sec = heat.filter((b) => b.start >= ms && b.start < me).reduce((s, b) => s + b.seconds, 0);
                    return { key: `m:${m}`, label: `${m + 1}月`, start: ms, end: me, seconds: sec };
                })
                : heat,
            habits,
            songs: songsList.slice(0, 200),
            artists: artistsList.slice(0, 100),
            albums: albumsList.slice(0, 100),
            firstRecorded,
        };
    }
    if (name === 'archive.trajectory') {
        const songKey = String(args[0] || '');
        const matched = Object.values(records).filter((r) => {
            const k = JSON.stringify([r.song.title.trim().toLowerCase(), [String(r.song.artist || '').trim().toLowerCase()]]);
            return k === songKey || `${r.song.title}::${r.song.artist}` === songKey;
        });
        const habits = new Array<number>(168).fill(0);
        let seconds = 0;
        let first: number | null = null;
        for (const r of matched) {
            const sec = recordSeconds(r);
            seconds += sec;
            if (first === null || r.startedAt < first) first = r.startedAt;
            const dt = new Date(r.startedAt);
            habits[((dt.getDay() + 6) % 7) * 24 + dt.getHours()] += sec;
        }
        return {
            summary: { plays: matched.length, seconds },
            first,
            ranks: [],
            habits,
        };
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

function formatMmSs(durationSec: number): string {
    const sec = Math.max(0, Math.round(Number(durationSec) || 0));
    if (!sec) return '';
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function buildNavidromeTrackSnapshot(config: NavidromeConfig, track: SubsonicSong) {
    const coverArtUrl = track.coverArt ? navidromeApi.getCoverArtUrl(config, track.coverArt, 600) : undefined;
    return {
        id: track.id,
        title: track.title || '',
        artist: track.artist || '',
        album: track.album || '',
        albumId: track.albumId,
        artistId: track.artistId,
        duration: Number(track.duration) || 0,
        coverArt: track.coverArt,
        coverArtUrl,
        streamUrl: navidromeApi.getStreamUrl(config, track.id),
        path: track.path,
        suffix: track.suffix,
        bitRate: track.bitRate,
        contentType: track.contentType,
        size: track.size,
        track: track.track,
        year: track.year,
        bitDepth: track.bitDepth,
        samplingRate: track.samplingRate,
        channelCount: track.channelCount,
        starred: track.starred,
    };
}

async function readNavidromePlaylistFavoritesMobile(targetName: string) {
    const config = getNavidromeConfig();
    if (!config?.serverUrl || !config.username) return null;
    const playlists = await navidromeApi.getPlaylists(config);
    const availablePlaylists = playlists.map((p) => ({
        id: p.id,
        name: p.name,
        songCount: Number(p.songCount) || 0,
    }));
    const query = String(targetName || '').trim().toLowerCase();
    let matched = query
        ? playlists.find((p) => p.name.trim().toLowerCase() === query || p.id.trim().toLowerCase() === query)
        : undefined;
    if (!matched && query) {
        matched = playlists.find((p) => p.name.trim().toLowerCase().includes(query));
    }
    if (!matched && !query && playlists.length > 0) {
        matched = playlists[0];
    }
    if (!matched) {
        return {
            found: false,
            reason: 'playlist-not-found',
            playlistName: targetName || '03',
            availablePlaylists,
            databasePath: '',
            items: [],
            downloadIndex: {},
            scannedFiles: [],
            downloadRoots: [],
        };
    }
    const detail = await navidromeApi.getPlaylist(config, matched.id);
    const entries = Array.isArray(detail?.entry) ? detail.entry : [];
    const items = entries.map((track) => {
        const navidromeTrack = buildNavidromeTrackSnapshot(config, track);
        return {
            id: String(track.id),
            name: String(track.title || '').trim(),
            singer: String(track.artist || '').trim(),
            source: 'navidrome',
            interval: formatMmSs(track.duration),
            albumName: String(track.album || ''),
            durationSec: Math.round(Number(track.duration) || 0),
            coverUrl: track.coverArt ? navidromeApi.getCoverArtUrl(config, track.coverArt, 300) : '',
            navidromeTrack,
        };
    }).filter((item) => item.name.length > 0);
    return {
        found: true,
        source: 'navidrome',
        playlistId: matched.id,
        playlistName: matched.name,
        databasePath: `navidrome://playlist/${matched.name}`,
        availablePlaylists,
        items,
        downloadIndex: {},
        scannedFiles: [],
        downloadRoots: [],
    };
}

const LX_VALID_SOURCE_TYPES = new Set(['auto', 'navidrome', 'lx-db', 'imported']);
const LX_SETTINGS_DEFAULT = { mode: 'merge', sourceType: 'auto', playlistName: '03' };

export async function handleLxFavoritesSyncRpc(name: string, args: unknown[]): Promise<unknown> {
    const modId = 'lx-favorites-sync';
    const readLxSettings = async () => {
        const stored = await readModState<Record<string, unknown> | null>(modId, 'settings', null);
        const mode = stored?.mode === 'mirror' ? 'mirror' : 'merge';
        const rawSource = String(stored?.sourceType ?? 'auto');
        const sourceType = LX_VALID_SOURCE_TYPES.has(rawSource) ? rawSource : 'auto';
        const playlistName = typeof stored?.playlistName === 'string' && stored.playlistName.trim()
            ? stored.playlistName.trim()
            : '03';
        return { mode, sourceType, playlistName };
    };
    if (name === 'lx.read-settings') return readLxSettings();
    if (name === 'lx.write-settings') {
        const cur = await readLxSettings();
        const patch = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        const next = {
            mode: patch.mode === 'mirror' || patch.mode === 'merge' ? patch.mode : cur.mode,
            sourceType: typeof patch.sourceType === 'string' && LX_VALID_SOURCE_TYPES.has(patch.sourceType)
                ? patch.sourceType
                : cur.sourceType,
            playlistName: typeof patch.playlistName === 'string' && patch.playlistName.trim()
                ? patch.playlistName.trim()
                : (patch.playlistName === '' ? '03' : cur.playlistName),
        };
        await writeModState(modId, 'settings', next);
        return next;
    }
    if (name === 'lx.list-navidrome-playlists') {
        const config = getNavidromeConfig();
        if (!config?.serverUrl || !config.username) {
            return { ok: false, configured: false, playlists: [] };
        }
        try {
            const list = await navidromeApi.getPlaylists(config);
            return {
                ok: true,
                configured: true,
                playlists: list.map((p) => ({
                    id: p.id,
                    name: p.name,
                    songCount: Number(p.songCount) || 0,
                })),
            };
        } catch (err) {
            return {
                ok: false,
                configured: true,
                error: err instanceof Error ? err.message : String(err),
                playlists: [],
            };
        }
    }
    if (name === 'lx.read-status') return readModState(modId, 'status', null);
    if (name === 'lx.write-status') {
        await writeModState(modId, 'status', args[0] ?? null);
        return { ok: true };
    }
    if (name === 'lx.read-backup-list') {
        const list = await readModState<Array<Record<string, unknown>>>(modId, '__mobile_backups', []);
        return Array.isArray(list) ? list : [];
    }
    if (name === 'lx.write-backup') {
        const payload = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        const list = await readModState<Array<Record<string, unknown>>>(modId, '__mobile_backups', []);
        const id = `${makeId('bak')}.json`;
        const entry = {
            ...payload,
            file: id,
            at: typeof payload.at === 'string' && payload.at ? payload.at : new Date().toISOString(),
        };
        list.unshift(entry);
        if (list.length > 30) list.length = 30;
        await writeModState(modId, '__mobile_backups', list);
        return { ok: true, file: id };
    }
    if (name === 'lx.append-log') return { ok: true };
    if (name === 'lx.import-favorites') {
        const payload = (args[0] && typeof args[0] === 'object') ? (args[0] as { items?: unknown[] }) : {};
        const rawItems = Array.isArray(payload.items) ? payload.items : [];
        const items = rawItems
            .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
            .map((raw) => ({
                id: String(raw.id ?? ''),
                name: String(raw.name ?? raw.title ?? '').trim(),
                singer: String(raw.singer ?? raw.artist ?? '').trim(),
                source: String(raw.source ?? ''),
                interval: String(raw.interval ?? ''),
                albumName: String(raw.albumName ?? ''),
            }))
            .filter((it) => it.name.length > 0);
        if (items.length === 0) return { ok: false, error: '没有解析到有效的 LX 收藏歌曲条目' };
        await writeModState(modId, '__mobile_imported_favorites_v1', { items, importedAt: Date.now() });
        return { ok: true, count: items.length };
    }
    if (name === 'lx.read-favorites') {
        const settings = await readLxSettings();
        const payload = (args[0] && typeof args[0] === 'object') ? (args[0] as Record<string, unknown>) : {};
        const rawSource = typeof payload.sourceType === 'string' && LX_VALID_SOURCE_TYPES.has(payload.sourceType)
            ? payload.sourceType
            : settings.sourceType;
        const playlistName = typeof payload.playlistName === 'string' && payload.playlistName.trim()
            ? payload.playlistName.trim()
            : settings.playlistName || LX_SETTINGS_DEFAULT.playlistName;

        const readImported = async () => {
            const imported = await readModState<{ items?: unknown[] } | null>(modId, '__mobile_imported_favorites_v1', null);
            const items = Array.isArray(imported?.items) ? imported.items : [];
            if (items.length > 0) {
                return {
                    found: true,
                    source: 'imported',
                    playlistName: '已导入文件',
                    databasePath: 'mobile://lx-imported',
                    items,
                    downloadIndex: {},
                    scannedFiles: [],
                    downloadRoots: [],
                };
            }
            return null;
        };

        if (rawSource === 'navidrome') {
            const res = await readNavidromePlaylistFavoritesMobile(playlistName);
            if (res) return res;
            return { found: false, reason: 'no-navidrome', playlistName, databasePath: '', items: [], downloadIndex: {}, scannedFiles: [], downloadRoots: [] };
        }
        if (rawSource === 'imported') {
            const imported = await readImported();
            if (imported) return imported;
            return { found: false, reason: 'no-imported', playlistName, databasePath: '', items: [], downloadIndex: {}, scannedFiles: [], downloadRoots: [] };
        }
        if (rawSource === 'lx-db') {
            return { found: false, reason: 'no-db', playlistName, databasePath: '', items: [], downloadIndex: {}, scannedFiles: [], downloadRoots: [] };
        }
        // auto: 优先 Navidrome 指定歌单（默认 03），其次已导入 JSON/.lxmc
        const navi = await readNavidromePlaylistFavoritesMobile(playlistName);
        if (navi && navi.found) return navi;
        const imported = await readImported();
        if (imported) return imported;
        if (navi) return navi;
        return { found: false, reason: 'no-db', playlistName, databasePath: '', items: [], downloadIndex: {}, scannedFiles: [], downloadRoots: [] };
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
