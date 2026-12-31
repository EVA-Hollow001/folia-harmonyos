import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const LIVE_TABLET_MODS_DIR = 'C:\\Users\\34045\\Documents\\Trae-CN\\temp_20261229_01\\tablet_live_mods';
const FALLBACK_DESKTOP_MODS_DIR = 'C:\\Users\\34045\\Documents\\Trae-CN\\temp_20261229_01\\backup_before_v13\\files\\mods';
const DESKTOP_MODS_DIR = fs.existsSync(LIVE_TABLET_MODS_DIR) ? LIVE_TABLET_MODS_DIR : FALLBACK_DESKTOP_MODS_DIR;
const TABLET_MOD_SYSTEM_PATH = 'C:\\Users\\34045\\Documents\\Trae-CN\\temp_20261229_01\\tablet_mod_system.json';
const BUILTIN_MODS_DIR = path.join(repoRoot, 'harmonyos', 'builtin-mods');
const PATCHES_DIR = path.join(repoRoot, 'harmonyos', 'mobile-mods-patches');
const TARGET_DIRS = [
  path.join(repoRoot, 'harmonyos', 'mobile-arkui', 'entry', 'src', 'main', 'resources', 'rawfile', 'mobile-mods'),
  'e:\\folia oh\\folia-mobile-arkui\\entry\\src\\main\\resources\\rawfile\\mobile-mods',
];

const BUNDLE_VERSION = '2026-12-31-build251-v1';
const LEGACY_PERMISSION_MAP = {
  'ui.stage': 'stageLayers',
  'runtime.playback': 'playback.read',
};
function normalizePermissions(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    const mapped = typeof raw === 'string' && Object.prototype.hasOwnProperty.call(LEGACY_PERMISSION_MAP, raw)
      ? LEGACY_PERMISSION_MAP[raw]
      : raw;
    if (typeof mapped === 'string' && mapped && !out.includes(mapped)) out.push(mapped);
  }
  return out;
}
const DESKTOP_ONLY_DEFAULT_OFF = new Set([
  'remote-window-kit',
  'transparent-mov-export',
  'just-enough-setting-steam',
  'workbuddy-bridge',
]);

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'test', 'tests', '__tests__', 'docs', 'scripts',
]);

const ALLOWED_EXTS = new Set([
  '.json', '.mjs', '.js', '.css', '.txt', '.md', '.svg',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico',
  '.woff', '.woff2', '.ttf', '.wasm', '.glsl', '.frag', '.vert',
]);

function pickLocale(val, fallback = '') {
  if (!val) return fallback;
  if (typeof val === 'string') return val;
  if (typeof val === 'object') {
    return val['zh-CN'] || val['zh'] || val['en'] || fallback;
  }
  return fallback;
}

function shouldSkipFile(relPosix) {
  const lower = relPosix.toLowerCase();
  const base = path.posix.basename(lower);
  if (base.startsWith('.')) return true;
  if (lower.endsWith('.map')) return true;
  if (lower.startsWith('src/main/')) return true;
  if (lower.startsWith('lib/') && lower.endsWith('.cjs')) return true;
  if (lower.endsWith('.cjs')) return true;
  if (base === 'package-lock.json' || base === 'yarn.lock' || base === 'pnpm-lock.yaml') return true;
  const ext = path.posix.extname(lower);
  if (!ALLOWED_EXTS.has(ext)) return true;
  return false;
}

