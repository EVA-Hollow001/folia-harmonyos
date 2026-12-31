const DB_NAME = 'KineticPlayerDB';
const FOLIA_PLAYLISTS_DB_NAME = 'FoliaPlaylistsDB';
const FOLIA_PLAYLISTS_CHANNEL = 'folia-playlists-changed';
const LOCAL_MUSIC_STORE = 'local_music';
const CACHE_STORE = 'api_cache';
const LOCAL_PLAYLISTS_KEY = 'local_playlists';
const SYNC_STATE_KEY = 'lx-favorites-sync-state';
const MISSING_SNAPSHOT_KEY = 'lx-favorites-sync-missing';
const FAVORITE_NAME = 'Liked Songs';
const SYNC_COMMAND_ID = 'sync-lx-favorites';
const RESTORE_COMMAND_ID = 'restore-last-sync';
const OPEN_MISSING_COMMAND_ID = 'open-missing-songs';
const MISSING_PANEL_TAB_ID = 'local-missing';
const SYNC_MODE_MIRROR = 'mirror';
const SYNC_MODE_MERGE = 'merge';
const DEFAULT_SOURCE_TYPE = 'auto';
const DEFAULT_PLAYLIST_NAME = '03';
const VALID_SOURCE_TYPES = new Set(['auto', 'navidrome', 'lx-db', 'imported']);
const STARTUP_DELAY_MS = 4500;
const DB_WAIT_TIMEOUT_MS = 20000;
const MAX_CHANGE_DETAILS = 300;
// 「本地缺失」快照存进官方 storage（整个 mod-data.json 上限 1 MB），
// 超出上限的条目不再保存，面板按 missingCount 显示总数。
const MAX_SNAPSHOT_ITEMS = 500;
// 写进同步状态的下载目录数上限（主进程已先截断，这里再兜底一次）。
const MAX_STATUS_ROOTS = 12;
// 手动「完全同步」确认会移除收藏后，再次点击生效的时间窗。
const MIRROR_CONFIRM_WINDOW_MS = 10000;

// 同步模式（完全同步 / 只增加）、数据来源与源歌单名（默认 Navidrome 03 歌单）
// 由模组面板的「同步设置」分区维护；模块级变量供 syncOnce 跨 activate 边界读取。
let currentSyncMode = SYNC_MODE_MERGE;
let currentSourceType = DEFAULT_SOURCE_TYPE;
let currentPlaylistName = DEFAULT_PLAYLIST_NAME;
let syncModeReady = Promise.resolve();

const readNavidromeConfigFromStorage = () => {
  try {
    const raw = localStorage.getItem('navidrome_config');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.serverUrl || !parsed.username) return null;
    return parsed;
  } catch {
    return null;
  }
};

const normalizeSourceType = (value) => VALID_SOURCE_TYPES.has(value) ? value : DEFAULT_SOURCE_TYPE;
const normalizePlaylistName = (value) => {
  const s = String(value == null ? '' : value).trim();
  return s || DEFAULT_PLAYLIST_NAME;
};

const buildLocalFoliaEntry = (song, addedAt) => {
  const artistsRaw = song?.importedMetadata?.artistNames;
  const artistNames = Array.isArray(artistsRaw) ? artistsRaw.filter(Boolean) : [];
  const albumName = song?.importedMetadata?.albumName || '';
  return {
    key: `local:${song.id}`,
    localSongId: String(song.id),
    addedAt,
    song: {
      id: song.id,
      name: song.title || song.fileName || '',
      artists: artistNames.map((name) => ({ id: 0, name: String(name) })),
      album: { id: 0, name: String(albumName) },
      durationMs: typeof song.duration === 'number' ? song.duration : 0,
      isLocal: true,
      localRef: { songId: String(song.id) },
      sourceRef: { kind: 'local', mediaId: String(song.id) },
    },
  };
};

const buildNavidromeFoliaEntry = (track, addedAt) => {
  const trackId = String(track.id || '');
  const numericSeed = Math.abs(parseInt(trackId.replace(/\D/g, ''), 10) || Date.now());
  const coverArtUrl = track.coverArtUrl || undefined;
  const navidromeSong = {
    id: -numericSeed,
    name: String(track.title || ''),
    artists: [{ id: 0, name: String(track.artist || '') }],
    album: {
      id: 0,
      name: String(track.album || ''),
      ...(coverArtUrl ? { coverUrl: coverArtUrl } : {}),
    },
    durationMs: (Number(track.duration) || 0) * 1000,
    isNavidrome: true,
    sourceRef: { kind: 'navidrome', mediaId: trackId },
    navidromeData: {
      id: trackId,
      streamUrl: track.streamUrl || '',
      ...(coverArtUrl ? { coverArtUrl } : {}),
      albumId: track.albumId,
      artistId: track.artistId,
      path: track.path,
      bitRate: track.bitRate,
      suffix: track.suffix,
      contentType: track.contentType,
      bitDepth: track.bitDepth,
      samplingRate: track.samplingRate,
      channelCount: track.channelCount,
      starred: track.starred,
    },
  };
  return {
    key: `navidrome:${trackId}`,
    addedAt,
    song: {
      id: navidromeSong.id,
      name: navidromeSong.name,
      artists: navidromeSong.artists,
      album: navidromeSong.album,
      durationMs: navidromeSong.durationMs,
      isPureMusic: false,
      isNavidrome: true,
      navidromeData: navidromeSong,
      sourceRef: { kind: 'navidrome', mediaId: trackId },
    },
  };
};

const openFoliaPlaylistsDb = () => new Promise((resolve, reject) => {
  if (typeof indexedDB === 'undefined') {
    reject(new Error('IndexedDB unavailable'));
    return;
  }
  const req = indexedDB.open(FOLIA_PLAYLISTS_DB_NAME);
  req.onsuccess = () => {
    const db = req.result;
    if (!db.objectStoreNames.contains('playlists') || !db.objectStoreNames.contains('entries')) {
      db.close();
      reject(new Error('FoliaPlaylistsDB schema missing'));
      return;
    }
    resolve(db);
  };
  req.onerror = () => reject(req.error || new Error('无法打开 FoliaPlaylistsDB'));
  req.onblocked = () => reject(new Error('FoliaPlaylistsDB 正被占用'));
});