function collectFiles(rootDir, relPosix = '', out = []) {
  const dir = relPosix ? path.join(rootDir, ...relPosix.split('/')) : rootDir;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const childRel = relPosix ? `${relPosix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      if (childRel === 'src/main') continue;
      collectFiles(rootDir, childRel, out);
    } else if (e.isFile()) {
      if (shouldSkipFile(childRel)) continue;
      out.push(childRel);
    }
  }
  return out;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function rmDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // retry once
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function packAll() {
  let tabletEnabledMap = {};
  try {
    if (fs.existsSync(TABLET_MOD_SYSTEM_PATH)) {
      const ms = JSON.parse(fs.readFileSync(TABLET_MOD_SYSTEM_PATH, 'utf8'));
      if (ms && ms.mods && ms.mods.enabled && typeof ms.mods.enabled === 'object') {
        tabletEnabledMap = ms.mods.enabled;
      }
    }
  } catch (err) {
    console.warn('WARN: failed to read tablet_mod_system.json:', err.message);
  }

  const sources = [];
  if (fs.existsSync(DESKTOP_MODS_DIR)) {
    for (const name of fs.readdirSync(DESKTOP_MODS_DIR).sort()) {
      const full = path.join(DESKTOP_MODS_DIR, name);
      if (fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, 'mod.json'))) {
        sources.push({ dir: full, idHint: name });
      }
    }
  }
  if (fs.existsSync(BUILTIN_MODS_DIR)) {
    for (const name of fs.readdirSync(BUILTIN_MODS_DIR).sort()) {
      const full = path.join(BUILTIN_MODS_DIR, name);
      if (fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, 'mod.json'))) {
        sources.push({ dir: full, idHint: name });
      }
    }
  }

  const indexMods = [];
  let totalBytes = 0;
  let totalFiles = 0;

  // Stage into primary target first, then mirror to secondary target
  const primary = TARGET_DIRS[0];
  rmDirSafe(primary);
  ensureDir(primary);

  for (const src of sources) {
    const manifestPath = path.join(src.dir, 'mod.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const id = manifest.id;
    if (!id) continue;

    const files = collectFiles(src.dir);
    const destModDir = path.join(primary, id);
    ensureDir(destModDir);

    let modBytes = 0;
    for (const rel of files) {
      const srcFile = path.join(src.dir, ...rel.split('/'));
      const dstFile = path.join(destModDir, ...rel.split('/'));
      ensureDir(path.dirname(dstFile));
      fs.copyFileSync(srcFile, dstFile);
      modBytes += fs.statSync(dstFile).size;
      totalFiles += 1;
    }

    // Apply tracked mobile patches for this mod (if any)
    const patchModDir = path.join(PATCHES_DIR, id);
    if (fs.existsSync(patchModDir)) {
      const patchFiles = collectFiles(patchModDir);
      for (const rel of patchFiles) {
        const srcPatch = path.join(patchModDir, ...rel.split('/'));
        const dstFile = path.join(destModDir, ...rel.split('/'));
        ensureDir(path.dirname(dstFile));
        const prevSz = fs.existsSync(dstFile) ? fs.statSync(dstFile).size : 0;
        fs.copyFileSync(srcPatch, dstFile);
        const newSz = fs.statSync(dstFile).size;
        modBytes += (newSz - prevSz);
        if (/\.(mjs|js)$/.test(rel)) {
          cp.execFileSync(process.execPath, ['--check', dstFile], { stdio: 'pipe' });
        }
      }
    }

    const clientEntry = manifest.client || null;
    if (clientEntry && !fs.existsSync(path.join(destModDir, ...clientEntry.split('/')))) {
      throw new Error(`Missing client entry after packing ${id}: ${clientEntry}`);
    }

    totalBytes += modBytes;
    const isSource = manifest.kind === 'source' || (Array.isArray(manifest.sources) && manifest.sources.length > 0);
    const mappedSources = Array.isArray(manifest.sources)
      ? manifest.sources.map((s) => ({
          localId: s.id,
          id: `${id}:${s.id}`,
          name: pickLocale(s.name || s.displayName, s.id),
          state: 'enabled',
          requires: Array.isArray(s.requires) ? s.requires : [],
          keepForMatching: Boolean(s.keepForMatching),
        }))
      : undefined;
    const tabletEntry = tabletEnabledMap[id];
    const defaultEnabled = id === 'ohos-hw-center'
      ? true
      : DESKTOP_ONLY_DEFAULT_OFF.has(id)
        ? false
        : (tabletEntry && typeof tabletEntry.enabled === 'boolean')
          ? Boolean(tabletEntry.enabled)
          : true;

    indexMods.push({
      id,
      name: pickLocale(manifest.name, id),
      version: String(manifest.version || '1.0.0'),
      author: manifest.author ? String(manifest.author) : null,
      description: pickLocale(manifest.description, '') || null,
      client: clientEntry,
      hasMain: Boolean(manifest.main),
      permissions: normalizePermissions(manifest.permissions),
      kind: isSource ? 'source' : 'standard',
      defaultEnabled,
      folium: typeof manifest.folium === 'number' ? manifest.folium : 1,
      experimental: Array.isArray(manifest.experimental) ? manifest.experimental : [],
      embedOrigins: Array.isArray(manifest.embedOrigins) ? manifest.embedOrigins : [],
      ...(mappedSources ? { sources: mappedSources } : {}),
    });
  }

  // Verify critical three.js & newly synced mod bundles exist
  const mustExist = [
    'album-wall-folia/vendor/three.module.js',
    'particles3d/vendor/three.module.min.js',
    'sonic-bg/vendor/three.module.min.js',
    'folia-wallpaper-enhanced/client.mjs',
    'jiafee-together-listen/client.mjs',
    'spectrum-visualizer/client.mjs',
    'ohos-hw-center/client.mjs',
    ...(DESKTOP_MODS_DIR === LIVE_TABLET_MODS_DIR
      ? [
          'bili-mv-cinema/client.mjs',
          'just-enough-setting/client.mjs',
          'lyric-ai-director-plus/client.mjs',
        ]
      : []),
  ];
  for (const rel of mustExist) {
    const p = path.join(primary, ...rel.split('/'));
    if (!fs.existsSync(p)) throw new Error(`Critical bundled asset missing: ${rel}`);
  }

  const indexPayload = {
    bundleVersion: BUNDLE_VERSION,
    generatedAt: new Date().toISOString(),
    count: indexMods.length,
    mods: indexMods,
  };
  fs.writeFileSync(path.join(primary, 'builtin-index.json'), JSON.stringify(indexPayload, null, 2), 'utf8');

  // Mirror to secondary build engineering directory
  for (let i = 1; i < TARGET_DIRS.length; i++) {
    const dst = TARGET_DIRS[i];
    rmDirSafe(dst);
    fs.cpSync(primary, dst, { recursive: true });
  }

  console.log(`PACKED_MODS=${indexMods.length} FILES=${totalFiles} TOTAL_MB=${(totalBytes / 1024 / 1024).toFixed(2)} VERSION=${BUNDLE_VERSION}`);
}

packAll();