const announceFoliaPlaylistsChanged = (playlistIds, listChanged = false) => {
  try {
    if (typeof BroadcastChannel === 'function') {
      const ch = new BroadcastChannel(FOLIA_PLAYLISTS_CHANNEL);
      ch.postMessage({
        v: 1,
        from: `lx-fav-sync-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        playlistIds,
        list: listChanged,
      });
      ch.close();
    }
  } catch {
    // Best-effort broadcast.
  }
};

const computeCoverMetaForEntries = (entries) => {
  const localSongIds = [];
  let coverUrl;
  let coverKey;
  for (const entry of entries.slice(0, 500)) {
    const localId = entry?.localSongId || entry?.song?.localRef?.songId;
    if (localId) {
      if (localSongIds.length < 200) localSongIds.push(String(localId));
    } else if (!coverUrl) {
      const url = entry?.song?.album?.coverUrl;
      if (typeof url === 'string' && url) {
        coverUrl = url;
        coverKey = entry.key;
      }
    }
  }
  return {
    ...(coverUrl ? { coverUrl, coverKey } : {}),
    ...(localSongIds.length > 0 ? { coverLocalSongIds: localSongIds } : {}),
  };
};

const readFoliaFavoriteEntries = async () => {
  let db;
  try {
    db = await openFoliaPlaylistsDb();
  } catch {
    return null;
  }
  try {
    const allPlaylists = await readAll(db, 'playlists');
    const favorite = Array.isArray(allPlaylists) ? allPlaylists.find((p) => p && p.isFavorite) : null;
    if (!favorite) {
      return { playlistId: null, entries: [] };
    }
    const allEntries = await readAll(db, 'entries');
    const rows = (Array.isArray(allEntries) ? allEntries : [])
      .filter((r) => r && r.playlistId === favorite.id)
      .sort((a, b) => (Number(a.pos) || 0) - (Number(b.pos) || 0));
    return { playlistId: favorite.id, entries: rows };
  } finally {
    db.close();
  }
};

const sameEntryKeys = (left, right) => Array.isArray(left)
  && Array.isArray(right)
  && left.length === right.length
  && left.every((e, i) => e && right[i] && e.key === right[i].key);

const dedupeEntries = (entries) => {
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    if (!e || !e.key || seen.has(e.key)) continue;
    seen.add(e.key);
    out.push(e);
  }
  return out;
};

const applyFoliaFavoriteEntries = async (computeNextEntries) => {
  const db = await openFoliaPlaylistsDb();
  let broadcastInfo = null;
  try {
    const result = await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      const tx = db.transaction(['playlists', 'entries'], 'readwrite');
      const pStore = tx.objectStore('playlists');
      const eStore = tx.objectStore('entries');
      let outcome = { previousEntries: [], nextEntries: [], changed: false, playlistId: null, listCreated: false };

      const pReq = pStore.getAll();
      pReq.onsuccess = () => {
        const playlists = Array.isArray(pReq.result) ? pReq.result : [];
        let favorite = playlists.find((p) => p && p.isFavorite) || null;
        const listCreated = !favorite;
        const now = Date.now();
        if (!favorite) {
          const minRank = playlists.reduce((m, p) => Math.min(m, Number.isFinite(p?.rank) ? p.rank : 0), 0);
          favorite = {
            id: `folia_playlist_${now}_${Math.random().toString(36).slice(2, 10)}`,
            name: FAVORITE_NAME,
            createdAt: now,
            updatedAt: now,
            isFavorite: true,
            rank: minRank - 1,
            entryCount: 0,
          };
        }
        const eReq = eStore.getAll();
        eReq.onsuccess = () => {
          const allEntries = Array.isArray(eReq.result) ? eReq.result : [];
          const previousEntries = allEntries
            .filter((r) => r && r.playlistId === favorite.id)
            .sort((a, b) => (Number(a.pos) || 0) - (Number(b.pos) || 0));
          const nextEntries = dedupeEntries(computeNextEntries(previousEntries));
          const changed = listCreated || !sameEntryKeys(previousEntries, nextEntries);
          if (changed) {
            for (const oldRow of previousEntries) {
              eStore.delete([favorite.id, oldRow.key]);
            }
            nextEntries.forEach((entry, idx) => {
              const { playlistId: _p, pos: _pos, localSongId: _lid, ...rest } = entry;
              const lid = entry.localSongId || entry?.song?.localRef?.songId;
              eStore.put({
                ...rest,
                playlistId: favorite.id,
                pos: (idx + 1) * 1024,
                ...(lid ? { localSongId: String(lid) } : {}),
              });
            });
            const coverMeta = computeCoverMetaForEntries(nextEntries);
            const { coverUrl: _cu, coverKey: _ck, coverLocalSongIds: _cl, ...baseFav } = favorite;
            pStore.put({
              ...baseFav,
              name: baseFav.name || FAVORITE_NAME,
              isFavorite: true,
              updatedAt: now,
              entryCount: nextEntries.length,
              ...coverMeta,
            });
          }
          outcome = { previousEntries, nextEntries, changed, playlistId: favorite.id, listCreated };
        };
      };
      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve(outcome);
        }
      };
      tx.onerror = () => fail(tx.error || new Error('FoliaPlaylistsDB 写入失败'));
      tx.onabort = () => fail(tx.error || new Error('FoliaPlaylistsDB 写入已取消'));
    });
    if (result.changed && result.playlistId) {
      broadcastInfo = { playlistId: result.playlistId, listCreated: result.listCreated };
    }
    return result;
  } finally {
    db.close();
    if (broadcastInfo) {
      announceFoliaPlaylistsChanged([broadcastInfo.playlistId], broadcastInfo.listCreated);
    }
  }
};

// Folia 在 activate 时注入；供跨作用域的 storage 读写小工具使用。
let foliumRef = null;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const normalizeText = (value) => String(value == null ? '' : value)
  .normalize('NFKC')
  .toLowerCase()
  .replace(/\.(mp3|flac|m4a|wav|ogg|opus|aac|alac|ape|wv|tta|wma|aif|aiff|caf)$/gi, '')
  .replace(/\b(feat|ft|featuring)\b.*$/gi, '')
  .replace(/[\s\-_.·•・:：,，、/\\|&+;；'"“”‘’!！?？()（）[\]]/g, '')
  .trim();

const parseIntervalMs = (value) => {
  const match = /^(\d{1,3}):(\d{2})$/.exec(String(value || '').trim());
  if (!match) {
    return 0;
  }
  return (Number(match[1]) * 60 + Number(match[2])) * 1000;
};

const valueOfName = (value) => {
  if (value == null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'object') {
    return String(value.name ?? value.title ?? '');
  }
  return String(value);
};

const artistText = (song) => {
  const imported = song?.importedMetadata || {};
  const online = song?.onlineMetadata || {};
  const importedArtists = Array.isArray(imported.artistNames)
    ? imported.artistNames
    : Array.isArray(imported.artists)
      ? imported.artists
      : [];
  const onlineArtists = Array.isArray(online.artists) ? online.artists : [];
  const names = onlineArtists.length > 0 ? onlineArtists.map(valueOfName) : importedArtists.map(valueOfName);
  return names.filter(Boolean).join(', ');
};

const albumText = (song) => {
  const imported = song?.importedMetadata || {};
  const online = song?.onlineMetadata || {};
  return String(
    online.album?.name
      ?? imported.albumName
      ?? ''
  );
};

const basenameWithoutExtension = (filePath) => {
  const value = String(filePath || '').replace(/\\/g, '/');
  const name = value.slice(value.lastIndexOf('/') + 1);
  return name.replace(/\.[^.]+$/, '');
};

const splitTitleArtist = (value) => {
  const parts = String(value || '').split(/\s+-\s+/);
  if (parts.length < 2) {
    return null;
  }
  return {
    title: parts.slice(0, -1).join(' - ').trim(),
    artist: parts[parts.length - 1].trim()
  };
};

const cleanSongTitleAndArtist = (title, fileName, artist) => {
  const fileBase = basenameWithoutExtension(fileName);
  let nextTitle = String(title || '').trim();
  let nextArtist = String(artist || '').trim();

  const fromFile = splitTitleArtist(fileBase);
  if (fromFile && (!nextArtist || nextTitle.includes(' - '))) {
    nextTitle = fromFile.title;
    nextArtist = fromFile.artist;
  } else if (!nextArtist) {
    const fromTitle = splitTitleArtist(nextTitle);
    if (fromTitle) {
      nextTitle = fromTitle.title;
      nextArtist = fromTitle.artist;
    }
  }

  return {
    title: nextTitle || fileBase,
    artist: nextArtist
  };
};

// 时长比较：LX 记录的是整秒（mm:ss），本地文件是精确时长。
// 文件秒数按“截断”或“四舍五入”换算后，LX 秒数必须与之完全相等。
// 例如 LX 04:06=246 秒，文件 246.7 秒（截断 = 246）算一致；246.7 不会算成 247。
const durationSecondsFloor = (durationMs) => {
  const value = Number(durationMs);
  return value > 0 ? Math.floor(value / 1000) : 0;
};

const durationSecondsRounded = (durationMs) => {
  const value = Number(durationMs);
  return value > 0 ? Math.round(value / 1000) : 0;
};

const fieldKey = (title, artist) => (
  `${normalizeText(title)}\u0000${normalizeText(artist)}`
);

const songRecord = (song) => {
  const fileName = song.fileName || basenameWithoutExtension(song.filePath || song.folderName || '');
  const metadataTitle = String(song.title || basenameWithoutExtension(fileName) || '').trim();
  const metadataArtist = artistText(song).trim();
  const parsedFromFile = splitTitleArtist(basenameWithoutExtension(fileName));
  const parsedFromTitle = splitTitleArtist(metadataTitle);
  const rawVariants = [
    { title: metadataTitle, artist: metadataArtist, source: 'metadata' },
    parsedFromFile ? { ...parsedFromFile, source: 'filename' } : null,
    parsedFromTitle ? { ...parsedFromTitle, source: 'title' } : null
  ].filter(Boolean);
  const variants = [];
  rawVariants.forEach((variant) => {
    const title = String(variant.title || '').trim();
    const artist = String(variant.artist || '').trim();
    const normalizedTitle = normalizeText(title);
    const normalizedArtist = normalizeText(artist);
    if (!normalizedTitle || !normalizedArtist) {
      return;
    }
    if (variants.some((item) => item.normalizedTitle === normalizedTitle && item.normalizedArtist === normalizedArtist)) {
      return;
    }
    variants.push({
      title,
      artist,
      normalizedTitle,
      normalizedArtist,
      source: variant.source
    });
  });

  const display = cleanSongTitleAndArtist(song.title, fileName, metadataArtist);
  return {
    id: String(song.id),
    title: String(display.title || metadataTitle || ''),
    artist: display.artist || metadataArtist,
    album: albumText(song),
    fileName: String(fileName || ''),
    path: String(song.filePath || song.folderName || ''),
    durationMs: Number(song.duration) || 0,
    durationSec: durationSecondsFloor(song.duration),
    durationSecRounded: durationSecondsRounded(song.duration),
    variants
  };
};

const lxRecord = (item) => {
  const title = String(item.name || '').trim();
  const artist = String(item.singer || '').trim();
  const durationMs = parseIntervalMs(item.interval);
  return {
    id: String(item.id || ''),
    title,
    artist,
    album: String(item.albumName || ''),
    durationMs,
    durationSec: durationSecondsFloor(durationMs)
  };
};

const buildSongIndex = (songs) => {
  const byFields = new Map();
  songs.forEach((song) => {
    song.variants.forEach((variant) => {
      const key = fieldKey(variant.title, variant.artist);
      const list = byFields.get(key) || [];
      list.push({ song, source: variant.source });
      byFields.set(key, list);
    });
  });
  return { byFields };
};

// 只有 LX 秒数等于候选文件的截断秒数或四舍五入秒数时才采用该文件；
// 歌名、歌手一致但时长对不上的文件一律不采用（宁可显示为缺失，也不乱配版本）。
const durationMatches = (song, lxItem) => {
  if (!lxItem.durationSec) {
    return true;
  }
  if (!song.durationMs) {
    return false;
  }
  return song.durationSec === lxItem.durationSec
    || song.durationSecRounded === lxItem.durationSec;
};

// 文件名提示用的宽松归一化：只做大小写/标点统一，不去版本后缀、不去 feat.，
// 目的是判断"磁盘上有这么个文件"，不用于严格匹配。
const normalizeFileHint = (value) => String(value == null ? '' : value)
  .normalize('NFKC')
  .toLowerCase()
  .replace(/\.(mp3|flac|m4a|wav|ogg|opus|aac|alac|ape|wv|tta|wma|aif|aiff|caf)$/gi, '')
  .replace(/[\s\-_.·•・:：,，、/\\|&+;；'"“”‘’!！?？()（）[\]]/g, '')
  .trim();

// 主进程给了两条线索：downloadIndex（LX 下载记录，精确到歌曲 id）和
// scannedFiles（LX 下载目录里实际存在的音频文件名，宽松探测）。
const buildMissingHints = (downloadInfo) => ({
  index: downloadInfo && typeof downloadInfo.downloadIndex === 'object' && !Array.isArray(downloadInfo.downloadIndex)
    ? downloadInfo.downloadIndex
    : {},
  files: Array.isArray(downloadInfo?.scannedFiles)
    ? downloadInfo.scannedFiles
      .map((name) => normalizeFileHint(name))
      .filter((name) => name.length >= 2)
    : []
});

// 'downloaded'：LX 有该曲的下载记录且文件还在 → 确定是"已下载但未被 Folia 收录"。
// 'scan-maybe'：下载目录里存在文件名同时包含歌名与任一歌手的文件 → 疑似。
const classifyMissing = (lxItem, hints) => {
  const entry = hints.index[lxItem.id];
  if (entry && entry.exists === true) {
    return 'downloaded';
  }
  if (hints.files.length === 0) {
    return '';
  }
  const title = normalizeFileHint(lxItem.title);
  if (!title || title.length < 2) {
    return '';
  }
  const artists = String(lxItem.artist || '')
    .split(/[,，、/&;；]+/)
    .map((part) => normalizeFileHint(part))
    .filter((part) => part.length >= 1);
  for (const file of hints.files) {
    if (!file.includes(title)) {
      continue;
    }
    if (artists.length === 0 || artists.some((artist) => file.includes(artist))) {
      return 'scan-maybe';
    }
  }
  return '';
};

// 候选排序（从优到劣）：
//   ① 时长必须一致（硬门槛，时长对不上的文件一律不用）；
//   ② 文件名能完整解析出「歌名 - 歌手」且与 LX 条目完全一致的文件优先
//      ——避免"标签重名、其实是别的版本"的文件（如 insturmental.mp3）
//      把"名字就是这首歌"的文件（如 夏恋 - Otokaze.flac）顶掉；
//   ③ 匹配来源优先级（内嵌标签 > 标题 > 文件名）；
//   ④ 曲库顺序（稳定排序，保持原有兜底行为）。
const candidatePriority = { metadata: 3, title: 2, filename: 1 };

const rankCandidates = (lxItem, index) => {
  if (!lxItem.title || !lxItem.artist) {
    return [];
  }
  const matches = index.byFields.get(fieldKey(lxItem.title, lxItem.artist)) || [];
  if (matches.length === 0) {
    return [];
  }
  const titleKey = normalizeText(lxItem.title);
  const artistKey = normalizeText(lxItem.artist);
  // 注意：song.variants 里同名变体会被去重（文件名与内嵌标签一致时只留标签那份），
  // 所以这里直接从 fileName 重新解析「歌名 - 歌手」。
  const namedLike = (song) => {
    const fromFile = splitTitleArtist(basenameWithoutExtension(song.fileName));
    return Boolean(fromFile)
      && normalizeText(fromFile.title) === titleKey
      && normalizeText(fromFile.artist) === artistKey;
  };
  const scoreOf = (entry) => (
    (durationMatches(entry.song, lxItem) ? 100 : 0)
    + (namedLike(entry.song) ? 10 : 0)
    + (candidatePriority[entry.source] || 0)
  );
  const ranked = [...matches].sort((left, right) => scoreOf(right) - scoreOf(left));
  return lxItem.durationSec
    ? ranked.filter((entry) => durationMatches(entry.song, lxItem))
    : ranked;
};

const matchFavorites = (favorites, songs, downloadInfo) => {
  const index = buildSongIndex(songs);
  const hints = buildMissingHints(downloadInfo);
  const matchedIds = [];
  const unmatched = [];
  const shared = [];
  const seenIds = new Set();

  favorites.forEach((favorite) => {
    const lxItem = lxRecord(favorite);
    const candidates = rankCandidates(lxItem, index);
    if (candidates.length === 0) {
      const item = { id: lxItem.id, name: lxItem.title, singer: lxItem.artist };
      const hint = classifyMissing(lxItem, hints);
      if (hint) {
        item.hint = hint;
      }
      unmatched.push(item);
      return;
    }
    // 最优候选被更早的收藏占用时，顺延到下一个合格候选；
    // 所有合格候选都被占用时才算「与其它收藏共用同一个本地文件」。
    const picked = candidates.find((candidate) => !seenIds.has(candidate.song.id)) || null;
    if (!picked) {
      shared.push({ id: lxItem.id, name: lxItem.title, singer: lxItem.artist });
      return;
    }
    seenIds.add(picked.song.id);
    matchedIds.push(picked.song.id);
  });

  return { matchedIds, unmatched, shared };
};

const openDatabase = () => new Promise((resolve, reject) => {
  const request = indexedDB.open(DB_NAME);
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error || new Error('无法打开 Folia 数据库'));
  request.onblocked = () => reject(new Error('Folia 数据库正在被其他操作占用'));
});

const databaseExists = async () => {
  if (!indexedDB.databases) {
    return true;
  }
  const databases = await indexedDB.databases();
  return databases.some((database) => database.name === DB_NAME);
};

const waitForDatabase = async () => {
  const deadline = Date.now() + DB_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await databaseExists()) {
      return;
    }
    await sleep(300);
  }
  throw new Error('等待 Folia 本地数据库超时');
};

const requestResult = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error || new Error('IndexedDB 操作失败'));
});

const readAll = async (database, storeName) => {
  const transaction = database.transaction(storeName, 'readonly');
  return requestResult(transaction.objectStore(storeName).getAll());
};

const readOne = async (database, storeName, key) => {
  const transaction = database.transaction(storeName, 'readonly');
  return requestResult(transaction.objectStore(storeName).get(key));
};

const deleteOne = async (database, storeName, key) => new Promise((resolve, reject) => {
  const transaction = database.transaction(storeName, 'readwrite');
  transaction.objectStore(storeName).delete(key);
  transaction.oncomplete = () => resolve();
  transaction.onerror = () => reject(transaction.error || new Error('IndexedDB 删除失败'));
  transaction.onabort = () => reject(transaction.error || new Error('IndexedDB 删除已取消'));
});

// 同步状态/缺失快照这类小数据存进 Folia 官方 storage（与主进程共享同一份
// mod-data.json）；旧版本曾写进 IndexedDB 的两个键在首次读取时迁移一次，
// 迁移成功后删除旧键（新版本不再往 api_cache 写任何东西）。
const readPersistedState = async (key, database) => {
  const storage = foliumRef && foliumRef.storage ? foliumRef.storage : null;
  if (storage) {
    try {
      const value = await storage.get(key);
      if (value !== undefined) {
        return value;
      }
    } catch {
      // storage 不可用（老宿主/非主窗口）时回落到 IndexedDB。
    }
  }
  if (!database) {
    return undefined;
  }
  try {
    const record = await readOne(database, CACHE_STORE, key);
    if (record && record.data !== undefined) {
      try {
        if (storage) {
          await storage.set(key, record.data);
        }
        await deleteOne(database, CACHE_STORE, key);
      } catch {
        // 迁移失败就继续用旧数据，不影响本次读取。
      }
      return record.data;
    }
  } catch {
    // 读不到就按“没有数据”处理。
  }
  return undefined;
};

// 只写 Folia 官方 storage（folia >=0.7.17 一定有）。写失败必须抛出：
// 不允许悄悄改道写 IndexedDB，否则界面会读到旧快照而毫无提示。
const writePersistedState = async (key, value) => {
  const storage = foliumRef && foliumRef.storage ? foliumRef.storage : null;
  if (!storage) {
    throw new Error('Folia 官方 storage 不可用，无法保存同步状态');
  }
  await storage.set(key, value);
};

// 读取当前收藏歌单的 songIds。
const readFavoriteSongIds = async (database) => {
  const record = await readOne(database, CACHE_STORE, LOCAL_PLAYLISTS_KEY);
  const playlists = Array.isArray(record?.data) ? record.data : [];
  const favorite = playlists.find((playlist) => playlist && playlist.isFavorite) || null;
  return Array.isArray(favorite?.songIds) ? favorite.songIds : [];
};

// 「读-改-写」放进同一个 readwrite 事务：computeNextIds 在事务内读到的最新
// songIds 上同步计算，避免用几秒前的旧快照整体覆盖 Folia 里并发发生的
// 收藏/歌单改动（合并模式下会与最新 songIds 取并集）。
const applyFavoriteUpdate = (database, computeNextIds) => new Promise((resolve, reject) => {
  let settled = false;
  const fail = (error) => {
    if (!settled) {
      settled = true;
      reject(error);
    }
  };
  const transaction = database.transaction(CACHE_STORE, 'readwrite');
  const store = transaction.objectStore(CACHE_STORE);
  const request = store.get(LOCAL_PLAYLISTS_KEY);
  let result = null;
  request.onsuccess = () => {
    const record = request.result;
    const playlists = Array.isArray(record?.data) ? record.data : [];
    const favorite = playlists.find((playlist) => playlist && playlist.isFavorite) || null;
    const previousIds = Array.isArray(favorite?.songIds) ? favorite.songIds : [];
    const nextIds = computeNextIds(previousIds);
    const changed = !sameIds(previousIds, nextIds);
    if (changed) {
      const nextFavorite = makeFavoriteRecord(favorite, nextIds);
      const nextPlaylists = favorite
        ? playlists.map((playlist) => (playlist === favorite ? nextFavorite : playlist))
        : [nextFavorite, ...playlists];
      store.put({
        key: LOCAL_PLAYLISTS_KEY,
        data: nextPlaylists,
        timestamp: Date.now()
      });
    }
    result = { previousIds, nextIds, changed };
  };
  transaction.oncomplete = () => {
    if (!settled) {
      settled = true;
      resolve(result || { previousIds: [], nextIds: [], changed: false });
    }
  };
  transaction.onerror = () => fail(transaction.error || new Error('IndexedDB 写入失败'));
  transaction.onabort = () => fail(transaction.error || new Error('IndexedDB 写入已取消'));
});

// 备份里的歌曲明细：优先给出本地曲库里的展示名，查不到就只留 id。
const songDetailsForIds = (ids, songs) => {
  const songById = new Map(songs.map((song) => [song.id, song]));
  return ids.slice(0, MAX_CHANGE_DETAILS).map((id) => {
    const song = songById.get(id);
    return {
      id,
      title: song ? song.title : '',
      artist: song ? song.artist : ''
    };
  });
};

// 统一构造「变化前快照」备份载荷；同步与回退共用，「回退」也会先记一份，
// 因此回退本身还能再回退。
const buildBackupPayload = ({ beforeIds, afterIds, beforeEntries, afterEntries, reason, mode, songs, extraCounts }) => {
  const beforeSet = new Set(beforeIds);
  const afterSet = new Set(afterIds);
  const addedIds = afterIds.filter((id) => !beforeSet.has(id));
  const removedIds = beforeIds.filter((id) => !afterSet.has(id));
  let addedDetails = songDetailsForIds(addedIds, songs);
  let removedDetails = songDetailsForIds(removedIds, songs);
  let countsAdded = addedIds.length;
  let countsRemoved = removedIds.length;
  let countsPrev = beforeIds.length;
  let countsNext = afterIds.length;

  if (Array.isArray(beforeEntries) && Array.isArray(afterEntries)) {
    const bKeys = new Set(beforeEntries.map((e) => e.key));
    const aKeys = new Set(afterEntries.map((e) => e.key));
    const addedE = afterEntries.filter((e) => !bKeys.has(e.key));
    const removedE = beforeEntries.filter((e) => !aKeys.has(e.key));
    countsAdded = addedE.length;
    countsRemoved = removedE.length;
    countsPrev = beforeEntries.length;
    countsNext = afterEntries.length;
    const toDetail = (e) => ({
      id: e.key,
      title: String(e?.song?.name || e.key || ''),
      artist: Array.isArray(e?.song?.artists) ? e.song.artists.map((a) => a?.name || '').filter(Boolean).join(', ') : '',
    });
    addedDetails = addedE.slice(0, MAX_CHANGE_DETAILS).map(toDetail);
    removedDetails = removedE.slice(0, MAX_CHANGE_DETAILS).map(toDetail);
  }

  return {
    at: new Date().toISOString(),
    reason,
    mode,
    counts: {
      added: countsAdded,
      removed: countsRemoved,
      previous: countsPrev,
      next: countsNext,
      ...(extraCounts || {})
    },
    before: {
      songIds: beforeIds,
      ...(Array.isArray(beforeEntries) ? { entries: beforeEntries } : {}),
    },
    changes: {
      added: addedDetails,
      removed: removedDetails,
      addedTruncated: countsAdded > MAX_CHANGE_DETAILS,
      removedTruncated: countsRemoved > MAX_CHANGE_DETAILS
    }
  };
};

// 模组在同步途中被停用时用它安静地中止，不弹错误提示。
const syncCancelledError = () => {
  const error = new Error('同步已取消（模组已停用）');
  error.syncCancelled = true;
  return error;
};

const isLightColor = (value) => {
  const color = String(value || '').trim();
  let red;
  let green;
  let blue;

  const shortHex = /^#([0-9a-f]{3})$/i.exec(color);
  const longHex = /^#([0-9a-f]{6})$/i.exec(color);
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color);
  if (shortHex) {
    const parts = shortHex[1].split('').map((part) => parseInt(part + part, 16));
    [red, green, blue] = parts;
  } else if (longHex) {
    red = parseInt(longHex[1].slice(0, 2), 16);
    green = parseInt(longHex[1].slice(2, 4), 16);
    blue = parseInt(longHex[1].slice(4, 6), 16);
  } else if (rgb) {
    red = Number(rgb[1]);
    green = Number(rgb[2]);
    blue = Number(rgb[3]);
  } else {
    return false;
  }

  return (red * 299 + green * 587 + blue * 114) / 1000 > 160;
};

// Windows 的默认滚动条不跟随 Folia 主题；用标准 scrollbar-color/width
// 让模组内的滚动区域（同步历史、本地缺失列表）融入深浅色主题。
const applyThemedScrollbar = (element, lightTheme = false) => {
  element.style.setProperty('scrollbar-width', 'thin');
  element.style.setProperty(
    'scrollbar-color',
    `color-mix(in srgb, currentColor ${lightTheme ? 20 : 28}%, transparent) `
      + `color-mix(in srgb, currentColor ${lightTheme ? 6 : 8}%, transparent)`
  );
};

const makeFavoriteRecord = (existing, songIds) => {
  const now = Date.now();
  if (existing) {
    return {
      ...existing,
      name: existing.name || FAVORITE_NAME,
      songIds,
      updatedAt: now,
      isFavorite: true
    };
  }
  return {
    id: `local_playlist_${now}_${Math.random().toString(36).slice(2, 10)}`,
    name: FAVORITE_NAME,
    songIds,
    createdAt: now,
    updatedAt: now,
    isFavorite: true
  };
};

// 「同步历史」的回退入口：把收藏歌单的 songIds 还原为该备份记录的快照。
// 回退前先写一份「当前状态」的备份（reason='restore'），所以回退本身也能
// 再回退；只动收藏歌单本身，其它歌单原地不动，歌单对象的 id/名称/创建时间
// 等元数据保持原样（只有收藏歌单完全不存在时才新建）。
const restoreFavoriteFromBackup = async (folium, entry, options = {}) => {
  const isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false;
  const targetEntries = Array.isArray(entry?.before?.entries) ? entry.before.entries : null;
  const targetIds = Array.isArray(entry?.before?.songIds) ? entry.before.songIds : null;
  if (!targetEntries && !targetIds) {
    throw new Error('这份备份里没有可用的收藏快照');
  }
  const database = await openDatabase();
  try {
    const localSongs = await readAll(database, LOCAL_MUSIC_STORE);
    const currentIds = await readFavoriteSongIds(database);
    const currentFolia = await readFoliaFavoriteEntries();
    const currentEntries = currentFolia ? currentFolia.entries : [];

    if (targetEntries) {
      if (sameEntryKeys(currentEntries, targetEntries)) {
        return { restoredCount: targetEntries.length, changed: false };
      }
      if (isCancelled()) throw syncCancelledError();
      await folium.rpc.call('lx.write-backup', buildBackupPayload({
        beforeIds: currentIds,
        afterIds: targetIds || currentIds,
        beforeEntries: currentEntries,
        afterEntries: targetEntries,
        reason: 'restore',
        mode: currentSyncMode,
        songs: localSongs.map(songRecord),
      }));
      if (isCancelled()) throw syncCancelledError();
      const applied = await applyFoliaFavoriteEntries(() => targetEntries);
      if (targetIds) {
        await applyFavoriteUpdate(database, () => targetIds);
      }
      window.dispatchEvent(new CustomEvent('folia-local-music-updated'));
      return { restoredCount: applied.nextEntries.length, changed: applied.changed };
    }

    if (sameIds(currentIds, targetIds)) {
      return { restoredCount: targetIds.length, changed: false };
    }
    if (isCancelled()) {
      throw syncCancelledError();
    }
    await folium.rpc.call('lx.write-backup', buildBackupPayload({
      beforeIds: currentIds,
      afterIds: targetIds,
      reason: 'restore',
      mode: currentSyncMode,
      songs: localSongs.map(songRecord)
    }));
    if (isCancelled()) {
      throw syncCancelledError();
    }
    const applied = await applyFavoriteUpdate(database, () => targetIds);
    window.dispatchEvent(new CustomEvent('folia-local-music-updated'));
    return { restoredCount: applied.nextIds.length, changed: applied.changed };
  } finally {
    database.close();
  }
};

const sameIds = (left, right) => Array.isArray(left)
  && Array.isArray(right)
  && left.length === right.length
  && left.every((value, index) => value === right[index]);

const dedupeIds = (ids) => {
  const seen = new Set();
  return ids.filter((id) => {
    if (!id || seen.has(id)) {
      return false;
    }
    seen.add(id);
    return true;
  });
};

const normalizeSyncMode = (mode) => mode === SYNC_MODE_MERGE ? SYNC_MODE_MERGE : SYNC_MODE_MIRROR;

const syncModeLabel = (mode) => normalizeSyncMode(mode) === SYNC_MODE_MERGE
  ? '只增加'
  : '完全同步';

// 容器挂在 open ShadowRoot 里：document 级监听器收到的 event.target 会被重定向到宿主节点，
// 判断“点击是否落在我们的控件里”必须通过 composedPath 检查。
const eventPathIncludes = (event, element) => {
  if (!element) {
    return false;
  }
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  return path.includes(element) || (event.target instanceof Node && element.contains(event.target));
};

// 状态文件写的是 UTC ISO 时间；界面里统一换算成本地时间显示。
const formatLocalTimestamp = (value) => {
  const date = new Date(String(value || ''));
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

// 解析用户手动导出的 LX Music 歌单/备份 JSON 或 .lxmc（仅取「我喜欢」或列表条目）
const parseLxExportText = (rawText, targetPlaylistName = DEFAULT_PLAYLIST_NAME) => {
  const cleaned = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) return [];
  let data;
  try {
    data = JSON.parse(cleaned);
  } catch {
    throw new Error('文件不是有效的 JSON / 未加密 LXMC 歌单格式');
  }
  const targetQuery = String(targetPlaylistName || '').trim().toLowerCase();
  const pickList = (obj) => {
    if (Array.isArray(obj)) return obj;
    if (!obj || typeof obj !== 'object') return [];
    if (Array.isArray(obj.userList)) {
      const targetHit = targetQuery
        ? obj.userList.find((pl) => pl && String(pl.name || '').trim().toLowerCase() === targetQuery)
          || obj.userList.find((pl) => pl && String(pl.name || '').trim().toLowerCase().includes(targetQuery))
        : null;
      if (targetHit && Array.isArray(targetHit.list)) return targetHit.list;
      const loveHit = obj.userList.find((pl) => pl && (pl.id === 'love' || pl.name === '我喜欢' || pl.name === 'love'));
      if (loveHit && Array.isArray(loveHit.list)) return loveHit.list;
    }
    if (Array.isArray(obj.list)) return obj.list;
    if (obj.data && typeof obj.data === 'object') {
      if (Array.isArray(obj.data.list)) return obj.data.list;
      if (Array.isArray(obj.data.love)) return obj.data.love;
      if (Array.isArray(obj.data.favorite)) return obj.data.favorite;
    }
    if (Array.isArray(obj.love)) return obj.love;
    if (Array.isArray(obj.favorite)) return obj.favorite;
    if (Array.isArray(obj.songs)) return obj.songs;
    if (Array.isArray(obj.items)) return obj.items;
    if (obj.playList && Array.isArray(obj.playList.love)) return obj.playList.love;
    if (obj.defaultList && Array.isArray(obj.defaultList.list)) return obj.defaultList.list;
    if (Array.isArray(obj.defaultList)) return obj.defaultList;
    return [];
  };
  const rawList = pickList(data);
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name ?? item.title ?? '').trim();
    if (!name) continue;
    const singer = String(item.singer ?? item.artist ?? '').trim();
    const meta = item.meta && typeof item.meta === 'object' ? item.meta : {};
    out.push({
      id: String(item.id ?? item.songmid ?? meta.songId ?? `${name}-${singer}`),
      name,
      singer,
      source: String(item.source ?? ''),
      interval: String(item.interval ?? ''),
      albumName: typeof item.albumName === 'string'
        ? item.albumName
        : (typeof meta.albumName === 'string' ? meta.albumName : ''),
    });
  }
  return out;
};

// 「同步设置」分区的自绘面板：宿主的 select 会弹出 Windows 系统配色的选项列表，
// 这里改用自己的下拉控件（颜色跟随主题），并顺带显示上次同步结果。
const mountSyncSettingsPanel = (folium, container, ctx, hooks = {}) => {
  const isChinese = String(ctx?.locale || '').toLowerCase().startsWith('zh');
  const text = (zh, en) => isChinese ? zh : en;
  const theme = ctx?.getTheme?.() || {};
  const lightTheme = isLightColor(theme.backgroundColor);
  const hoverAlpha = lightTheme ? 10 : 20;
  const activeAlpha = lightTheme ? 8 : 12;
  // 「回退」由 activate 里的 runRestore 统一处理（互斥、撤销备份、日志），
  // 面板只负责按钮状态与二次确认。
  const requestRestore = typeof hooks.requestRestore === 'function' ? hooks.requestRestore : null;
  const pendingArmTimers = new Set();

  const root = document.createElement('div');
  root.style.cssText = 'display:flex;flex-direction:column;gap:10px;color:var(--folium-primary,inherit);font-family:var(--folium-font,inherit);';
  container.replaceChildren(root);

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;align-items:center;gap:10px;font-size:13px;';
  const label = document.createElement('span');
  label.textContent = text('同步模式', 'Sync mode');
  label.style.cssText = 'min-width:64px;opacity:.85;';

  const options = [
    { value: SYNC_MODE_MERGE, label: text('只增加（推荐）', 'Add only (recommended)') },
    { value: SYNC_MODE_MIRROR, label: text('完全同步', 'Full mirror') }
  ];
  const findOption = (value) => (
    options.find((option) => option.value === normalizeSyncMode(value)) || options[0]
  );

  const picker = document.createElement('div');
  picker.style.cssText = 'position:relative;display:inline-flex;';
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('aria-haspopup', 'listbox');
  button.style.cssText = 'display:inline-flex;align-items:center;gap:6px;border:1px solid color-mix(in srgb, currentColor 40%, transparent);border-radius:8px;padding:4px 10px;background:color-mix(in srgb, currentColor 5%, transparent);color:inherit;font:inherit;font-size:13px;line-height:1.4;cursor:pointer;';

  let menuOpen = false;
  let menuElement = null;
  const paintButton = () => {
    button.textContent = `${findOption(ctx.settings.get().mode).label} ▾`;
    button.setAttribute('aria-expanded', menuOpen ? 'true' : 'false');
  };
  const closeMenu = () => {
    menuOpen = false;
    if (menuElement && menuElement.isConnected) {
      menuElement.remove();
    }
    menuElement = null;
    paintButton();
  };
  const openMenu = () => {
    menuOpen = true;
    const menu = document.createElement('div');
    menu.setAttribute('role', 'listbox');
    menu.style.cssText = 'position:absolute;top:calc(100% + 5px);left:0;min-width:100%;z-index:1000;display:flex;flex-direction:column;gap:2px;padding:4px;border-radius:9px;box-sizing:border-box;white-space:nowrap;background:var(--folium-bg,#1b1b1f);border:1px solid color-mix(in srgb, currentColor 28%, transparent);box-shadow:0 8px 22px rgba(0,0,0,0.3);';
    options.forEach((option) => {
      const isActive = option.value === normalizeSyncMode(ctx.settings.get().mode);
      const item = document.createElement('div');
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', isActive ? 'true' : 'false');
      item.textContent = option.label;
      const baseBackground = isActive ? `color-mix(in srgb, currentColor ${activeAlpha}%, transparent)` : 'transparent';
      item.style.cssText = `padding:5px 10px;border-radius:6px;font-size:13px;line-height:1.5;cursor:pointer;user-select:none;${isActive ? 'font-weight:600;' : ''}`;
      item.style.backgroundColor = baseBackground;
      item.addEventListener('mouseenter', () => {
        item.style.backgroundColor = `color-mix(in srgb, currentColor ${hoverAlpha}%, transparent)`;
      });
      item.addEventListener('mouseleave', () => {
        item.style.backgroundColor = baseBackground;
      });
      item.addEventListener('click', () => {
        try {
          ctx.settings.set({ mode: option.value });
        } catch (error) {
          folium.log.warn('切换同步模式失败', error);
        }
        closeMenu();
      });
      menu.append(item);
    });
    picker.append(menu);
    menuElement = menu;
    paintButton();
  };
  button.addEventListener('click', () => {
    if (menuOpen) {
      closeMenu();
    } else {
      openMenu();
    }
  });
  picker.append(button);
  row.append(label, picker);

  const hint = document.createElement('div');
  hint.textContent = text(
    '只增加：只追加收藏，从不删除；完全同步：与 LX 保持一致（会移除 LX 里没有的收藏）。更改立即保存，不会自动同步。',
    'Add only: append, never remove. Full mirror: match LX exactly (removes favorites missing from LX). Changes save immediately without syncing.'
  );
  hint.style.cssText = 'font-size:12px;line-height:1.55;opacity:.62;';

  const statusLine = document.createElement('div');
  statusLine.style.cssText = 'font-size:12px;line-height:1.5;opacity:.78;';
  const refreshStatus = () => {
    if (folium.env.context !== 'main') {
      statusLine.remove();
      return;
    }
    folium.rpc.call('lx.read-status').then((status) => {
      if (!status || status.ok === null || status.ok === undefined) {
        statusLine.textContent = text('还没有同步记录；点进度条旁的按钮可以立即同步。', 'No sync yet; use the button next to the progress bar.');
        return;
      }
      const time = formatLocalTimestamp(status.at);
      statusLine.textContent = text(
        `上次同步：${status.ok ? '成功' : '失败'} · 匹配 ${status.matchedCount || 0}/${status.sourceCount || 0} · 缺失 ${status.unmatchedCount || 0}${time ? ` · ${time}` : ''}`,
        `Last sync: ${status.ok ? 'ok' : 'failed'} · matched ${status.matchedCount || 0}/${status.sourceCount || 0} · missing ${status.unmatchedCount || 0}${time ? ` · ${time}` : ''}`
      );
    }).catch(() => undefined);
  };
  refreshStatus();

  const onDocumentPointerDown = (event) => {
    if (menuOpen && !eventPathIncludes(event, picker)) {
      closeMenu();
    }
  };
  const onDocumentKeyDown = (event) => {
    if (event.key === 'Escape') {
      closeMenu();
    }
  };
  const onSyncUpdated = () => {
    refreshStatus();
    if (historyOpen) {
      historyEntries = null;
      void loadHistory();
    }
  };
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  document.addEventListener('keydown', onDocumentKeyDown);
  window.addEventListener('lx-favorites-sync-updated', onSyncUpdated);
  window.addEventListener('lx-favorites-sync-finished', onSyncUpdated);
  const offSettings = typeof ctx?.settings?.onChange === 'function'
    ? ctx.settings.onChange(() => paintButton())
    : () => undefined;
  paintButton();

  // —— 同步历史（折叠区）：列出每次真实变化，可任选一条回退 ——
  const historyWrap = document.createElement('div');
  historyWrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;border-top:1px solid color-mix(in srgb, currentColor 14%, transparent);padding-top:10px;';

  const historyHeader = document.createElement('button');
  historyHeader.type = 'button';
  historyHeader.style.cssText = 'display:flex;align-items:center;gap:6px;border:0;padding:2px 0;background:none;color:inherit;font:inherit;font-size:13px;cursor:pointer;text-align:left;';

  const historyBody = document.createElement('div');
  historyBody.style.cssText = 'display:none;flex-direction:column;gap:6px;max-height:250px;overflow:auto;padding-right:2px;';
  applyThemedScrollbar(historyBody, lightTheme);

  let historyOpen = false;
  let historyEntries = null;
  let historyError = '';

  const reasonLabel = (reason) => (
    reason === 'startup' ? text('启动自动', 'Startup')
      : reason === 'restore' ? text('回退', 'Restore')
        : text('手动', 'Manual')
  );
  const modeLabelOf = (mode) => (
    normalizeSyncMode(mode) === SYNC_MODE_MERGE ? text('只增加', 'Add only') : text('完全同步', 'Mirror')
  );
  const songLabel = (song) => `${song.title || song.id || '?'}${song.artist ? ` - ${song.artist}` : ''}`;

  const makeSmallButton = (label) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.style.cssText = 'border:1px solid color-mix(in srgb, currentColor 45%, transparent);border-radius:7px;padding:3px 9px;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:12px;line-height:1.3;flex:none;';
    return element;
  };

  const renderHistory = () => {
    historyHeader.textContent = historyOpen
      ? text('同步历史 ▾', 'Sync history ▾')
      : text('同步历史 ▸', 'Sync history ▸');
    historyBody.style.display = historyOpen ? 'flex' : 'none';
    historyBody.replaceChildren();
    if (!historyOpen) {
      return;
    }
    if (historyError) {
      const errorLine = document.createElement('div');
      errorLine.textContent = text(`读取历史失败：${historyError}`, `Failed to load history: ${historyError}`);
      errorLine.style.cssText = 'font-size:12px;opacity:.8;';
      historyBody.append(errorLine);
      return;
    }
    if (!historyEntries || historyEntries.length === 0) {
      const emptyLine = document.createElement('div');
      emptyLine.textContent = text('还没有同步历史；收藏发生变化时会自动记录。', 'No history yet; records appear when favorites change.');
      emptyLine.style.cssText = 'font-size:12px;opacity:.7;';
      historyBody.append(emptyLine);
      return;
    }

    historyEntries.forEach((entry) => {
      const counts = entry.counts || { added: 0, removed: 0 };
      const timeText = formatLocalTimestamp(entry.at) || entry.at;
      const card = document.createElement('div');
      card.style.cssText = 'display:flex;flex-direction:column;gap:6px;border-radius:9px;padding:8px 10px;background:color-mix(in srgb, currentColor 6%, transparent);';

      const head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;gap:10px;font-size:12px;line-height:1.4;';

      const info = document.createElement('div');
      info.style.cssText = 'flex:1;min-width:0;display:flex;flex-wrap:wrap;gap:4px 8px;align-items:baseline;cursor:pointer;user-select:none;';
      const headLine = document.createElement('span');
      headLine.textContent = `${timeText} · ${reasonLabel(entry.reason)} · ${modeLabelOf(entry.mode)}`;
      headLine.style.cssText = 'opacity:.9;';
      const delta = document.createElement('span');
      delta.textContent = `+${counts.added || 0} / -${counts.removed || 0}`;
      delta.style.cssText = 'font-weight:600;opacity:.95;';
      const toggleHint = document.createElement('span');
      toggleHint.textContent = '▸';
      toggleHint.style.cssText = 'opacity:.55;';
      info.append(headLine, delta, toggleHint);

      const details = document.createElement('div');
      details.style.cssText = 'display:none;flex-direction:column;gap:3px;font-size:12px;line-height:1.5;opacity:.85;';
      const fillDetails = () => {
        if (details.childElementCount > 0) {
          return;
        }
        const changes = entry.changes;
        const added = Array.isArray(changes?.added) ? changes.added : [];
        const removed = Array.isArray(changes?.removed) ? changes.removed : [];
        if (added.length === 0 && removed.length === 0) {
          const line = document.createElement('div');
          line.textContent = text('（这份备份来自旧版本，没有明细记录）', '(Older backup: no details recorded.)');
          line.style.opacity = '.65';
          details.append(line);
          return;
        }
        if (added.length > 0) {
          const line = document.createElement('div');
          line.textContent = `${text('新增', 'Added')}（${counts.added ?? added.length}）：${added.map(songLabel).join('、')}${changes.addedTruncated ? text(' 等', ' …') : ''}`;
          details.append(line);
        }
        if (removed.length > 0) {
          const line = document.createElement('div');
          line.textContent = `${text('移除', 'Removed')}（${counts.removed ?? removed.length}）：${removed.map(songLabel).join('、')}${changes.removedTruncated ? text(' 等', ' …') : ''}`;
          details.append(line);
        }
      };
      info.addEventListener('click', () => {
        const visible = details.style.display !== 'none';
        if (!visible) {
          fillDetails();
        }
        details.style.display = visible ? 'none' : 'flex';
        toggleHint.textContent = visible ? '▸' : '▾';
      });

      const restoreButton = makeSmallButton(text('回退', 'Restore'));
      let armed = false;
      let armTimer = null;
      const resetArm = () => {
        armed = false;
        if (armTimer !== null) {
          window.clearTimeout(armTimer);
          pendingArmTimers.delete(armTimer);
          armTimer = null;
        }
        restoreButton.textContent = text('回退', 'Restore');
        restoreButton.style.fontWeight = '500';
      };
      restoreButton.addEventListener('click', () => {
        if (restoreButton.disabled) {
          return;
        }
        if (!armed) {
          armed = true;
          restoreButton.textContent = text('确认回退?', 'Confirm?');
          restoreButton.style.fontWeight = '700';
          armTimer = window.setTimeout(() => {
            pendingArmTimers.delete(armTimer);
            armTimer = null;
            resetArm();
          }, 4000);
          pendingArmTimers.add(armTimer);
          return;
        }
        resetArm();
        if (!requestRestore) {
          folium.ui.toast(text('当前环境不支持回退', 'Restore is unavailable here'), { type: 'error', durationMs: 6000 });
          return;
        }
        restoreButton.disabled = true;
        restoreButton.style.opacity = '0.55';
        void (async () => {
          try {
            await requestRestore(entry, timeText);
          } finally {
            restoreButton.disabled = false;
            restoreButton.style.opacity = '1';
          }
        })();
      });

      head.append(info, restoreButton);
      card.append(head, details);
      historyBody.append(card);
    });
  };

  const loadHistory = async () => {
    try {
      const list = await folium.rpc.call('lx.read-backup-list');
      historyEntries = Array.isArray(list) ? list : [];
      historyError = '';
    } catch (error) {
      historyEntries = [];
      historyError = error.message;
    }
    renderHistory();
  };

  historyHeader.addEventListener('click', () => {
    historyOpen = !historyOpen;
    if (historyOpen && historyEntries === null) {
      historyHeader.textContent = text('同步历史 ▾', 'Sync history ▾');
      historyBody.style.display = 'flex';
      historyBody.replaceChildren();
      const loadingLine = document.createElement('div');
      loadingLine.textContent = text('加载中…', 'Loading…');
      loadingLine.style.cssText = 'font-size:12px;opacity:.7;';
      historyBody.append(loadingLine);
      void loadHistory();
      return;
    }
    renderHistory();
  });
  renderHistory();
  historyWrap.append(historyHeader, historyBody);

  // 数据来源与源歌单选择（默认 Navidrome 03 歌单）
  const sourceRow = document.createElement('div');
  sourceRow.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;font-size:13px;';
  const sourceLabel = document.createElement('span');
  sourceLabel.textContent = text('数据来源', 'Source');
  sourceLabel.style.cssText = 'min-width:64px;opacity:.85;';
  const sourceSelect = document.createElement('select');
  sourceSelect.style.cssText = 'border:1px solid color-mix(in srgb, currentColor 35%, transparent);border-radius:8px;padding:4px 8px;background:color-mix(in srgb, currentColor 6%, transparent);color:inherit;font:inherit;font-size:12.5px;';
  [
    ['auto', text('自动（优先 Navidrome 歌单）', 'Auto (Navidrome first)')],
    ['navidrome', text('Navidrome 歌单', 'Navidrome playlist')],
    ['lx-db', text('本地 LX 数据库', 'Local LX DB')],
    ['imported', text('手动导入文件', 'Imported file')],
  ].forEach(([val, lbl]) => {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = lbl;
    opt.style.color = '#111';
    sourceSelect.append(opt);
  });
  sourceSelect.value = normalizeSourceType(currentSourceType);
  sourceSelect.addEventListener('change', () => {
    currentSourceType = normalizeSourceType(sourceSelect.value);
    void folium.rpc.call('lx.write-settings', { sourceType: currentSourceType, playlistName: currentPlaylistName }).catch(() => undefined);
  });
  sourceRow.append(sourceLabel, sourceSelect);

  const plRow = document.createElement('div');
  plRow.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;font-size:13px;';
  const plLabel = document.createElement('span');
  plLabel.textContent = text('源歌单', 'Playlist');
  plLabel.style.cssText = 'min-width:64px;opacity:.85;';
  const plInput = document.createElement('input');
  plInput.type = 'text';
  plInput.value = currentPlaylistName;
  plInput.placeholder = '03';
  plInput.style.cssText = 'width:110px;border:1px solid color-mix(in srgb, currentColor 35%, transparent);border-radius:8px;padding:4px 8px;background:color-mix(in srgb, currentColor 6%, transparent);color:inherit;font:inherit;font-size:12.5px;';
  plInput.addEventListener('change', () => {
    currentPlaylistName = normalizePlaylistName(plInput.value);
    plInput.value = currentPlaylistName;
    void folium.rpc.call('lx.write-settings', { sourceType: currentSourceType, playlistName: currentPlaylistName }).catch(() => undefined);
  });
  const loadPlBtn = document.createElement('button');
  loadPlBtn.type = 'button';
  loadPlBtn.textContent = text('读取歌单', 'Load playlists');
  loadPlBtn.style.cssText = 'border:1px solid color-mix(in srgb, currentColor 35%, transparent);border-radius:8px;padding:4px 9px;background:color-mix(in srgb, currentColor 6%, transparent);color:inherit;font:inherit;font-size:12px;cursor:pointer;';
  const plPills = document.createElement('div');
  plPills.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';
  loadPlBtn.addEventListener('click', async () => {
    loadPlBtn.disabled = true;
    loadPlBtn.style.opacity = '0.55';
    plPills.replaceChildren();
    try {
      const res = await folium.rpc.call('lx.list-navidrome-playlists', { navidromeConfig: readNavidromeConfigFromStorage() });
      const list = Array.isArray(res?.playlists) ? res.playlists : [];
      if (!res?.configured) {
        plPills.textContent = text('请先在设置中连接 Navidrome 服务器', 'Connect Navidrome server in Settings first');
        plPills.style.fontSize = '11.5px';
        plPills.style.opacity = '.7';
      } else if (list.length === 0) {
        plPills.textContent = res?.error || text('Navidrome 中暂无歌单', 'No playlists found in Navidrome');
        plPills.style.fontSize = '11.5px';
        plPills.style.opacity = '.7';
      } else {
        list.forEach((pl) => {
          const pill = document.createElement('button');
          pill.type = 'button';
          pill.textContent = `${pl.name} (${pl.songCount || 0}首)`;
          const active = String(pl.name || '').trim().toLowerCase() === currentPlaylistName.toLowerCase();
          pill.style.cssText = `border:1px solid color-mix(in srgb, currentColor ${active ? 65 : 30}%, transparent);border-radius:999px;padding:2px 9px;background:color-mix(in srgb, currentColor ${active ? 18 : 6}%, transparent);color:inherit;font:inherit;font-size:11.5px;cursor:pointer;`;
          pill.addEventListener('click', () => {
            currentPlaylistName = normalizePlaylistName(pl.name);
            plInput.value = currentPlaylistName;
            void folium.rpc.call('lx.write-settings', { sourceType: 'navidrome', playlistName: currentPlaylistName }).catch(() => undefined);
            sourceSelect.value = 'navidrome';
            currentSourceType = 'navidrome';
            plPills.querySelectorAll('button').forEach((b) => { b.style.fontWeight = b === pill ? '700' : '400'; });
          });
          plPills.append(pill);
        });
      }
    } catch (err) {
      plPills.textContent = String(err?.message || err);
      plPills.style.fontSize = '11.5px';
      plPills.style.opacity = '.7';
    } finally {
      loadPlBtn.disabled = false;
      loadPlBtn.style.opacity = '1';
    }
  });
  plRow.append(plLabel, plInput, loadPlBtn);

  const importInput = document.createElement('input');
  importInput.type = 'file';
  importInput.accept = '.json,.lxmc,application/json';
  importInput.style.display = 'none';
  const syncNowButton = document.createElement('button');
  syncNowButton.type = 'button';
  syncNowButton.textContent = text('立即同步', 'Sync now');
  syncNowButton.style.cssText = 'border:1px solid color-mix(in srgb, currentColor 52%, transparent);border-radius:8px;padding:4px 12px;background:color-mix(in srgb, currentColor 14%, transparent);color:inherit;font:inherit;font-size:12px;font-weight:600;line-height:1.4;cursor:pointer;';
  syncNowButton.addEventListener('click', () => {
    currentPlaylistName = normalizePlaylistName(plInput.value);
    void folium.rpc.call('lx.write-settings', { sourceType: currentSourceType, playlistName: currentPlaylistName }).catch(() => undefined);
    window.dispatchEvent(new CustomEvent('lx-favorites-sync-request'));
  });
  const importButton = document.createElement('button');
  importButton.type = 'button';
  importButton.textContent = text('导入 LX 收藏 (.json/.lxmc)', 'Import LX favorites (.json/.lxmc)');
  importButton.style.cssText = 'border:1px solid color-mix(in srgb, currentColor 38%, transparent);border-radius:8px;padding:4px 10px;background:color-mix(in srgb, currentColor 6%, transparent);color:inherit;font:inherit;font-size:12px;line-height:1.4;cursor:pointer;align-self:flex-start;';
  importButton.addEventListener('click', () => {
    importInput.value = '';
    importInput.click();
  });
  importInput.addEventListener('change', async () => {
    const file = importInput.files && importInput.files[0];
    if (!file) return;
    importButton.disabled = true;
    importButton.style.opacity = '0.55';
    try {
      const rawText = await file.text();
      const items = parseLxExportText(rawText, currentPlaylistName);
      if (items.length === 0) {
        throw new Error(text('未在文件中找到 LX 收藏歌曲条目', 'No LX favorite entries found in file'));
      }
      const res = await folium.rpc.call('lx.import-favorites', { items });
      if (res && res.ok === false) {
        throw new Error(res.error || text('保存导入文件失败', 'Failed to save imported list'));
      }
      folium.ui.toast(
        text(`已导入 ${items.length} 首 LX 收藏，正在尝试同步…`, `Imported ${items.length} LX favorites, syncing…`),
        { type: 'success', durationMs: 6000 }
      );
      window.dispatchEvent(new CustomEvent('lx-favorites-sync-request'));
    } catch (error) {
      folium.ui.toast(
        text(`导入失败：${error.message}`, `Import failed: ${error.message}`),
        { type: 'error', durationMs: 8000 }
      );
    } finally {
      importButton.disabled = false;
      importButton.style.opacity = '1';
    }
  });
  const importRow = document.createElement('div');
  importRow.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;';
  importRow.append(syncNowButton, importButton, importInput);
  const importHint = document.createElement('div');
  importHint.textContent = text(
    '默认直接同步 Navidrome「03」歌单（可直接写入「我喜欢的音乐」）；也可切换本地 lx.data.db 或手动导入 JSON / 未加密 .lxmc。',
    'Defaults to Navidrome playlist "03" (synced into Liked Songs). Switch to local lx.data.db or import JSON / unencrypted .lxmc anytime.'
  );
  importHint.style.cssText = 'font-size:11.5px;line-height:1.45;opacity:.58;';

  root.append(row, hint, sourceRow, plRow, plPills, importRow, importHint, historyWrap, statusLine);

  return () => {
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    document.removeEventListener('keydown', onDocumentKeyDown);
    window.removeEventListener('lx-favorites-sync-updated', onSyncUpdated);
    window.removeEventListener('lx-favorites-sync-finished', onSyncUpdated);
    pendingArmTimers.forEach((timer) => window.clearTimeout(timer));
    pendingArmTimers.clear();
    offSettings();
    closeMenu();
  };
};

const countMissingHints = (unmatched) => {
  let downloaded = 0;
  let maybe = 0;
  unmatched.forEach((item) => {
    if (item?.hint === 'downloaded') {
      downloaded += 1;
    } else if (item?.hint === 'scan-maybe') {
      maybe += 1;
    }
  });
  return { downloaded, maybe };
};

const syncOnce = async (folium, reason, options = {}) => {
  const isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false;
  const allowMirrorRemoval = typeof options.allowMirrorRemoval === 'function'
    ? options.allowMirrorRemoval
    : () => false;
  await syncModeReady.catch(() => undefined);
  if (isCancelled()) {
    throw syncCancelledError();
  }
  await waitForDatabase();
  const database = await openDatabase();
  try {
    const navidromeConfig = readNavidromeConfigFromStorage();
    const favoriteResponse = await folium.rpc.call('lx.read-favorites', {
      navidromeConfig,
      sourceType: currentSourceType,
      playlistName: currentPlaylistName,
    });
    if (favoriteResponse && favoriteResponse.found === false) {
      if (reason === 'startup') {
        return { skipped: true, reason: favoriteResponse.reason || 'no-db' };
      }
      const noDbErr = new Error(
        favoriteResponse.reason === 'playlist-not-found'
          ? `Navidrome 中未找到名为「${favoriteResponse.playlistName || currentPlaylistName}」的歌单`
          : favoriteResponse.reason === 'no-navidrome'
            ? '未连接 Navidrome 服务器；请先在设置中登录 Navidrome，或改用手动导入文件'
            : '未检测到本机 LX Music 数据库或 Navidrome「03」歌单；请连接 Navidrome 或在「同步设置」中导入 .json/.lxmc'
      );
      noDbErr.isNoDb = true;
      throw noDbErr;
    }

    const isNavidromeSource = favoriteResponse?.source === 'navidrome';
    const resolvedPlaylistName = String(favoriteResponse?.playlistName || currentPlaylistName || '03');
    const localSongs = await readAll(database, LOCAL_MUSIC_STORE);
    const localSongList = Array.isArray(localSongs) ? localSongs : [];
    const localSongById = new Map(localSongList.map((s) => [String(s.id), s]));

    const favorites = Array.isArray(favoriteResponse?.items) ? favoriteResponse.items : [];
    if (favorites.length === 0) {
      throw new Error(`歌单「${resolvedPlaylistName}」为空，已停止同步以避免清空 Folia 收藏`);
    }
    if (!isNavidromeSource && localSongList.length === 0) {
      throw new Error('Folia 本地曲库为空，请先导入本地音乐或切换数据来源为 Navidrome 歌单');
    }

    const songs = localSongList.map(songRecord);
    const { matchedIds, unmatched: rawUnmatched, shared } = localSongList.length > 0
      ? matchFavorites(favorites, songs, favoriteResponse)
      : { matchedIds: [], unmatched: favorites.map((f) => ({ id: String(f.id || ''), name: String(f.name || ''), singer: String(f.singer || '') })), shared: [] };

    const nowTs = Date.now();
    const matchedEntries = [];
    const finalUnmatched = [];
    const seenEntryKeys = new Set();
    const localIndex = buildSongIndex(songs);
    const hints = buildMissingHints(favoriteResponse);
    const usedLocalIds = new Set();

    if (isNavidromeSource) {
      favorites.forEach((favorite) => {
        const lxItem = lxRecord(favorite);
        const candidates = localSongList.length > 0 ? rankCandidates(lxItem, localIndex) : [];
        const picked = candidates.find((c) => !usedLocalIds.has(c.song.id)) || null;
        if (picked) {
          usedLocalIds.add(picked.song.id);
          const rawSong = localSongById.get(picked.song.id);
          if (rawSong) {
            const entry = buildLocalFoliaEntry(rawSong, nowTs);
            if (!seenEntryKeys.has(entry.key)) {
              seenEntryKeys.add(entry.key);
              matchedEntries.push(entry);
            }
            return;
          }
        }
        if (favorite.navidromeTrack && favorite.navidromeTrack.id) {
          const entry = buildNavidromeFoliaEntry(favorite.navidromeTrack, nowTs);
          if (!seenEntryKeys.has(entry.key)) {
            seenEntryKeys.add(entry.key);
            matchedEntries.push(entry);
          }
          return;
        }
        const missItem = { id: lxItem.id, name: lxItem.title, singer: lxItem.artist };
        const hint = classifyMissing(lxItem, hints);
        if (hint) missItem.hint = hint;
        finalUnmatched.push(missItem);
      });
    } else {
      matchedIds.forEach((songId) => {
        const rawSong = localSongById.get(String(songId));
        if (!rawSong) return;
        const entry = buildLocalFoliaEntry(rawSong, nowTs);
        if (!seenEntryKeys.has(entry.key)) {
          seenEntryKeys.add(entry.key);
          matchedEntries.push(entry);
        }
      });
      finalUnmatched.push(...rawUnmatched);
    }

    const effectiveMatchedCount = isNavidromeSource ? matchedEntries.length : matchedIds.length;
    if (effectiveMatchedCount === 0) {
      throw new Error('没有匹配到可同步的歌曲，已停止同步');
    }
    if (isCancelled()) {
      throw syncCancelledError();
    }

    const syncMode = normalizeSyncMode(currentSyncMode);
    const previousState = await readPersistedState(SYNC_STATE_KEY, database);
    const lastMatchedCount = Number(previousState?.lastMatchedCount) || 0;
    if (
      syncMode === SYNC_MODE_MIRROR
      && reason === 'startup'
      && lastMatchedCount >= 60
      && effectiveMatchedCount < lastMatchedCount * 0.6
    ) {
      throw new Error(`匹配结果异常下降（上次 ${lastMatchedCount} 首、本次 ${effectiveMatchedCount} 首），已中止自动完全同步以免误删收藏；如确认无误，请手动执行同步。`);
    }

    const currentFolia = await readFoliaFavoriteEntries();
    const plannedPreviousEntries = currentFolia ? currentFolia.entries : [];
    const plannedNextEntries = syncMode === SYNC_MODE_MERGE
      ? dedupeEntries([...plannedPreviousEntries, ...matchedEntries])
      : matchedEntries;
    const plannedAfterEntryKeys = new Set(plannedNextEntries.map((e) => e.key));
    const plannedRemovedEntries = plannedPreviousEntries.filter((e) => !plannedAfterEntryKeys.has(e.key));

    const plannedPreviousIds = await readFavoriteSongIds(database);
    const plannedNextIds = syncMode === SYNC_MODE_MERGE
      ? dedupeIds([...plannedPreviousIds, ...matchedIds])
      : matchedIds;
    const plannedAfterSet = new Set(plannedNextIds);
    const plannedRemovedIds = plannedPreviousIds.filter((id) => !plannedAfterSet.has(id));
    const plannedRemovedCount = currentFolia ? plannedRemovedEntries.length : plannedRemovedIds.length;

    if (
      syncMode === SYNC_MODE_MIRROR
      && reason !== 'startup'
      && plannedRemovedCount > 0
      && !allowMirrorRemoval()
    ) {
      const confirmError = new Error(`本次「完全同步」会移除 ${plannedRemovedCount} 首源歌单里没有的收藏`);
      confirmError.needsMirrorConfirm = true;
      confirmError.removedCount = plannedRemovedCount;
      throw confirmError;
    }

    const foliaChanged = currentFolia ? !sameEntryKeys(plannedPreviousEntries, plannedNextEntries) : false;
    const legacyChanged = matchedIds.length > 0 ? !sameIds(plannedPreviousIds, plannedNextIds) : false;

    if (foliaChanged || legacyChanged) {
      await folium.rpc.call('lx.write-backup', buildBackupPayload({
        beforeIds: plannedPreviousIds,
        afterIds: plannedNextIds,
        beforeEntries: currentFolia ? plannedPreviousEntries : undefined,
        afterEntries: currentFolia ? plannedNextEntries : undefined,
        reason,
        mode: syncMode,
        songs,
        extraCounts: {
          source: favorites.length,
          matched: effectiveMatchedCount,
          unmatched: finalUnmatched.length
        }
      }));
    }
    if (isCancelled()) {
      throw syncCancelledError();
    }

    let foliaResult = null;
    try {
      foliaResult = await applyFoliaFavoriteEntries((prevEntries) => (
        syncMode === SYNC_MODE_MERGE
          ? dedupeEntries([...prevEntries, ...matchedEntries])
          : matchedEntries
      ));
    } catch (foliaErr) {
      folium.log.warn('写入 FoliaPlaylistsDB 失败，尝试仅更新本地收藏', foliaErr);
    }

    const appliedLegacy = matchedIds.length > 0
      ? await applyFavoriteUpdate(database, (previousIds) => (
        syncMode === SYNC_MODE_MERGE
          ? dedupeIds([...previousIds, ...matchedIds])
          : matchedIds
      ))
      : { previousIds: plannedPreviousIds, nextIds: plannedPreviousIds, changed: false };

    const changed = Boolean(foliaResult?.changed || appliedLegacy.changed);
    if (changed) {
      window.dispatchEvent(new CustomEvent('folia-local-music-updated'));
    }

    const beforeKeys = new Set((foliaResult?.previousEntries || []).map((e) => e.key));
    const afterKeys = new Set((foliaResult?.nextEntries || []).map((e) => e.key));
    const addedCount = foliaResult
      ? foliaResult.nextEntries.filter((e) => !beforeKeys.has(e.key)).length
      : appliedLegacy.nextIds.filter((id) => !new Set(appliedLegacy.previousIds).has(id)).length;
    const removedCount = foliaResult
      ? foliaResult.previousEntries.filter((e) => !afterKeys.has(e.key)).length
      : appliedLegacy.previousIds.filter((id) => !new Set(appliedLegacy.nextIds).has(id)).length;

    const hintCounts = countMissingHints(finalUnmatched);
    const roots = Array.isArray(favoriteResponse?.downloadRoots) ? favoriteResponse.downloadRoots : [];
    const summary = {
      reason,
      mode: syncMode,
      source: favoriteResponse?.source || 'lx-db',
      playlistName: resolvedPlaylistName,
      sourceCount: favorites.length,
      localSongCount: localSongList.length,
      matchedCount: effectiveMatchedCount,
      unmatchedCount: finalUnmatched.length,
      sharedCount: shared.length,
      previousCount: foliaResult ? foliaResult.previousEntries.length : appliedLegacy.previousIds.length,
      nextCount: foliaResult ? foliaResult.nextEntries.length : appliedLegacy.nextIds.length,
      addedCount,
      removedCount,
      changed,
      downloadedMissingCount: hintCounts.downloaded,
      scanMaybeMissingCount: hintCounts.maybe,
      unmatched: finalUnmatched.slice(0, 30),
      shared: shared.slice(0, 30),
      databasePath: favoriteResponse?.databasePath || '',
      downloadRoots: roots.slice(0, MAX_STATUS_ROOTS)
    };

    try {
      await writePersistedState(MISSING_SNAPSHOT_KEY, {
        at: new Date().toISOString(),
        mode: syncMode,
        sourceCount: favorites.length,
        matchedCount: effectiveMatchedCount,
        missingCount: finalUnmatched.length,
        sharedCount: shared.length,
        itemsTruncated: finalUnmatched.length > MAX_SNAPSHOT_ITEMS,
        items: finalUnmatched.slice(0, MAX_SNAPSHOT_ITEMS)
      });
    } catch (error) {
      folium.log.warn('写入缺失快照失败', error);
      if (!isCancelled()) {
        folium.ui.toast(`同步已完成，但缺失快照写入失败（Folia storage 上限 1 MB）：${error.message}`, { type: 'info', durationMs: 9000 });
      }
      await folium.rpc.call('lx.append-log', {
        level: 'warn',
        message: '写入缺失快照失败',
        details: { error: error.message }
      }).catch(() => undefined);
    }
    try {
      await writePersistedState(SYNC_STATE_KEY, {
        lastMatchedCount: effectiveMatchedCount,
        lastSyncAt: Date.now(),
        lastPlaylistName: resolvedPlaylistName,
        lastSource: summary.source,
      });
    } catch (error) {
      await folium.rpc.call('lx.append-log', {
        level: 'warn',
        message: '写入同步状态失败',
        details: { error: error.message }
      }).catch(() => undefined);
    }
    window.dispatchEvent(new CustomEvent('lx-favorites-sync-updated'));
    await folium.rpc.call('lx.append-log', {
      level: 'info',
      message: 'LX 收藏同步完成',
      details: summary
    });

    return summary;
  } finally {
    database.close();
  }
};

const mountMissingPanel = (container, ctx) => {
  let disposed = false;
  let sortMode = 'title';
  let sortMenuOpen = false;
  let sortMenuElement = null;
  let sortPickerElement = null;
  let syncState = 'idle';
  let feedback = '';
  const isChinese = String(ctx?.locale || '').toLowerCase().startsWith('zh');
  const text = (zh, en) => isChinese ? zh : en;
  const collator = new Intl.Collator(['zh-CN', 'en'], { numeric: true, sensitivity: 'base' });
  const root = document.createElement('div');
  root.style.cssText = 'display:flex;flex-direction:column;gap:12px;width:100%;box-sizing:border-box;padding:14px;';
  container.replaceChildren(root);

  const makeButton = (label, handler) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.style.cssText = 'border:1px solid currentColor;border-radius:7px;padding:4px 8px;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:12px;line-height:1.2;font-weight:500;';
    button.addEventListener('click', handler);
    return button;
  };

  const closeSortMenu = () => {
    if (!sortMenuOpen) {
      return;
    }
    sortMenuOpen = false;
    if (sortMenuElement && sortMenuElement.isConnected) {
      sortMenuElement.remove();
    }
    sortMenuElement = null;
  };

  const render = async () => {
    if (disposed) {
      return;
    }
    const theme = ctx?.getTheme?.() || {};
    root.style.color = theme.primaryColor || '#e8e8ec';
    root.style.colorScheme = isLightColor(theme.backgroundColor) ? 'light' : 'dark';

    let snapshot = null;
    let error = null;
    try {
      const database = await openDatabase();
      try {
        snapshot = await readPersistedState(MISSING_SNAPSHOT_KEY, database);
      } finally {
        database.close();
      }
    } catch (renderError) {
      error = renderError;
    }
    if (disposed) {
      return;
    }

    root.replaceChildren();
    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;';
    const title = document.createElement('div');
    title.textContent = text('本地缺失歌曲', 'Missing Local Songs');
    title.style.cssText = 'font-size:15px;font-weight:600;';
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;';
    const syncButton = makeButton(
      syncState === 'syncing' ? text('同步中…', 'Syncing…') : text('重新同步', 'Sync now'),
      () => {
        if (syncState === 'syncing') {
          return;
        }
        syncState = 'syncing';
        safeRender();
        window.dispatchEvent(new CustomEvent('lx-favorites-sync-request'));
      }
    );
    if (syncState === 'syncing') {
      syncButton.disabled = true;
      syncButton.style.opacity = '0.55';
      syncButton.style.cursor = 'default';
    }
    actions.append(syncButton);
    header.append(title, actions);
    root.append(header);

    if (error) {
      const message = document.createElement('div');
      message.textContent = `${text('读取失败', 'Failed to read')}：${error.message}`;
      message.style.cssText = 'font-size:13px;opacity:.8;';
      root.append(message);
      return;
    }

    if (!snapshot) {
      const empty = document.createElement('div');
      empty.textContent = text('还没有同步结果，请先执行一次同步。', 'No sync result yet. Run a sync first.');
      empty.style.cssText = 'font-size:13px;opacity:.75;';
      root.append(empty);
      return;
    }

    const items = Array.isArray(snapshot.items) ? snapshot.items : [];
    const missingCount = Number.isFinite(Number(snapshot.missingCount))
      ? Number(snapshot.missingCount)
      : items.length;
    const summary = document.createElement('div');
    summary.textContent = text(
      missingCount === 0
        ? `LX 收藏 ${snapshot.sourceCount || 0} 首，匹配 ${snapshot.matchedCount || 0} 首，没有缺失喵~`
        : `LX 收藏 ${snapshot.sourceCount || 0} 首，匹配 ${snapshot.matchedCount || 0} 首，缺失 ${missingCount} 首喵~`,
      missingCount === 0
        ? `LX favorites ${snapshot.sourceCount || 0}, matched ${snapshot.matchedCount || 0}, no missing songs.`
        : `LX favorites ${snapshot.sourceCount || 0}, matched ${snapshot.matchedCount || 0}, missing ${missingCount}.`
    );
    summary.style.cssText = 'font-size:12px;opacity:.72;';
    root.append(summary);

    const downloadedCount = items.filter((item) => item?.hint === 'downloaded').length;
    const maybeCount = items.filter((item) => item?.hint === 'scan-maybe').length;
    if (downloadedCount > 0 || maybeCount > 0) {
      const hintLine = document.createElement('div');
      hintLine.style.cssText = 'font-size:12px;line-height:1.6;opacity:.88;padding:8px 10px;border-radius:8px;background:color-mix(in srgb, currentColor 8%, transparent);';
      const parts = [];
      if (downloadedCount > 0) {
        parts.push(text(`${downloadedCount} 首已下载但未被 Folia 收录`, `${downloadedCount} downloaded but not scanned by Folia`));
      }
      if (maybeCount > 0) {
        parts.push(text(`${maybeCount} 首疑似就在下载目录中`, `${maybeCount} maybe present in the download folder`));
      }
      hintLine.textContent = `${parts.join('；')}——${text('请在「本地音乐」里重新扫描对应目录，或在设置里开启「自动扫描本地文件夹」。', 'Rescan the folder from Local Music, or enable "Auto scan local folders" in settings.')}`;
      root.append(hintLine);
    }
    const sharedCount = Number.isFinite(Number(snapshot.sharedCount)) ? Number(snapshot.sharedCount) : 0;
    if (sharedCount > 0) {
      const sharedLine = document.createElement('div');
      sharedLine.textContent = text(
        `另有 ${sharedCount} 首与其它收藏共用同一个本地文件（不会重复添加）喵~`,
        `${sharedCount} more favorite(s) share a local file with another favorite (not added twice).`
      );
      sharedLine.style.cssText = 'font-size:12px;line-height:1.6;opacity:.85;padding:8px 10px;border-radius:8px;background:color-mix(in srgb, currentColor 8%, transparent);';
      root.append(sharedLine);
    }
    if (feedback) {
      const feedbackLine = document.createElement('div');
      feedbackLine.textContent = feedback;
      feedbackLine.style.cssText = 'font-size:12px;line-height:1.45;opacity:.9;';
      root.append(feedbackLine);
    }

    if (items.length === 0) {
      // 没有缺失时不需要“本地缺失歌曲”这个标题（标签页名已经说明了），
      // 只留下按钮和上面的汇总行。
      title.remove();
      return;
    }

    const sortRow = document.createElement('div');
    sortRow.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:12px;';
    const sortLabel = document.createElement('span');
    sortLabel.textContent = text('排序：', 'Sort:');
    sortLabel.style.opacity = '.82';

    // 原生 <select> 的下拉高亮色由系统决定（Windows 上是固定蓝色），无法跟随主题。
    // 这里改用自绘下拉：悬浮和选中背景都用 currentColor 混色，深浅主题自动匹配。
    const sortOptions = [
      { value: 'title', label: text('歌名', 'Title') },
      { value: 'artist', label: text('歌手', 'Artist') },
      { value: 'lx', label: text('LX 原顺序', 'LX order') }
    ];
    const currentSort = sortOptions.find((optionData) => optionData.value === sortMode) || sortOptions[0];
    const sortPicker = document.createElement('div');
    sortPicker.style.cssText = 'position:relative;display:inline-flex;';
    sortPickerElement = sortPicker;

    const sortButton = makeButton(`${currentSort.label} ▾`, () => {
      sortMenuOpen = !sortMenuOpen;
      safeRender();
    });
    sortButton.setAttribute('aria-haspopup', 'listbox');
    sortButton.setAttribute('aria-expanded', sortMenuOpen ? 'true' : 'false');
    sortButton.style.opacity = '0.82';
    sortPicker.append(sortButton);

    sortMenuElement = null;
    if (sortMenuOpen) {
      const menu = document.createElement('div');
      menu.setAttribute('role', 'listbox');
      menu.style.cssText = 'position:absolute;top:calc(100% + 6px);left:0;min-width:100%;z-index:1000;display:flex;flex-direction:column;gap:2px;padding:4px;border-radius:8px;box-sizing:border-box;white-space:nowrap;';
      menu.style.backgroundColor = theme.backgroundColor || (isLightColor(theme.backgroundColor) ? '#ffffff' : '#1b1b1f');
      menu.style.color = theme.primaryColor || '#e8e8ec';
      menu.style.border = `1px solid ${theme.secondaryColor || 'color-mix(in srgb, currentColor 30%, transparent)'}`;
      menu.style.boxShadow = '0 8px 20px rgba(0,0,0,0.28)';
      // 浅色主题下高亮要更淡；深色主题保持原有浓度
      const lightTheme = isLightColor(theme.backgroundColor);
      const hoverAlpha = lightTheme ? 10 : 20;
      const activeAlpha = lightTheme ? 8 : 12;
      sortOptions.forEach((optionData) => {
        const isActive = optionData.value === sortMode;
        const optionRow = document.createElement('div');
        optionRow.textContent = optionData.label;
        optionRow.setAttribute('role', 'option');
        optionRow.setAttribute('aria-selected', isActive ? 'true' : 'false');
        const baseBackground = isActive ? `color-mix(in srgb, currentColor ${activeAlpha}%, transparent)` : 'transparent';
        optionRow.style.cssText = `padding:4px 10px;border-radius:6px;font-size:12px;line-height:1.5;cursor:pointer;user-select:none;${isActive ? 'font-weight:600;' : ''}`;
        optionRow.style.backgroundColor = baseBackground;
        optionRow.addEventListener('mouseenter', () => {
          optionRow.style.backgroundColor = `color-mix(in srgb, currentColor ${hoverAlpha}%, transparent)`;
        });
        optionRow.addEventListener('mouseleave', () => {
          optionRow.style.backgroundColor = baseBackground;
        });
        optionRow.addEventListener('click', () => {
          sortMode = optionData.value;
          sortMenuOpen = false;
          safeRender();
        });
        menu.append(optionRow);
      });
      sortPicker.append(menu);
      sortMenuElement = menu;
    }

    sortRow.append(sortLabel, sortPicker);
    root.append(sortRow);

    const sortedItems = [...items];
    if (sortMode === 'title') {
      sortedItems.sort((left, right) => (
        collator.compare(left.name || '', right.name || '')
        || collator.compare(left.singer || '', right.singer || '')
      ));
    } else if (sortMode === 'artist') {
      sortedItems.sort((left, right) => (
        collator.compare(left.singer || '', right.singer || '')
        || collator.compare(left.name || '', right.name || '')
      ));
    }

    const list = document.createElement('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:6px;max-height:55vh;overflow:auto;padding-right:4px;';
    applyThemedScrollbar(list, isLightColor(theme.backgroundColor));
    sortedItems.forEach((item, index) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:baseline;gap:8px;font-size:13px;line-height:1.45;padding:6px 8px;border-radius:8px;background:color-mix(in srgb, currentColor 8%, transparent);';
      const name = document.createElement('span');
      name.style.cssText = 'flex:1;min-width:0;';
      name.textContent = `${index + 1}. ${item.name || ''}${item.singer ? ` - ${item.singer}` : ''}`;
      row.append(name);
      if (item.hint === 'downloaded' || item.hint === 'scan-maybe') {
        const badge = document.createElement('span');
        badge.textContent = item.hint === 'downloaded'
          ? text('已下载未收录', 'Not scanned yet')
          : text('疑似在下载目录', 'Maybe in folder');
        badge.style.cssText = 'flex:none;font-size:11px;line-height:1.3;padding:2px 7px;border-radius:999px;background:color-mix(in srgb, currentColor 16%, transparent);opacity:.9;';
        row.append(badge);
      }
      list.append(row);
    });
    root.append(list);

    if (missingCount > items.length) {
      const note = document.createElement('div');
      note.textContent = text(
        `（快照只保留前 ${items.length} 首，共缺失 ${missingCount} 首）`,
        `(Snapshot keeps the first ${items.length}; ${missingCount} missing in total.)`
      );
      note.style.cssText = 'font-size:12px;opacity:.6;';
      root.append(note);
    }
  };

  const safeRender = () => {
    void render().catch((error) => {
      if (disposed) {
        return;
      }
      root.replaceChildren();
      const message = document.createElement('div');
      message.textContent = `${text('加载失败', 'Failed to load')}：${error.message}`;
      message.style.cssText = 'font-size:13px;opacity:.8;';
      root.append(message);
    });
  };

  const onUpdated = () => safeRender();
  const onFinished = (event) => {
    const detail = event.detail || {};
    // 成功时不再单独显示一行反馈（汇总行会自行刷新，仍有 toast 提示）；
    // 只有失败时才把错误留在面板上。
    feedback = detail.ok
      ? ''
      : text(
        `同步失败：${detail.error || '未知错误'}`,
        `Sync failed: ${detail.error || 'unknown error'}`
      );
    syncState = 'idle';
    safeRender();
  };
  window.addEventListener('lx-favorites-sync-updated', onUpdated);
  window.addEventListener('lx-favorites-sync-finished', onFinished);
  const onDocumentPointerDown = (event) => {
    if (sortMenuOpen && !eventPathIncludes(event, sortPickerElement)) {
      closeSortMenu();
    }
  };
  const onDocumentKeyDown = (event) => {
    if (event.key === 'Escape') {
      closeSortMenu();
    }
  };
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  document.addEventListener('keydown', onDocumentKeyDown);
  const offChange = ctx?.onChange?.(() => safeRender());
  safeRender();

  return () => {
    disposed = true;
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    document.removeEventListener('keydown', onDocumentKeyDown);
    window.removeEventListener('lx-favorites-sync-updated', onUpdated);
    window.removeEventListener('lx-favorites-sync-finished', onFinished);
    offChange?.();
  };
};

export default function activate(folium) {
  foliumRef = folium;
  let disposed = false;
  let activeSync = null;
  let activeRestore = null;
  let mirrorRemovalArmedUntil = 0;
  let offModeSettings = null;
  let startupTimer = null;
  let command = null;
  let modeSection = null;
  let restoreCommand = null;
  let openMissingCommand = null;
  let controlButton = null;
  let panelTab = null;
  let missingRequestHandler = null;

  missingRequestHandler = () => {
    void run('manual', { force: true });
  };
  window.addEventListener('lx-favorites-sync-request', missingRequestHandler);

  const run = async (reason, options = {}) => {
    if (disposed) {
      return null;
    }
    if (activeSync) {
      if (!options.force) {
        return activeSync;
      }
      try {
        await activeSync;
      } catch {
        // A failed startup sync must not block a user-triggered directory import.
      }
    }
    if (activeRestore) {
      // 回退进行中：等它结束再同步，避免同步覆盖回退结果。
      try {
        await activeRestore;
      } catch {
        // 回退失败不应挡住接下来的手动同步。
      }
    }

    activeSync = (async () => {
      try {
        const summary = await syncOnce(folium, reason, {
          isCancelled: () => disposed,
          allowMirrorRemoval: () => mirrorRemovalArmedUntil > Date.now()
        });
        mirrorRemovalArmedUntil = 0;
        if (disposed || summary?.skipped) {
          return summary || null;
        }
        const srcLabel = summary.playlistName ? `「${summary.playlistName}」歌单` : 'LX 收藏';
        const text = summary.changed
          ? `【${syncModeLabel(summary.mode)}】已从${srcLabel}同步：${summary.matchedCount}/${summary.sourceCount} 首`
          : `【${syncModeLabel(summary.mode)}】${srcLabel}已检查：${summary.matchedCount}/${summary.sourceCount} 首，无需改动`;
        folium.ui.toast(text, { type: summary.unmatchedCount > 0 ? 'info' : 'success', durationMs: 6000 });
        if (summary.downloadedMissingCount > 0) {
          folium.ui.toast(
            `有 ${summary.downloadedMissingCount} 首已下载的歌曲未被 Folia 收录：请在「本地音乐」里重新扫描对应目录，或在设置里开启「自动扫描本地文件夹」`,
            { type: 'info', durationMs: 12000 }
          );
        } else if (summary.scanMaybeMissingCount > 0) {
          folium.ui.toast(
            `缺失歌曲里有 ${summary.scanMaybeMissingCount} 首疑似就在 LX 下载目录里：如果已经下载，请在 Folia 里重新扫描对应目录`,
            { type: 'info', durationMs: 10000 }
          );
        }
        await folium.rpc.call('lx.write-status', {
          ok: true,
          at: new Date().toISOString(),
          ...summary
        }).catch(() => undefined);
        window.dispatchEvent(new CustomEvent('lx-favorites-sync-finished', {
          detail: { ok: true, summary }
        }));
        return summary;
      } catch (error) {
        if (error && error.syncCancelled) {
          return null;
        }
        if (error && error.needsMirrorConfirm) {
          // 「完全同步」会移除收藏：给 10 秒窗口，再点一次同步才真正执行。
          mirrorRemovalArmedUntil = Date.now() + MIRROR_CONFIRM_WINDOW_MS;
          if (!disposed) {
            folium.ui.toast(
              `本次「完全同步」会移除 ${error.removedCount || 0} 首 LX 里没有的收藏；如确认，请在 10 秒内再次点击同步。`,
              { type: 'info', durationMs: MIRROR_CONFIRM_WINDOW_MS }
            );
          }
          await folium.rpc.call('lx.append-log', {
            level: 'info',
            message: '完全同步待确认：将移除收藏',
            details: { reason, removedCount: error.removedCount || 0 }
          }).catch(() => undefined);
          return null;
        }
        if (error && error.isNoDb) {
          if (!disposed) {
            folium.ui.toast(error.message, { type: 'info', durationMs: 9000 });
          }
          return null;
        }
        folium.log.error('LX 收藏同步失败', error);
        if (!disposed) {
          folium.ui.toast(`LX 收藏同步失败：${error.message}`, { type: 'error', durationMs: 9000 });
        }
        await folium.rpc.call('lx.write-status', {
          ok: false,
          at: new Date().toISOString(),
          reason,
          mode: currentSyncMode,
          error: error.message
        }).catch(() => undefined);
        window.dispatchEvent(new CustomEvent('lx-favorites-sync-finished', {
          detail: { ok: false, error: error.message }
        }));
        await folium.rpc.call('lx.append-log', {
          level: 'error',
          message: 'LX 收藏同步失败',
          details: { reason, error: error.message }
        }).catch(() => undefined);
        return null;
      } finally {
        activeSync = null;
      }
    })();

    return activeSync;
  };

  // 回退统一入口（命令卡片与同步历史共用）：与同步互斥；回退前由
  // restoreFavoriteFromBackup 先写一份「回退前状态」的备份，可再次回退。
  const runRestore = (entry, timeText) => {
    if (disposed) {
      return Promise.resolve(false);
    }
    if (activeSync || activeRestore) {
      folium.ui.toast('同步或回退正在进行，请稍后再试', { type: 'info', durationMs: 6000 });
      return Promise.resolve(false);
    }
    activeRestore = (async () => {
      try {
        const result = await restoreFavoriteFromBackup(folium, entry, {
          isCancelled: () => disposed
        });
        if (result.changed) {
          await folium.rpc.call('lx.append-log', {
            level: 'info',
            message: '已按同步历史回退收藏',
            details: { file: entry?.file || '', restoredCount: result.restoredCount, at: entry?.at || '' }
          }).catch(() => undefined);
        }
        if (!disposed) {
          folium.ui.toast(
            result.changed
              ? `已回退到 ${timeText} 的状态（收藏 ${result.restoredCount} 首）；回退前的状态已记入同步历史，可以再回退。`
              : `收藏已经是 ${timeText} 时的状态，无需回退。`,
            { type: 'success', durationMs: 9000 }
          );
        }
        window.dispatchEvent(new CustomEvent('lx-favorites-sync-updated'));
        return result.changed;
      } catch (error) {
        if (error && error.syncCancelled) {
          return false;
        }
        folium.log.error('回退收藏失败', error);
        if (!disposed) {
          folium.ui.toast(`回退失败：${error.message}`, { type: 'error', durationMs: 9000 });
        }
        return false;
      } finally {
        activeRestore = null;
      }
    })();
    return activeRestore;
  };

  command = folium.registries.commands.register({
    id: SYNC_COMMAND_ID,
    label: {
      'zh-CN': '同步 LX Music 收藏',
      en: 'Sync LX Music Favorites'
    },
    description: {
      'zh-CN': '从 LX Music 的“我喜欢”列表更新 Folia 的本地收藏歌单。',
      en: 'Update Folia local favorites from LX Music liked songs.'
    },
    run: async () => {
      await run('manual');
    }
  });

  // 同步模式选择器：显示在模组面板的「同步设置」分区（命令卡片上方），
  // 直接展示当前模式并可直接点选切换；更改只保存、不自动同步——避免切到
  // 「完全同步」时立刻删除收藏。
  try {
    if (folium.registries.settingsSections && typeof folium.registries.settingsSections.register === 'function') {
      modeSection = folium.registries.settingsSections.register({
        id: 'sync-settings',
        label: {
          'zh-CN': '同步设置',
          en: 'Sync settings'
        },
        description: {
          'zh-CN': '选择「我喜欢」同步到 Folia 收藏的方式；更改会立即保存，不会自动同步。',
          en: 'How LX favorites sync into Folia. Changes save immediately without syncing.'
        },
        settings: [
          {
            key: 'mode',
            type: 'select',
            label: {
              'zh-CN': '同步模式',
              en: 'Sync mode'
            },
            description: {
              'zh-CN': '只增加：只追加收藏，从不删除；完全同步：Folia 收藏与 LX 保持一致（会移除 LX 里没有的收藏，谨慎选择）。',
              en: 'Add only: append favorites, never remove. Full mirror: Folia favorites match LX (removes ones missing from LX; use with care).'
            },
            options: [
              { value: SYNC_MODE_MERGE, label: { 'zh-CN': '只增加（推荐）', en: 'Add only (recommended)' } },
              { value: SYNC_MODE_MIRROR, label: { 'zh-CN': '完全同步', en: 'Full mirror' } }
            ],
            defaultValue: SYNC_MODE_MERGE
          }
        ],
        settingsPanel: (container, panelCtx) => mountSyncSettingsPanel(folium, container, panelCtx, {
          requestRestore: runRestore
        })
      });

      currentSyncMode = normalizeSyncMode(modeSection.settings.get().mode);
      offModeSettings = modeSection.settings.onChange(() => {
        const nextMode = normalizeSyncMode(modeSection.settings.get().mode);
        if (nextMode === currentSyncMode) {
          return;
        }
        currentSyncMode = nextMode;
        if (folium.env.context === 'main') {
          void folium.rpc.call('lx.write-settings', { mode: nextMode }).catch(() => undefined);
        }
        folium.ui.toast(
          nextMode === SYNC_MODE_MIRROR
            ? '同步模式已设为：完全同步（下次同步会移除 LX 里没有的收藏）'
            : '同步模式已设为：只增加',
          { type: nextMode === SYNC_MODE_MIRROR ? 'info' : 'success', durationMs: 7000 }
        );
      });

      // 旧版本把模式存在 lx-favorites-sync-settings.json 里；首次升级时以文件为准迁移一次。
      syncModeReady = (async () => {
        if (folium.env.context !== 'main') {
          return;
        }
        try {
          const fileSettings = await folium.rpc.call('lx.read-settings');
          if (fileSettings) {
            if (fileSettings.sourceType) currentSourceType = normalizeSourceType(fileSettings.sourceType);
            if (fileSettings.playlistName) currentPlaylistName = normalizePlaylistName(fileSettings.playlistName);
            if (fileSettings.mode) {
              const fileMode = normalizeSyncMode(fileSettings.mode);
              if (fileMode !== currentSyncMode) {
                currentSyncMode = fileMode;
                modeSection.settings.set({ mode: fileMode });
              }
            }
          }
        } catch {
          // 读不到旧设置文件时保持界面上的值
        }
      })();
    } else {
      // 老宿主没有设置分区：仍然从旧设置文件恢复模式
      syncModeReady = (async () => {
        try {
          const fileSettings = await folium.rpc.call('lx.read-settings');
          currentSyncMode = normalizeSyncMode(fileSettings?.mode);
          currentSourceType = normalizeSourceType(fileSettings?.sourceType);
          currentPlaylistName = normalizePlaylistName(fileSettings?.playlistName);
        } catch {
          // 保持默认的“只增加”
        }
      })();
    }
  } catch (error) {
    folium.log.warn('注册同步设置分区失败', error);
  }

  panelTab = folium.registries.playerPanelTabs.register({
    id: MISSING_PANEL_TAB_ID,
    label: {
      'zh-CN': '本地缺失',
      en: 'Missing Local'
    },
    order: 150,
    mount: mountMissingPanel
  });

  openMissingCommand = folium.registries.commands.register({
    id: OPEN_MISSING_COMMAND_ID,
    label: {
      'zh-CN': '查看本地缺失歌曲',
      en: 'Show Missing Local Songs'
    },
    description: {
      'zh-CN': '打开“本地缺失”面板，查看 LX 收藏中没有匹配到本地文件的歌曲。',
      en: 'Open the Missing Local panel to see LX favorites without a local file.'
    },
    run: async () => {
      try {
        await folium.rpc.call('lx.append-log', {
          level: 'info',
          message: '正在打开本地缺失面板',
          details: { tabId: MISSING_PANEL_TAB_ID }
        }).catch(() => undefined);
        let preview = '还没有同步结果，请先执行一次同步。';
        try {
          const database = await openDatabase();
          try {
            const snapshot = await readPersistedState(MISSING_SNAPSHOT_KEY, database);
            const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
            const missingCount = Number.isFinite(Number(snapshot?.missingCount))
              ? Number(snapshot.missingCount)
              : items.length;
            const sharedCount = Number.isFinite(Number(snapshot?.sharedCount))
              ? Number(snapshot.sharedCount)
              : 0;
            preview = missingCount === 0
              ? (sharedCount > 0
                ? `没有缺失歌曲，另有 ${sharedCount} 首与其它收藏共用同一本地文件喵~`
                : '没有缺失歌曲喵~')
              : `本地缺失 ${missingCount} 首，正在打开“本地缺失”面板。`;
          } finally {
            database.close();
          }
        } catch {
          // The panel will show the detailed read error if the cache is unavailable.
        }
        folium.ui.navigate('player');
        folium.ui.toast(preview, { type: 'info', durationMs: 9000 });
        window.setTimeout(() => {
          try {
            folium.ui.openPlayerPanel(MISSING_PANEL_TAB_ID);
          } catch (error) {
            folium.log.error('打开本地缺失面板失败', error);
            folium.ui.toast(`打开本地缺失面板失败：${error.message}`, { type: 'error', durationMs: 9000 });
          }
        }, 150);
      } catch (error) {
        folium.log.error('打开本地缺失面板失败', error);
        folium.ui.toast(`打开本地缺失面板失败：${error.message}`, { type: 'error', durationMs: 9000 });
      }
    }
  });

  restoreCommand = folium.registries.commands.register({
    id: RESTORE_COMMAND_ID,
    label: {
      'zh-CN': '恢复最近一次变化前的收藏',
      en: 'Restore Favorites From Before Last Change'
    },
    description: {
      'zh-CN': '用最新一份同步备份把 Folia 收藏回退到最近一次变化之前（只动收藏歌单）；想回退到更早的状态，请到模组设置的「同步设置」里打开同步历史。',
      en: 'Restore Folia favorites to just before the latest change (favorites playlist only). Use Sync history in the mod settings to restore an older point.'
    },
    run: async () => {
      try {
        const list = await folium.rpc.call('lx.read-backup-list');
        const latest = Array.isArray(list) && list.length > 0 ? list[0] : null;
        if (!latest) {
          throw new Error('没有找到可用的同步备份');
        }
        const time = formatLocalTimestamp(latest.at) || latest.at;
        await runRestore(latest, time);
      } catch (error) {
        folium.log.error('恢复同步前收藏失败', error);
        folium.ui.toast(`恢复失败：${error.message}`, { type: 'error', durationMs: 9000 });
      }
    }
  });

  // 播放器进度条旁的「一键同步」按钮（Folium 1.6+ 的 progressButtons）。
  // 单击立即同步；悬停提示里附带上次同步结果。老版本 Folium 没有这个注册表时自动跳过。
  if (folium.registries.progressButtons && typeof folium.registries.progressButtons.register === 'function') {
    try {
      controlButton = folium.registries.progressButtons.register({
        id: 'sync-now',
        slot: 'progress.trailing',
        order: 540,
        mount(container, ctx) {
          const button = document.createElement('button');
          button.type = 'button';
          button.title = '同步 LX Music 收藏';
          button.setAttribute('aria-label', '同步 LX Music 收藏');
          button.style.cssText = 'display:grid;place-items:center;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:none;cursor:pointer;';
          button.textContent = '↻';

          const iconCandidates = ['refresh-cw', 'rotate-cw', 'refresh', 'repeat'];
          const loadIcon = (index) => {
            if (index >= iconCandidates.length) {
              return Promise.resolve(null);
            }
            return Promise.resolve(folium.ui.icon(iconCandidates[index], { size: 16 }))
              .then((icon) => icon || loadIcon(index + 1))
              .catch(() => loadIcon(index + 1));
          };
          loadIcon(0).then((icon) => {
            if (icon && button.isConnected) {
              button.replaceChildren(icon);
            }
          }).catch(() => undefined);

          const refreshTitle = () => {
            folium.rpc.call('lx.read-status').then((status) => {
              if (status && typeof status.matchedCount === 'number') {
                const suffix = status.unmatchedCount > 0 ? `，缺失 ${status.unmatchedCount}` : '';
                button.title = `上次同步：匹配 ${status.matchedCount}/${status.sourceCount}${suffix} · 点击立即同步`;
              }
            }).catch(() => undefined);
          };
          refreshTitle();

          const paint = () => {
            const colors = ctx.getColors() || {};
            button.style.color = colors.text || 'inherit';
          };
          const onClick = () => {
            void run('manual');
          };
          button.addEventListener('click', onClick);
          container.appendChild(button);
          paint();
          const offColors = typeof ctx.onChange === 'function' ? ctx.onChange(paint) : () => undefined;
          const onSyncFinished = () => refreshTitle();
          window.addEventListener('lx-favorites-sync-finished', onSyncFinished);
          return () => {
            offColors();
            window.removeEventListener('lx-favorites-sync-finished', onSyncFinished);
            button.removeEventListener('click', onClick);
            button.remove();
          };
        }
      });
    } catch (error) {
      folium.log.warn('注册播放器一键同步按钮失败', error);
    }
  }

  // 只有主窗口在启动后自动同步；导出等其它窗口不触发。
  if (folium.env.context === 'main') {
    startupTimer = window.setTimeout(() => {
      void run('startup');
    }, STARTUP_DELAY_MS);
  }

  folium.log.info('LX 收藏同步客户端已加载');

  return () => {
    disposed = true;
    if (startupTimer !== null) {
      window.clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (missingRequestHandler) {
      window.removeEventListener('lx-favorites-sync-request', missingRequestHandler);
      missingRequestHandler = null;
    }
    try {
      offModeSettings?.();
      command?.unregister();
      modeSection?.unregister();
      restoreCommand?.unregister();
      openMissingCommand?.unregister();
      controlButton?.unregister();
      panelTab?.unregister();
    } catch {
      // The host may already have removed the command.
    }
  };
}
