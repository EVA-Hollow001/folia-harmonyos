// mods/spectrum-visualizer/client.mjs
//
// Folium 1.6 播放页图层模组（stageLayer）。
// v2 升级：彻底锚定底部（绝不闪回左上角/被标题栏拖拽区遮挡）+ 放大触控按钮与画布点击切换 +
//          默认跟随专辑主题色自适应顺滑渐变 + 日夜间玻璃质感 + 配色快切圆点。

const BARS = 48;
const DEFAULT_SR = 44100;

const SHAPES = [
  { id: 'bars', label: '分频柱', en: 'Bars', tall: false },
  { id: 'mirror', label: '镜像波', en: 'Mirror', tall: false },
  { id: 'wave', label: '流光曲线', en: 'Wave', tall: false },
  { id: 'ring', label: '星环放射', en: 'Ring', tall: true },
  { id: 'mountain', label: '极光山峦', en: 'Mountain', tall: false },
  { id: 'dots', label: 'LED 点阵', en: 'LED Dots', tall: false },
  { id: 'ribbon', label: '霓虹丝带', en: 'Ribbon', tall: false },
  { id: 'halo', label: '液态极光球', en: 'Halo Orb', tall: true },
];

const SIGNATURE_SPECTRUM_SVG = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
  <rect x="1.5" y="7" width="1.8" height="4.2" rx="0.9" fill="currentColor" opacity="0.58"/>
  <rect x="4.3" y="4.5" width="1.8" height="8" rx="0.9" fill="currentColor" opacity="0.8"/>
  <rect x="7.1" y="2" width="1.8" height="12" rx="0.9" fill="currentColor"/>
  <rect x="9.9" y="4.8" width="1.8" height="7.6" rx="0.9" fill="currentColor" opacity="0.8"/>
  <rect x="12.7" y="6.8" width="1.8" height="4.6" rx="0.9" fill="currentColor" opacity="0.58"/>
</svg>`;

const COLLAPSE_ICON_SVG = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
  <path d="M4 6.5L8 10.5L12 6.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const SHAPE_ICON_SVG = {
  bars: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
    <rect x="1.6" y="8.2" width="2.1" height="5.3" rx="1.05" fill="currentColor" opacity="0.62"/>
    <rect x="4.8" y="4.6" width="2.1" height="8.9" rx="1.05" fill="currentColor" opacity="0.86"/>
    <rect x="8" y="2.5" width="2.1" height="11" rx="1.05" fill="currentColor"/>
    <rect x="11.2" y="6.1" width="2.1" height="7.4" rx="1.05" fill="currentColor" opacity="0.76"/>
  </svg>`,
  mirror: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
    <path d="M1.5 8H14.5" stroke="currentColor" stroke-width="1" stroke-linecap="round" opacity="0.35"/>
    <rect x="2.2" y="5.6" width="1.9" height="4.8" rx="0.95" fill="currentColor" opacity="0.65"/>
    <rect x="5.4" y="3.2" width="1.9" height="9.6" rx="0.95" fill="currentColor"/>
    <rect x="8.6" y="4.4" width="1.9" height="7.2" rx="0.95" fill="currentColor" opacity="0.85"/>
    <rect x="11.8" y="6.2" width="1.9" height="3.6" rx="0.95" fill="currentColor" opacity="0.6"/>
  </svg>`,
  wave: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
    <path d="M1.5 9.6C3.4 9.6 3.7 4 5.7 4C7.7 4 8.2 12 10.3 12C12.2 12 12.7 6.8 14.5 6.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="5.7" cy="4" r="1.2" fill="currentColor" opacity="0.65"/>
    <circle cx="10.3" cy="12" r="1.2" fill="currentColor" opacity="0.65"/>
  </svg>`,
  ring: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="3.4" stroke="currentColor" stroke-width="1.25" opacity="0.55"/>
    <path d="M8 1.6V3.2M8 12.8V14.4M1.6 8H3.2M12.8 8H14.4M3.5 3.5L4.6 4.6M11.4 11.4L12.5 12.5M12.5 3.5L11.4 4.6M4.6 11.4L3.5 12.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/>
  </svg>`,
  mountain: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
    <path d="M1.5 12.5L5.2 6.8L8.2 10.4L10.7 5.2L14.5 12.5Z" fill="currentColor" opacity="0.32"/>
    <path d="M1.5 12.5L5.2 6.8L8.2 10.4L10.7 5.2L14.5 12.5" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/>
  </svg>`,
  dots: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
    <circle cx="3" cy="11.5" r="1.25" fill="currentColor" opacity="0.6"/>
    <circle cx="3" cy="8.2" r="1.25" fill="currentColor" opacity="0.45"/>
    <circle cx="6.4" cy="11.5" r="1.25" fill="currentColor" opacity="0.85"/>
    <circle cx="6.4" cy="8.2" r="1.25" fill="currentColor" opacity="0.85"/>
    <circle cx="6.4" cy="4.9" r="1.25" fill="currentColor"/>
    <circle cx="9.8" cy="11.5" r="1.25" fill="currentColor" opacity="0.72"/>
    <circle cx="9.8" cy="8.2" r="1.25" fill="currentColor" opacity="0.72"/>
    <circle cx="13" cy="11.5" r="1.25" fill="currentColor" opacity="0.58"/>
  </svg>`,
  ribbon: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
    <path d="M1.5 8C3.5 4.2 6.2 4.2 8 8C9.8 11.8 12.5 11.8 14.5 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
    <path d="M1.5 8C3.5 11.8 6.2 11.8 8 8C9.8 4.2 12.5 4.2 14.5 8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" opacity="0.48"/>
  </svg>`,
  halo: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="5.6" fill="currentColor" opacity="0.24"/>
    <circle cx="8" cy="8" r="3.4" stroke="currentColor" stroke-width="1.45"/>
    <circle cx="8" cy="8" r="1.15" fill="currentColor" opacity="0.85"/>
  </svg>`,
};

const DISPLAY_MODES = [
  { id: 'auto', label: '自动（窄屏极简）', en: 'Auto (minimal on narrow)' },
  { id: 'minimal', label: '极简透明条', en: 'Minimal transparent strip' },
  { id: 'card', label: '精简卡片', en: 'Compact card' },
];

const POSITIONS = [
  { id: 'bottom-left', label: '左下角（默认）', en: 'Bottom left (default)' },
  { id: 'bottom-right', label: '右下角', en: 'Bottom right' },
  { id: 'bottom-center', label: '底栏上方居中', en: 'Above bottom bar (center)' },
  { id: 'top-right', label: '右上角', en: 'Top right' },
];

const PALETTE_ORDER = ['theme', 'aurora', 'amber', 'glacier', 'neon'];

const PRESET_PALETTES = {
  theme: {
    label: '跟随专辑主题',
    en: 'Follow album theme',
    on: ['#e2e8f0', '#cbd5e1', '#93c5fd'],
    glow: 'rgba(186,230,253,0.42)',
    swatch: 'conic-gradient(from 135deg, #60a5fa, #c084fc, #f472b6, #60a5fa)',
  },
  aurora: {
    label: '极光琉璃',
    en: 'Aurora Glass',
    on: ['#5eead4', '#60a5fa', '#c084fc'],
    glow: 'rgba(96,165,250,0.48)',
    swatch: 'linear-gradient(135deg, #5eead4, #60a5fa, #c084fc)',
  },
  amber: {
    label: '琥珀流金',
    en: 'Amber Gold',
    on: ['#fde68a', '#fbbf24', '#fb923c'],
    glow: 'rgba(251,191,36,0.46)',
    swatch: 'linear-gradient(135deg, #fde68a, #fbbf24, #fb923c)',
  },
  glacier: {
    label: '云雾冰白',
    en: 'Glacier Mist',
    on: ['#ffffff', '#cbd5e1', '#93c5fd'],
    glow: 'rgba(147,197,253,0.42)',
    swatch: 'linear-gradient(135deg, #ffffff, #cbd5e1, #93c5fd)',
  },
  neon: {
    label: '电光霓虹',
    en: 'Electric Neon',
    on: ['#f472b6', '#a78bfa', '#38bdf8'],
    glow: 'rgba(167,139,250,0.50)',
    swatch: 'linear-gradient(135deg, #f472b6, #a78bfa, #38bdf8)',
  },
};

const normalizePaletteId = (id) => {
  if (!id || id === 'classic') return 'theme';
  return PRESET_PALETTES[id] ? id : 'theme';
};

const normalizePositionId = (id) => (
  POSITIONS.some((p) => p.id === id) ? id : 'bottom-left'
);

// --- 颜色工具：将主题色转为通透和谐的三段邻近渐变 ---
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

const parseCssColor = (raw) => {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  const hex3 = /^#([0-9a-f]{3})$/i.exec(s);
  if (hex3) {
    const h = hex3[1];
    return {
      r: parseInt(h[0] + h[0], 16),
      g: parseInt(h[1] + h[1], 16),
      b: parseInt(h[2] + h[2], 16),
    };
  }
  const hex6 = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
  if (hex6) {
    const h = hex6[1];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    };
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
  if (rgb) {
    return {
      r: clamp(Math.round(Number(rgb[1])), 0, 255),
      g: clamp(Math.round(Number(rgb[2])), 0, 255),
      b: clamp(Math.round(Number(rgb[3])), 0, 255),
    };
  }
  return null;
};

const rgbToHsl = ({ r, g, b }) => {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const l = (max + min) * 0.5;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: h * 60, s, l };
};

const hslToRgb = (h, s, l) => {
  const hn = ((h % 360) + 360) % 360 / 360;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return {
    r: Math.round(hue2rgb(hn + 1 / 3) * 255),
    g: Math.round(hue2rgb(hn) * 255),
    b: Math.round(hue2rgb(hn - 1 / 3) * 255),
  };
};

const rgbCss = ({ r, g, b }) => `rgb(${r}, ${g}, ${b})`;
const rgbaCss = ({ r, g, b }, a) => `rgba(${r}, ${g}, ${b}, ${a})`;

const readHostThemeInfo = (ctx) => {
  let theme = null;
  try {
    if (ctx && typeof ctx.getTheme === 'function') theme = ctx.getTheme();
  } catch (_) {}
  const isDaylight = Boolean(theme && theme.isDaylight);
  let accent = (theme && theme.accentColor) || '';
  let primary = (theme && theme.primaryColor) || '';
  let secondary = (theme && theme.secondaryColor) || '';
  try {
    const cs = getComputedStyle(document.documentElement);
    if (!accent) accent = cs.getPropertyValue('--text-accent').trim();
    if (!primary) primary = cs.getPropertyValue('--text-primary').trim();
  } catch (_) {}
  return { isDaylight, accent, primary, secondary };
};

const buildDynamicThemePalette = (ctx) => {
  const info = readHostThemeInfo(ctx);
  const parsed = parseCssColor(info.accent) || parseCssColor(info.secondary) || parseCssColor(info.primary);
  if (!parsed) {
    return info.isDaylight
      ? {
          id: 'theme',
          isDaylight: true,
          on: ['#334155', '#475569', '#64748b'],
          glow: 'rgba(71,85,105,0.28)',
          swatch: PRESET_PALETTES.theme.swatch,
        }
      : {
          id: 'theme',
          isDaylight: false,
          on: ['#e2e8f0', '#cbd5e1', '#93c5fd'],
          glow: 'rgba(186,230,253,0.42)',
          swatch: PRESET_PALETTES.theme.swatch,
        };
  }
  const hsl = rgbToHsl(parsed);
  if (!info.isDaylight) {
    // 暗色模式下若专辑强调色极暗（如 #1B1E20）或极低饱和，自动切到高亮冷银/珠光蓝渐变
    if (hsl.l < 0.22 || hsl.s < 0.12) {
      return {
        id: 'theme',
        isDaylight: false,
        on: ['#e2e8f0', '#cbd5e1', '#93c5fd'],
        glow: 'rgba(186,230,253,0.42)',
        swatch: 'linear-gradient(135deg, #e2e8f0, #cbd5e1, #93c5fd)',
      };
    }
    const sat = clamp(hsl.s, 0.48, 0.82);
    const c0 = hslToRgb(hsl.h - 16, sat, 0.68);
    const c1 = hslToRgb(hsl.h, sat, 0.76);
    const c2 = hslToRgb(hsl.h + 18, clamp(sat * 0.92, 0.42, 0.78), 0.82);
    return {
      id: 'theme',
      isDaylight: false,
      on: [rgbCss(c0), rgbCss(c1), rgbCss(c2)],
      glow: rgbaCss(c1, 0.46),
      swatch: `linear-gradient(135deg, ${rgbCss(c0)}, ${rgbCss(c1)}, ${rgbCss(c2)})`,
    };
  }
  // 浅色模式下保证可读深度，避免白底白柱
  if (hsl.l > 0.85 || hsl.s < 0.12) {
    return {
      id: 'theme',
      isDaylight: true,
      on: ['#334155', '#475569', '#64748b'],
      glow: 'rgba(71,85,105,0.28)',
      swatch: 'linear-gradient(135deg, #334155, #475569, #64748b)',
    };
  }
  const sat = clamp(hsl.s, 0.50, 0.80);
  const c0 = hslToRgb(hsl.h - 16, sat, 0.36);
  const c1 = hslToRgb(hsl.h, sat, 0.44);
  const c2 = hslToRgb(hsl.h + 18, clamp(sat * 0.92, 0.45, 0.76), 0.54);
  return {
    id: 'theme',
    isDaylight: true,
    on: [rgbCss(c0), rgbCss(c1), rgbCss(c2)],
    glow: rgbaCss(c1, 0.32),
    swatch: `linear-gradient(135deg, ${rgbCss(c0)}, ${rgbCss(c1)}, ${rgbCss(c2)})`,
  };
};

const resolvePalette = (paletteId, ctx) => {
  const nid = normalizePaletteId(paletteId);
  if (nid === 'theme') return buildDynamicThemePalette(ctx);
  const info = readHostThemeInfo(ctx);
  const preset = PRESET_PALETTES[nid] || PRESET_PALETTES.aurora;
  return {
    id: nid,
    isDaylight: info.isDaylight,
    on: preset.on,
    glow: preset.glow,
    swatch: preset.swatch,
  };
};

const AXIS_TICKS = [0, 12, 24, 36, BARS - 1];
const fmtHz = (f) => {
  if (f >= 10000) return Math.round(f / 1000) + 'k';
  if (f >= 1000) return (f / 1000).toFixed(1) + 'k';
  return Math.round(f) + '';
};

const specInfo = (specLen, sampleRate) => {
  const len = specLen > 0 ? specLen : 1024;
  const sr = sampleRate > 0 ? sampleRate : DEFAULT_SR;
  return { specLen: len, fft: len * 2, binHz: sr / (len * 2) };
};

const computeTopBin = (specLen, sampleRate) => {
  const { specLen: len, binHz } = specInfo(specLen, sampleRate);
  return Math.min(len - 1, Math.max(64, Math.round(16000 / binHz)));
};

const findShape = (id) => SHAPES.find((s) => s.id === id) || SHAPES[0];

const getSaved = (key) => {
  try { return localStorage.getItem(key); } catch (_) { return null; }
};
const setSaved = (key, val) => {
  try { localStorage.setItem(key, String(val)); } catch (_) {}
};

const getSavedShape = () => {
  const v = getSaved('folia_sv_shape');
  return v && SHAPES.some((s) => s.id === v) ? v : null;
};
const saveShape = (id) => setSaved('folia_sv_shape', id);

const getSavedPalette = () => {
  const v = getSaved('folia_sv_palette');
  if (!v) return null;
  if (v === 'classic') return 'theme';
  return PRESET_PALETTES[v] ? v : null;
};
const savePalette = (id) => setSaved('folia_sv_palette', normalizePaletteId(id));

const getSavedCollapsed = () => getSaved('folia_sv_collapsed') === '1';
const saveCollapsed = (flag) => setSaved('folia_sv_collapsed', flag ? '1' : '0');

let appView = 'player';
let notifyViewBack = null;

const fillRoundRect = (ctx, x, y, w, h, r) => {
  const rad = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, rad);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.arcTo(x + w, y, x + w, y + rad, rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.arcTo(x + w, y + h, x + w - rad, y + h, rad);
  ctx.lineTo(x + rad, y + h);
  ctx.arcTo(x, y + h, x, y + h - rad, rad);
  ctx.lineTo(x, y + rad);
  ctx.arcTo(x, y, x + rad, y, rad);
  ctx.closePath();
  ctx.fill();
};

const meterHtml = (label, unit, key) => `
  <div style="flex:1 1 0;min-width:0;padding-right:6px;">
    <span class="sv-meter-lbl" style="display:block;font-size:9px;color:rgba(236,240,248,.52);line-height:1.1;">${label}</span>
    <strong class="sv-meter-val" style="
      display:block;font:600 12px/1.2 Consolas,"Cascadia Mono",monospace;
      color:#f4f7fb;margin-top:1px;"><span data-meter="${key}">—</span>${unit ? `<small class="sv-meter-unit" style="font-size:9px;color:rgba(236,240,248,.52);margin-left:2px;">${unit}</small>` : ''}</strong>
  </div>
`;

const mountStageWidget = (section, container, ctx, logger) => {
  const values = section.settings;
  const opts = () => values.get();
  const getAudio = () => ctx.audio;
  const onViewBack = () => {
    syncLayoutMode(true);
    schedulePlace(true);
  };
  notifyViewBack = onViewBack;

  const log = (msg) => {
    try { if (logger && typeof logger.info === 'function') logger.info(msg); } catch (_) {}
  };

  let lastSr = -1;
  const sampleRate = () => {
    const v = Number(opts().sampleRate);
    const sr = v > 0 ? v : DEFAULT_SR;
    if (sr !== lastSr) {
      lastSr = sr;
      log(`假定采样率 = ${sr} Hz`);
    }
    return sr;
  };

  const isNarrow = () => (typeof window !== 'undefined' && window.innerWidth <= 720);

  // 运行时状态
  let lastSettingShape = opts().shape || 'bars';
  let activeShape = getSavedShape() || lastSettingShape || 'bars';
  let lastSettingPalette = normalizePaletteId(opts().palette);
  let activePalette = getSavedPalette() || lastSettingPalette || 'theme';
  let displayModeOverride = null;
  let collapsed = getSavedCollapsed();
  let hiddenByDock = false;
  let effectiveMode = 'minimal';
  let avoidLiftPx = 0;
  let effectiveAnchor = normalizePositionId(opts().position);
  let lastReserveVal = '';

  const getSettingDisplayMode = () => {
    const m = displayModeOverride || opts().displayMode || 'auto';
    return (m === 'minimal' || m === 'card' || m === 'auto') ? m : 'auto';
  };
  const getSettingPosition = () => normalizePositionId(opts().position);
  const resolveEffectiveMode = () => {
    const m = getSettingDisplayMode();
    if (m === 'minimal') return 'minimal';
    if (m === 'card') return 'card';
    return isNarrow() ? 'minimal' : 'card';
  };

  const shell = document.createElement('div');
  shell.className = 'sv-widget sv-shell';
  shell.setAttribute('data-sv-widget', '1');
  // 默认直接锚定在左下角底部，永远不再以 left:0;top:0 作为初始位置，彻底告别左上角标题栏遮挡
  shell.style.cssText = [
    'position:absolute',
    'left:24px', 'right:auto', 'top:auto', 'bottom:20px',
    'transform:none',
    'transition:bottom .2s ease,opacity .22s ease,width .18s ease,background-color .22s ease',
    'opacity:0',
    'pointer-events:none',
    'color:#edf2f7',
    'font:12px/1.4 system-ui,"PingFang SC","Microsoft YaHei","Noto Sans SC",Arial,sans-serif',
    'box-sizing:border-box',
    'z-index:30',
    'user-select:none',
    '-webkit-user-select:none',
    '-webkit-app-region:no-drag',
  ].join(';');

  shell.innerHTML = `
    <div class="sv-cap" style="
      display:flex;align-items:center;justify-content:space-between;gap:6px;
      font-size:10px;letter-spacing:0.6px;
      color:rgba(236,240,248,.68);margin-bottom:5px;
    ">
      <span class="sv-title" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">SPECTRUM</span>
      <div class="sv-ctrl-group" data-sv-interactive="1" style="display:inline-flex;align-items:center;gap:4px;pointer-events:auto;flex-shrink:0;-webkit-app-region:no-drag;">
        <button type="button" class="sv-shape-btn" data-sv-interactive="1" title="点击切换频谱形态" style="
          pointer-events:auto;cursor:pointer;touch-action:manipulation;user-select:none;-webkit-app-region:no-drag;
          display:inline-flex;align-items:center;gap:4px;
          height:24px;padding:0 9px;border-radius:999px;
          border:1px solid rgba(255,255,255,.16);
          background:rgba(255,255,255,.09);
          color:rgba(244,247,251,.94);
          font:10.5px/1 system-ui,'PingFang SC',sans-serif;
          transition:background .15s ease,border-color .15s ease,opacity .15s ease;
        "><span data-sv-shape-icon style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none;">${SHAPE_ICON_SVG.bars}</span><span data-sv-shape-label>分频柱</span></button>
        <button type="button" class="sv-palette-btn" data-sv-interactive="1" title="点击切换配色主题" style="
          pointer-events:auto;cursor:pointer;touch-action:manipulation;user-select:none;-webkit-app-region:no-drag;
          display:inline-flex;align-items:center;justify-content:center;
          width:24px;height:24px;padding:0;border-radius:999px;
          border:1px solid rgba(255,255,255,.16);
          background:rgba(255,255,255,.09);
          transition:background .15s ease,transform .15s ease;
        "><span data-sv-palette-dot style="display:block;width:11px;height:11px;border-radius:999px;box-shadow:inset 0 0 0 1px rgba(255,255,255,.35);"></span></button>
        <button type="button" class="sv-collapse-btn" data-sv-interactive="1" title="收起频谱" style="
          pointer-events:auto;cursor:pointer;touch-action:manipulation;user-select:none;-webkit-app-region:no-drag;
          display:inline-flex;align-items:center;justify-content:center;
          width:24px;height:24px;padding:0;border-radius:999px;
          border:1px solid rgba(255,255,255,.16);
          background:rgba(255,255,255,.09);
          color:rgba(244,247,251,.88);
          transition:background .15s ease,opacity .15s ease;
        ">${COLLAPSE_ICON_SVG}</button>
      </div>
    </div>

    <div class="sv-meters" style="display:flex;gap:0;margin-bottom:5px;">
      ${meterHtml('功率', 'dB', 'power')}
      ${meterHtml('峰值', 'Hz', 'peak')}
    </div>

    <div class="sv-spec-wrap" data-sv-interactive="1" title="点击切换频谱形态" style="
      position:relative;pointer-events:auto;cursor:pointer;touch-action:manipulation;-webkit-app-region:no-drag;
    ">
      <canvas class="sv-spec" style="display:block;width:100%;height:48px;transition:height .22s cubic-bezier(.22,1,.36,1);pointer-events:none;"></canvas>
      <div class="sv-axis" style="position:relative;height:11px;margin-top:3px;transition:opacity .18s ease;pointer-events:none;"></div>
    </div>

    <button type="button" class="sv-chip-expand" data-sv-interactive="1" title="展开频谱" style="
      display:none;pointer-events:auto;cursor:pointer;touch-action:manipulation;user-select:none;-webkit-app-region:no-drag;
      align-items:center;gap:5px;
      height:26px;padding:0 11px;border-radius:999px;
      border:1px solid rgba(255,255,255,.18);
      background:rgba(14,16,22,.46);
      box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 6px 18px rgba(0,0,0,.24);
      color:rgba(244,247,251,.94);
      font:11px/1 system-ui,'PingFang SC',sans-serif;
      backdrop-filter:blur(10px);
      -webkit-backdrop-filter:blur(10px);
    "><span style="display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none;">${SIGNATURE_SPECTRUM_SVG}</span><span>频谱</span></button>
  `;

  const capEl = shell.querySelector('.sv-cap');
  const titleEl = shell.querySelector('.sv-title');
  const ctrlGroup = shell.querySelector('.sv-ctrl-group');
  const metersEl = shell.querySelector('.sv-meters');
  const specWrapEl = shell.querySelector('.sv-spec-wrap');
  const canvas = shell.querySelector('canvas.sv-spec');
  const sg = canvas.getContext('2d');
  const axisEl = shell.querySelector('.sv-axis');
  const powerEl = shell.querySelector('[data-meter="power"]');
  const peakEl = shell.querySelector('[data-meter="peak"]');
  const shapeBtn = shell.querySelector('.sv-shape-btn');
  const shapeIconEl = shell.querySelector('[data-sv-shape-icon]');
  const shapeLabelEl = shell.querySelector('[data-sv-shape-label]');
  const paletteBtn = shell.querySelector('.sv-palette-btn');
  const paletteDotEl = shell.querySelector('[data-sv-palette-dot]');
  const collapseBtn = shell.querySelector('.sv-collapse-btn');
  const expandChip = shell.querySelector('.sv-chip-expand');

  let cachedPalette = resolvePalette(activePalette, ctx);
  let lastPaletteSig = '';

  const applySkin = (pal) => {
    const isDay = Boolean(pal && pal.isDaylight);
    const sig = `${collapsed ? 1 : 0}:${effectiveMode}:${opts().transparentBg === true ? 1 : 0}:${isDay ? 1 : 0}:${pal.swatch}`;
    if (sig === lastPaletteSig) return;
    lastPaletteSig = sig;

    if (paletteDotEl) paletteDotEl.style.background = pal.swatch;
    const pPreset = PRESET_PALETTES[normalizePaletteId(activePalette)] || PRESET_PALETTES.theme;
    paletteBtn.title = `配色：${pPreset.label}（点击切换）`;

    const inkMain = isDay ? '#18181b' : '#f4f7fb';
    const inkSoft = isDay ? 'rgba(24,24,27,0.58)' : 'rgba(236,240,248,0.62)';
    const btnBg = isDay ? 'rgba(24,24,27,0.07)' : 'rgba(255,255,255,0.09)';
    const btnBorder = isDay ? 'rgba(24,24,27,0.14)' : 'rgba(255,255,255,0.16)';

    shell.style.color = inkMain;
    capEl.style.color = inkSoft;
    for (const btn of [shapeBtn, paletteBtn, collapseBtn]) {
      btn.style.background = btnBg;
      btn.style.borderColor = btnBorder;
      btn.style.color = inkMain;
    }
    for (const el of shell.querySelectorAll('.sv-meter-lbl, .sv-meter-unit')) el.style.color = inkSoft;
    for (const el of shell.querySelectorAll('.sv-meter-val')) el.style.color = inkMain;
    for (const el of axisEl.querySelectorAll('span')) el.style.color = isDay ? 'rgba(24,24,27,0.48)' : 'rgba(236,240,248,0.48)';

    expandChip.style.background = isDay ? 'rgba(255,255,255,0.72)' : 'rgba(14,16,22,0.48)';
    expandChip.style.borderColor = btnBorder;
    expandChip.style.color = inkMain;

    if (collapsed) {
      shell.style.display = 'inline-flex';
      shell.style.height = 'auto';
      shell.style.background = 'transparent';
      shell.style.boxShadow = 'none';
      shell.style.padding = '0';
      shell.style.borderRadius = '999px';
      for (const p of ['backdrop-filter', '-webkit-backdrop-filter']) {
        try { shell.style.setProperty(p, 'none'); } catch (_) {}
      }
      return;
    }
    const isMin = effectiveMode === 'minimal';
    const transparent = opts().transparentBg === true;
    shell.style.borderRadius = isMin ? '999px' : '14px';
    shell.style.padding = isMin
      ? (transparent ? '2px 4px' : '4px 6px 4px 10px')
      : '7px 10px 6px';
    shell.style.background = transparent
      ? 'transparent'
      : (isMin
          ? (isDay ? 'rgba(255,255,255,0.56)' : 'rgba(14,16,22,0.34)')
          : (isDay ? 'rgba(255,255,255,0.68)' : 'rgba(14,16,22,0.42)'));
    shell.style.boxShadow = transparent
      ? 'none'
      : (isDay
          ? 'inset 0 1px 0 rgba(255,255,255,0.85), inset 0 0 0 1px rgba(24,24,27,0.08), 0 8px 24px rgba(15,23,42,0.12)'
          : 'inset 0 1px 0 rgba(255,255,255,0.14), inset 0 0 0 1px rgba(255,255,255,0.08), 0 10px 28px rgba(0,0,0,0.28)');
    for (const p of ['backdrop-filter', '-webkit-backdrop-filter']) {
      try { shell.style.setProperty(p, transparent ? 'none' : (isMin ? 'blur(10px)' : 'blur(12px)')); } catch (_) {}
    }
  };

  const syncShapeChrome = () => {
    const meta = findShape(activeShape);
    if (shapeIconEl) shapeIconEl.innerHTML = SHAPE_ICON_SVG[meta.id] || SHAPE_ICON_SVG.bars;
    if (shapeLabelEl) shapeLabelEl.textContent = meta.label;
    shell.setAttribute('data-sv-shape', meta.id);
    shell.setAttribute('data-sv-palette', activePalette);

    if (collapsed) {
      capEl.style.display = 'none';
      metersEl.style.display = 'none';
      specWrapEl.style.display = 'none';
      expandChip.style.display = 'inline-flex';
      shell.style.display = 'inline-flex';
      shell.style.flexDirection = 'row';
      shell.style.alignItems = 'center';
      shell.style.gap = '0px';
      shell.style.width = 'auto';
      shell.style.height = 'auto';
      applySkin(cachedPalette);
      return;
    }

    expandChip.style.display = 'none';
    specWrapEl.style.display = 'block';

    if (effectiveMode === 'minimal') {
      shell.style.display = 'flex';
      shell.style.flexDirection = 'row';
      shell.style.alignItems = 'center';
      shell.style.gap = '7px';
      shell.style.width = 'min(312px, calc(100vw - 28px))';
      shell.style.height = '34px';
      specWrapEl.style.order = '1';
      specWrapEl.style.flex = '1 1 auto';
      specWrapEl.style.minWidth = '96px';
      capEl.style.order = '2';
      capEl.style.flex = '0 0 auto';
      capEl.style.display = 'flex';
      capEl.style.justifyContent = 'flex-end';
      capEl.style.marginBottom = '0px';
      capEl.style.opacity = '0.92';
      titleEl.style.display = 'none';
      ctrlGroup.style.gap = '3px';
      shapeBtn.style.height = '22px';
      shapeBtn.style.padding = '0 7px';
      shapeBtn.style.fontSize = '10px';
      paletteBtn.style.width = '22px';
      paletteBtn.style.height = '22px';
      collapseBtn.style.width = '22px';
      collapseBtn.style.height = '22px';
      metersEl.style.display = 'none';
      canvas.style.height = meta.tall ? '28px' : '22px';
      axisEl.style.display = 'none';
      axisEl.style.opacity = '0';
      axisEl.style.height = '0px';
      axisEl.style.marginTop = '0px';
    } else {
      shell.style.display = 'block';
      shell.style.flexDirection = '';
      shell.style.alignItems = '';
      shell.style.gap = '';
      shell.style.width = '224px';
      shell.style.height = 'auto';
      specWrapEl.style.order = '';
      specWrapEl.style.flex = '';
      specWrapEl.style.minWidth = '';
      capEl.style.order = '';
      capEl.style.flex = '';
      capEl.style.display = 'flex';
      capEl.style.justifyContent = 'space-between';
      capEl.style.marginBottom = '4px';
      capEl.style.opacity = '1';
      titleEl.style.display = 'inline';
      ctrlGroup.style.gap = '4px';
      shapeBtn.style.height = '24px';
      shapeBtn.style.padding = '0 9px';
      shapeBtn.style.fontSize = '10.5px';
      paletteBtn.style.width = '24px';
      paletteBtn.style.height = '24px';
      collapseBtn.style.width = '24px';
      collapseBtn.style.height = '24px';
      metersEl.style.display = 'flex';
      canvas.style.height = meta.tall ? '68px' : '38px';
      axisEl.style.display = meta.tall ? 'none' : 'block';
      axisEl.style.opacity = meta.tall ? '0' : '1';
      axisEl.style.height = meta.tall ? '0px' : '11px';
      axisEl.style.marginTop = meta.tall ? '0px' : '3px';
    }

    shell.setAttribute('data-sv-mode', effectiveMode);
    shell.setAttribute('data-sv-collapsed', collapsed ? '1' : '0');
    applySkin(cachedPalette);
  };

  let viewW = 0, viewH = 0;
  const resize = () => {
    if (collapsed) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    viewW = rect.width;
    viewH = rect.height;
    const d = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(rect.width * d));
    canvas.height = Math.max(1, Math.round(rect.height * d));
    sg.setTransform(d, 0, 0, d, 0, 0);
  };

  const syncHostLyricReserve = () => {
    try {
      const rootEl = document.documentElement;
      if (!rootEl) return;
      const isPanelOpen = Boolean(typeof ctx.getDisplay === 'function' && ctx.getDisplay()?.isPanelOpen);
      const needsReserve = appView === 'player'
        && !isPanelOpen
        && !hiddenByDock
        && !collapsed
        && (effectiveMode === 'minimal' || getSettingPosition() === 'bottom-center');
      const nextVal = needsReserve
        ? `${Math.min(120, Math.max(36, Math.round(shell.getBoundingClientRect().height || 34) + 10))}px`
        : '0px';
      if (nextVal !== lastReserveVal) {
        lastReserveVal = nextVal;
        rootEl.style.setProperty('--folia-sv-bottom-reserve', nextVal);
      }
    } catch (_) {}
  };

  const applyVisibility = () => {
    const isPanelOpen = Boolean(typeof ctx.getDisplay === 'function' && ctx.getDisplay()?.isPanelOpen);
    const shouldHide = appView !== 'player' || isPanelOpen || hiddenByDock;
    if (shouldHide) {
      shell.style.opacity = '0';
      shell.style.pointerEvents = 'none';
    } else if (revealed) {
      shell.style.opacity = '1';
      shell.style.pointerEvents = collapsed ? 'auto' : 'none';
    }
    syncHostLyricReserve();
  };

  // 查找可见底栏胶囊
  const findBottomDockInfo = () => {
    const root = document.documentElement;
    const capsuleState = root ? (root.getAttribute('data-capsule') || '') : '';
    const ih = window.innerHeight || 0;
    const iw = window.innerWidth || 0;

    let dockExpanded = capsuleState === 'expanded' || capsuleState === 'quick';
    let bestRect = null;

    try {
      const candidates = document.querySelectorAll('.compact-capsule, [class*="floating-player" i], [data-testid="floating-player-controls"]');
      for (const el of candidates) {
        if (!el || el.nodeType !== 1) continue;
        if (el === shell || shell.contains(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 120 || r.height < 28) continue;
        const cs = window.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) continue;
        if (r.bottom < ih - 44) continue;
        if (r.width < iw * 0.4 && r.height > 120) continue;
        if (el.classList && el.classList.contains('compact-capsule') && r.height > 110) dockExpanded = true;
        if (r.height > 110 && r.height < ih * 0.55) dockExpanded = true;
        if (!bestRect || r.top < bestRect.top) bestRect = r;
      }
    } catch (_) {}

    return { capsuleState, dockExpanded, rect: bestRect };
  };

  const applyAiStatementGap = () => {
    try {
      const statements = document.querySelectorAll('[data-folia-ai-statement], .group\\/monet-description');
      if (!statements.length) return;
      const shouldLift = (effectiveMode === 'minimal' || getSettingPosition() === 'bottom-center') && !collapsed && !hiddenByDock && appView === 'player';
      if (!shouldLift) {
        for (const el of statements) {
          if (el.getAttribute('data-sv-lifted') === '1') {
            el.style.marginBottom = el.getAttribute('data-sv-orig-mb') || '';
            el.removeAttribute('data-sv-lifted');
            el.removeAttribute('data-sv-orig-mb');
          }
        }
        return;
      }
      const sr = shell.getBoundingClientRect();
      if (sr.width < 20 || sr.height < 10) return;
      for (const el of statements) {
        if (!el.isConnected) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 10 || r.height < 10) continue;
        const horizOverlap = r.left < sr.right + 12 && r.right > sr.left - 12;
        if (!horizOverlap) continue;
        if (r.bottom > sr.top - 12) {
          if (!el.hasAttribute('data-sv-orig-mb')) {
            el.setAttribute('data-sv-orig-mb', el.style.marginBottom || '');
          }
          const curMb = parseFloat(window.getComputedStyle(el).marginBottom) || 0;
          const needAdd = Math.ceil(r.bottom - (sr.top - 12));
          el.style.transition = 'margin-bottom .18s ease';
          el.style.marginBottom = `${Math.min(260, curMb + needAdd)}px`;
          el.setAttribute('data-sv-lifted', '1');
        }
      }
    } catch (_) {}
  };

  const applyAnchorPosition = (liftPx = 0) => {
    const pos = getSettingPosition();
    const cardAnchor = effectiveMode === 'card' ? effectiveAnchor : pos;
    if (collapsed) {
      shell.style.top = 'auto';
      shell.style.left = 'auto';
      shell.style.right = isNarrow() ? '14px' : '24px';
      shell.style.transform = 'none';
      return;
    }
    if (effectiveMode === 'minimal' || pos === 'bottom-center') {
      shell.style.top = 'auto';
      shell.style.right = 'auto';
      shell.style.left = '50%';
      shell.style.transform = 'translateX(-50%)';
      return;
    }
    if (cardAnchor === 'top-right') {
      shell.style.top = 'calc(64px + var(--safe-area-top, 0px))';
      shell.style.bottom = 'auto';
      shell.style.left = 'auto';
      shell.style.right = '24px';
      shell.style.transform = 'none';
      return;
    }
    shell.style.top = 'auto';
    if (cardAnchor === 'bottom-right') {
      shell.style.left = 'auto';
      shell.style.right = '24px';
      shell.style.transform = 'none';
    } else {
      shell.style.right = 'auto';
      shell.style.left = '24px';
      shell.style.transform = 'none';
    }
    const baseBottom = 20;
    const cRect = container.getBoundingClientRect();
    const curH = shell.getBoundingClientRect().height || 120;
    // 严格保证 top >= cRect.top + 72，绝对不进入顶部标题栏拖拽区
    const maxSafeBottom = Math.max(baseBottom, Math.floor((cRect.height || window.innerHeight || 800) - curH - 72));
    shell.style.bottom = `${Math.min(maxSafeBottom, baseBottom + Math.max(0, liftPx))}px`;
  };

  // 极简模式 / 居中 / 折叠态定位
  const placeMinimalOrCollapsed = () => {
    const isPanelOpen = Boolean(typeof ctx.getDisplay === 'function' && ctx.getDisplay()?.isPanelOpen);
    const { capsuleState, dockExpanded, rect } = findBottomDockInfo();
    hiddenByDock = dockExpanded || isPanelOpen;

    applyAnchorPosition(0);

    const ih = window.innerHeight || 0;
    if (rect && !dockExpanded && rect.height >= 40 && rect.height <= 110) {
      const b = Math.max(12, Math.round(ih - rect.top + 6));
      shell.style.bottom = `${b}px`;
    } else if (capsuleState === 'none') {
      shell.style.bottom = 'calc(14px + env(safe-area-inset-bottom, 0px))';
    } else {
      shell.style.bottom = isNarrow()
        ? 'calc(80px + env(safe-area-inset-bottom, 0px))'
        : 'calc(20px + env(safe-area-inset-bottom, 0px))';
    }

    reveal();
    applyVisibility();
    syncHostLyricReserve();
    applyAiStatementGap();
  };

  const syncLayoutMode = (forcePlace = false) => {
    const nextMode = resolveEffectiveMode();
    const changed = nextMode !== effectiveMode;
    effectiveMode = nextMode;
    if (changed || forcePlace) {
      syncShapeChrome();
      if (effectiveMode === 'minimal' || collapsed || getSettingPosition() === 'bottom-center') {
        avoidLiftPx = 0;
        effectiveAnchor = getSettingPosition();
        placeMinimalOrCollapsed();
      } else {
        hiddenByDock = false;
        effectiveAnchor = getSettingPosition();
        applyAnchorPosition(avoidLiftPx);
        applyVisibility();
      }
      requestAnimationFrame(resize);
    }
  };

  const triggerTick = () => {
    try {
      if (typeof window.__ohosHaptic === 'function') window.__ohosHaptic(6, 'tick');
    } catch (_) {}
  };

  const setShape = (id, persist = true) => {
    const meta = findShape(id);
    activeShape = meta.id;
    if (persist) saveShape(meta.id);
    syncShapeChrome();
    applyAnchorPosition(avoidLiftPx);
    requestAnimationFrame(resize);
    schedulePlace(true);
    triggerTick();
    log(`频谱形态 -> ${meta.id} (${meta.label})`);
  };

  const cycleShape = () => {
    const idx = SHAPES.findIndex((s) => s.id === activeShape);
    const next = SHAPES[(idx + 1) % SHAPES.length];
    setShape(next.id, true);
  };

  const setPalette = (id, persist = true) => {
    const nid = normalizePaletteId(id);
    activePalette = nid;
    if (persist) savePalette(nid);
    cachedPalette = resolvePalette(activePalette, ctx);
    lastPaletteSig = '';
    syncShapeChrome();
    triggerTick();
    log(`频谱配色 -> ${nid}`);
  };

  const cyclePalette = () => {
    const idx = PALETTE_ORDER.indexOf(normalizePaletteId(activePalette));
    const next = PALETTE_ORDER[(idx + 1) % PALETTE_ORDER.length];
    setPalette(next, true);
  };

  const setCollapsed = (flag, persist = true) => {
    collapsed = Boolean(flag);
    if (persist) saveCollapsed(collapsed);
    syncShapeChrome();
    if (collapsed || effectiveMode === 'minimal' || getSettingPosition() === 'bottom-center') {
      placeMinimalOrCollapsed();
    } else {
      applyAnchorPosition(avoidLiftPx);
      requestAnimationFrame(() => {
        resize();
        schedulePlace(true);
      });
    }
    applyVisibility();
    syncHostLyricReserve();
    triggerTick();
  };

  const stopBubble = (el) => {
    for (const evName of ['pointerdown', 'mousedown', 'touchstart']) {
      el.addEventListener(evName, (e) => {
        e.stopPropagation();
      }, { passive: true });
    }
  };
  for (const el of [shapeBtn, paletteBtn, collapseBtn, expandChip, specWrapEl]) {
    stopBubble(el);
  }

  shapeBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    cycleShape();
  });

  paletteBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    cyclePalette();
  });

  specWrapEl.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    cycleShape();
  });

  collapseBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setCollapsed(true, true);
  });

  expandChip.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setCollapsed(false, true);
  });

  // 便于调试脚本或宿主控制
  window.__foliaSvSetShape = (id) => {
    if (SHAPES.some((s) => s.id === id)) {
      setShape(id, true);
      return activeShape;
    }
    return null;
  };
  window.__foliaSvSetPalette = (id) => {
    const nid = normalizePaletteId(id);
    setPalette(nid, true);
    return activePalette;
  };
  window.__foliaSvSetCollapsed = (flag) => {
    setCollapsed(Boolean(flag), true);
    return collapsed;
  };
  window.__foliaSvSetDisplayMode = (mode) => {
    if (mode === 'auto' || mode === 'minimal' || mode === 'card') {
      displayModeOverride = mode;
      syncLayoutMode(true);
      return effectiveMode;
    }
    return null;
  };
  window.__foliaSvGetState = () => ({
    shape: activeShape,
    palette: activePalette,
    resolvedColors: cachedPalette.on,
    isDaylight: cachedPalette.isDaylight,
    position: getSettingPosition(),
    shapes: SHAPES.map((s) => s.id),
    palettes: PALETTE_ORDER.slice(),
    mode: effectiveMode,
    displayMode: getSettingDisplayMode(),
    collapsed,
    hiddenByDock,
  });

  effectiveMode = resolveEffectiveMode();
  let lastModeCheck = `${displayModeOverride || opts().displayMode || 'auto'}:${isNarrow() ? 'n' : 'w'}:${getSettingPosition()}`;
  syncShapeChrome();
  container.appendChild(shell);

  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  resize();

  /* 自动避让逻辑（卡片模式优先切空角，严禁直冲居中歌词主区或顶部标题栏 y < 72） */
  const AVOID = {
    step: 16, maxLift: 80,
    interval: 450, retryMax: 3200, forcedGap: 140,
    bleedRatio: 0.6, minArea: 80, cols: 4, rows: 3,
    smoothBack: 3000, cooldown: 1200,
  };

  const rectForCorner = (corner, curW, curH, cRect, liftPx = 0) => {
    if (corner === 'top-right') {
      const safeTop = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-area-top') || '0') || 0;
      return { left: cRect.right - 24 - curW, top: cRect.top + 64 + safeTop, width: curW, height: curH };
    }
    if (corner === 'bottom-right') {
      return { left: cRect.right - 24 - curW, top: cRect.bottom - 20 - liftPx - curH, width: curW, height: curH };
    }
    return { left: cRect.left + 24, top: cRect.bottom - 20 - liftPx - curH, width: curW, height: curH };
  };

  const hitRoot = (() => {
    try {
      const r = container.getRootNode && container.getRootNode();
      if (r && typeof r.elementsFromPoint === 'function') return r;
    } catch (_) {}
    return null;
  })();

  const hitAt = (x, y) => {
    if (hitRoot) {
      try {
        const list = hitRoot.elementsFromPoint(x, y);
        if (list && list.length) return list;
      } catch (_) {}
    }
    try {
      return document.elementsFromPoint ? document.elementsFromPoint(x, y) : [];
    } catch (_) {
      return [];
    }
  };

  const coversContainer = (node) => {
    let n = container;
    while (n) {
      if (n === node) return true;
      n = n.parentNode || n.host || null;
    }
    return false;
  };

  const paints = (node, cs) => {
    const tag = node.tagName;
    if (tag === 'IMG' || tag === 'CANVAS' || tag === 'VIDEO' || tag === 'PICTURE') return true;
    if (cs) {
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
      const m = /rgba?\(([^)]+)\)/.exec(cs.backgroundColor || '');
      if (m) {
        const p = m[1].split(',').map(Number);
        if ((p.length > 3 ? p[3] : 1) > 0.08) return true;
      }
      if ((parseFloat(cs.borderTopWidth) || 0) > 0) return true;
    }
    return node.children.length === 0 && (node.textContent || '').trim().length > 0;
  };

  const blockerAt = (x, y, stageArea) => {
    for (const node of hitAt(x, y)) {
      if (!node || node.nodeType !== 1) continue;
      if (node === shell || shell.contains(node)) continue;
      let nr = null;
      try { nr = node.getBoundingClientRect(); } catch (_) {}
      if (!nr || nr.width * nr.height < AVOID.minArea) continue;
      if (stageArea > 0 && nr.width * nr.height >= stageArea * AVOID.bleedRatio) continue;
      let cs = null;
      try { cs = window.getComputedStyle(node); } catch (_) {}
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) continue;
      if (coversContainer(node)) continue;
      if (!paints(node, cs)) continue;
      return true;
    }
    return false;
  };

  const scoreRect = (r, cRect) => {
    if (!r.width || !r.height) return Number.MAX_SAFE_INTEGER;
    const stageArea = cRect.width * cRect.height;
    let hits = 0;
    for (let iy = 0; iy < AVOID.rows; iy += 1) {
      for (let ix = 0; ix < AVOID.cols; ix += 1) {
        if (blockerAt(r.left + ((ix + 0.5) / AVOID.cols) * r.width, r.top + ((iy + 0.5) / AVOID.rows) * r.height, stageArea)) hits += 1;
      }
    }
    return hits;
  };

  let blocked = 0, cleanSince = 0, cooldownUntil = 0;
  let revealed = false, nextScan = 0, lastForced = 0;
  const reveal = () => {
    if (!revealed) {
      revealed = true;
      applyVisibility();
    }
  };
  const revealTimer = setTimeout(reveal, 450);

  const autoPlace = (now, forced) => {
    if (effectiveMode === 'minimal' || collapsed || getSettingPosition() === 'bottom-center') {
      placeMinimalOrCollapsed();
      nextScan = now + 260;
      return;
    }

    const pref = getSettingPosition();
    const display = typeof ctx.getDisplay === 'function' ? ctx.getDisplay() : null;
    hiddenByDock = false;
    if (opts().autoAvoid === false || pref === 'top-right') {
      effectiveAnchor = pref;
      avoidLiftPx = 0;
      applyAnchorPosition(0);
      reveal();
      applyVisibility();
      syncHostLyricReserve();
      return;
    }
    if (appView !== 'player' || (display && display.isPanelOpen)) {
      applyAnchorPosition(avoidLiftPx);
      applyVisibility();
      syncHostLyricReserve();
      nextScan = now + AVOID.retryMax;
      return;
    }
    if (forced) {
      if (now - lastForced < AVOID.forcedGap) return;
      lastForced = now;
    } else if (now < nextScan) return;

    const cRect = container.getBoundingClientRect();
    if (cRect.width < 160 || cRect.height < 120) return;
    applyAnchorPosition(avoidLiftPx);
    const cur = shell.getBoundingClientRect();
    if (cur.width < 60 || cur.height < 40) return;

    const curScore = scoreRect(cur, cRect);
    if (curScore > 0) { blocked += 1; cleanSince = 0; }
    else { blocked = 0; if (!cleanSince) cleanSince = now; }

    const maxLift = Math.max(0, Math.min(AVOID.maxLift, Math.floor(cRect.height - cur.height - 92)));
    let nextAnchor = effectiveAnchor;
    let nextLift = avoidLiftPx;

    if (curScore === 0 && (effectiveAnchor !== pref || avoidLiftPx > 0) && now - cleanSince > AVOID.smoothBack && now >= cooldownUntil) {
      const testPref = rectForCorner(pref, cur.width, cur.height, cRect, 0);
      if (scoreRect(testPref, cRect) === 0) {
        nextAnchor = pref;
        nextLift = 0;
      }
    } else if (blocked >= 2 && now >= cooldownUntil) {
      const altCorner = pref === 'bottom-left' ? 'bottom-right' : 'bottom-left';
      const cornerOrder = [pref, altCorner, 'top-right'];
      let pickedCorner = null;
      for (const corner of cornerOrder) {
        const cand = rectForCorner(corner, cur.width, cur.height, cRect, 0);
        if (cand.top >= cRect.top + 60 && scoreRect(cand, cRect) === 0) {
          pickedCorner = corner;
          break;
        }
      }
      if (pickedCorner) {
        nextAnchor = pickedCorner;
        nextLift = 0;
      } else {
        for (let lift = AVOID.step; lift <= maxLift; lift += AVOID.step) {
          const cand = rectForCorner(pref, cur.width, cur.height, cRect, lift);
          if (cand.top < cRect.top + 72) break;
          if (scoreRect(cand, cRect) === 0) {
            nextAnchor = pref;
            nextLift = lift;
            break;
          }
        }
      }
    }

    if (nextAnchor !== effectiveAnchor || nextLift !== avoidLiftPx) {
      effectiveAnchor = nextAnchor;
      avoidLiftPx = nextLift;
      applyAnchorPosition(avoidLiftPx);
      cooldownUntil = now + AVOID.cooldown;
      blocked = 0;
      cleanSince = now;
    }
    nextScan = now + AVOID.interval;
    reveal();
    applyVisibility();
    syncHostLyricReserve();
  };

  applyAnchorPosition(0);
  autoPlace(performance.now(), true);

  let placeQueued = false, placeUrgent = false;
  const schedulePlace = (urgent) => {
    if (urgent) placeUrgent = true;
    if (placeQueued) return;
    placeQueued = true;
    requestAnimationFrame(() => {
      placeQueued = false; const u = placeUrgent; placeUrgent = false;
      autoPlace(performance.now(), u);
    });
  };

  const onWinResize = () => syncLayoutMode(true);
  window.addEventListener('resize', onWinResize, { passive: true });

  const dockMo = typeof MutationObserver === 'function'
    ? new MutationObserver(() => {
        if (effectiveMode === 'minimal' || collapsed || getSettingPosition() === 'bottom-center') placeMinimalOrCollapsed();
        else applyVisibility();
      })
    : null;
  if (dockMo && document.documentElement) {
    dockMo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-capsule', 'data-bottom-layout'],
    });
  }

  const co = typeof ResizeObserver === 'function' ? new ResizeObserver(() => schedulePlace(true)) : null;
  if (co) co.observe(container);

  const onCtxChange = () => {
    cachedPalette = resolvePalette(activePalette, ctx);
    lastPaletteSig = '';
    applySkin(cachedPalette);
    applyVisibility();
  };
  const offSub = typeof ctx.onChange === 'function'
    ? ctx.onChange(onCtxChange)
    : (typeof ctx.subscribe === 'function' ? ctx.subscribe(onCtxChange) : null);

  /* ---- 频率轴 ---- */
  let axisSpecLen = -1, axisSr = -1;
  const buildAxis = () => {
    let specLen = 1024;
    const a = getAudio();
    if (a && typeof a.getSpectrum === 'function') {
      const s = a.getSpectrum();
      if (s && s.length) specLen = s.length;
    }
    const sr = sampleRate();
    const top = computeTopBin(specLen, sr);
    const { binHz } = specInfo(specLen, sr);
    axisEl.innerHTML = '';
    const tickCol = cachedPalette.isDaylight ? 'rgba(24,24,27,0.48)' : 'rgba(236,240,248,0.48)';
    for (const i of AXIS_TICKS) {
      const f = Math.pow(i / (BARS - 1), 2) * top * binHz;
      const span = document.createElement('span');
      span.style.cssText = `position:absolute;top:0;font:9px/1 Consolas,"Cascadia Mono",monospace;color:${tickCol};white-space:nowrap;`;
      if (i === 0) span.style.left = '0';
      else if (i === BARS - 1) span.style.right = '0';
      else { span.style.left = ((i + 0.5) / BARS * 100) + '%'; span.style.transform = 'translateX(-50%)'; }
      span.textContent = i === 0 ? '0' : fmtHz(f);
      axisEl.appendChild(span);
    }
    axisSpecLen = specLen; axisSr = sr;
  };
  buildAxis();

  /* ---- 读数 ---- */
  let lastRead = 0;
  const readMeters = (now) => {
    if (effectiveMode === 'minimal' || collapsed) return;
    if (now - lastRead <= 120) return;
    lastRead = now;
    const a = getAudio();
    let power = 0, peakHz = 0;
    if (a) {
      if (typeof a.getPower === 'function') power = a.getPower();
      if (typeof a.getSpectrum === 'function') {
        const s = a.getSpectrum();
        if (s && s.length) {
          let peak = 0, peakIndex = 0;
          for (let i = 0; i < s.length; i += 1) {
            if (s[i] > peak) { peak = s[i]; peakIndex = i; }
          }
          peakHz = peak > 0 ? Math.round(peakIndex * specInfo(s.length, sampleRate()).binHz) : 0;
        }
      }
    }
    const db = Math.round(-60 + 60 * Math.max(0, Math.min(1, Number(power) || 0)));
    if (powerEl.textContent !== String(db)) powerEl.textContent = String(db);
    const peakText = peakHz > 0 ? (peakHz >= 1000 ? (peakHz / 1000).toFixed(1) + 'k' : String(peakHz)) : '—';
    if (peakEl.textContent !== peakText) peakEl.textContent = peakText;
  };

  /* ---- 8 种形态渲染核心（顺滑连续横向线性渐变 + 柔和圆角） ---- */
  const smooth = new Float32Array(BARS);
  const peaks = new Float32Array(BARS);
  let phase = 0;

  const sampleBars = (spectrum, idleBase) => {
    const specLen = spectrum ? spectrum.length : 1024;
    const top = computeTopBin(specLen, sampleRate());
    let avg = 0;
    for (let i = 0; i < BARS; i += 1) {
      let target = 0;
      if (spectrum) {
        const bin = Math.min(specLen - 1, Math.floor(Math.pow(i / (BARS - 1), 2) * top));
        target = spectrum[bin] / 255;
      } else if (idleBase) {
        target = 0.05 + 0.03 * Math.sin(phase * 1.5 + i * 0.26);
      }
      smooth[i] += (target - smooth[i]) * (target > smooth[i] ? 0.52 : 0.22);
      if (smooth[i] > peaks[i]) peaks[i] = smooth[i];
      else peaks[i] = Math.max(smooth[i], peaks[i] - 0.012);
      avg += smooth[i];
    }
    return avg / BARS;
  };

  const makeLinearGrad = (w, pal) => {
    const g = sg.createLinearGradient(0, 0, w, 0);
    g.addColorStop(0, pal.on[0]);
    g.addColorStop(0.5, pal.on[1]);
    g.addColorStop(1, pal.on[2]);
    return g;
  };

  const drawSmoothPath = (pts, baseY, closeFill) => {
    if (pts.length < 2) return;
    sg.beginPath();
    if (closeFill) sg.moveTo(pts[0].x, baseY);
    else sg.moveTo(pts[0].x, pts[0].y);
    if (closeFill) sg.lineTo(pts[0].x, pts[0].y);
    for (let i = 0; i < pts.length - 1; i += 1) {
      const xc = (pts[i].x + pts[i + 1].x) * 0.5;
      const yc = (pts[i].y + pts[i + 1].y) * 0.5;
      sg.quadraticCurveTo(pts[i].x, pts[i].y, xc, yc);
    }
    const last = pts[pts.length - 1];
    sg.lineTo(last.x, last.y);
    if (closeFill) {
      sg.lineTo(last.x, baseY);
      sg.closePath();
    }
  };

  const renderShape = (w, h, hasSignal, idleBase, pal) => {
    const bw = w / BARS;
    const avg = sampleBars(hasSignal, idleBase);
    const linGrad = makeLinearGrad(w, pal);
    const peakCol = pal.isDaylight ? 'rgba(24,24,27,0.52)' : 'rgba(255,255,255,0.78)';

    if (activeShape === 'mirror') {
      const cy = h * 0.5;
      sg.fillStyle = pal.isDaylight ? 'rgba(24,24,27,0.12)' : 'rgba(255,255,255,0.14)';
      sg.fillRect(0, cy - 0.5, w, 1);
      sg.fillStyle = linGrad;
      for (let i = 0; i < BARS; i += 1) {
        const bh = Math.max(1.8, smooth[i] * cy * 0.92);
        const x = i * bw;
        const rw = Math.max(1.8, bw - 2.1);
        sg.globalAlpha = 0.95;
        fillRoundRect(sg, x, cy - bh, rw, bh, rw * 0.45);
        sg.globalAlpha = 0.62;
        fillRoundRect(sg, x, cy + 1, rw, bh * 0.84, rw * 0.45);
      }
      sg.globalAlpha = 1;
      return;
    }

    if (activeShape === 'wave') {
      const pts = [];
      for (let i = 0; i < BARS; i += 1) {
        pts.push({ x: (i / (BARS - 1)) * w, y: h - 2 - smooth[i] * (h - 6) });
      }
      const gradFill = sg.createLinearGradient(0, 0, 0, h);
      gradFill.addColorStop(0, pal.glow);
      gradFill.addColorStop(1, 'rgba(0,0,0,0)');
      drawSmoothPath(pts, h, true);
      sg.fillStyle = gradFill;
      sg.fill();
      drawSmoothPath(pts, h, false);
      sg.strokeStyle = linGrad;
      sg.lineWidth = effectiveMode === 'minimal' ? 1.8 : 2.1;
      sg.shadowColor = pal.glow;
      sg.shadowBlur = 7;
      sg.stroke();
      sg.shadowBlur = 0;
      return;
    }

    if (activeShape === 'ring') {
      const cx = w * 0.5, cy = h * 0.5;
      const baseR = Math.min(w, h) * 0.25 + avg * 4;
      const maxLen = Math.min(w, h) * 0.22;
      sg.beginPath();
      sg.arc(cx, cy, Math.max(2, baseR - 2), 0, Math.PI * 2);
      sg.strokeStyle = pal.glow;
      sg.lineWidth = 1.25;
      sg.stroke();
      sg.strokeStyle = linGrad;
      sg.lineCap = 'round';
      sg.lineWidth = effectiveMode === 'minimal' ? 2.0 : 2.3;
      for (let i = 0; i < BARS; i += 1) {
        const ang = (i / BARS) * Math.PI * 2 - Math.PI * 0.5 + phase * 0.16;
        const len = Math.max(1.8, smooth[i] * maxLen);
        sg.beginPath();
        sg.moveTo(cx + Math.cos(ang) * baseR, cy + Math.sin(ang) * baseR);
        sg.lineTo(cx + Math.cos(ang) * (baseR + len), cy + Math.sin(ang) * (baseR + len));
        sg.stroke();
      }
      return;
    }

    if (activeShape === 'mountain') {
      const layers = [
        { shift: 0, gain: 0.92, col: pal.on[2], alpha: 0.34 },
        { shift: 6, gain: 0.78, col: pal.on[1], alpha: 0.46 },
        { shift: 14, gain: 0.65, col: pal.on[0], alpha: 0.60 },
      ];
      for (const l of layers) {
        const pts = [];
        for (let i = 0; i < BARS; i += 1) {
          const idx = Math.min(BARS - 1, Math.max(0, (i + l.shift) % BARS));
          pts.push({ x: (i / (BARS - 1)) * w, y: h - 1 - smooth[idx] * l.gain * (h - 4) });
        }
        drawSmoothPath(pts, h, true);
        sg.save();
        sg.globalAlpha = l.alpha;
        sg.fillStyle = l.col;
        sg.fill();
        sg.restore();
        drawSmoothPath(pts, h, false);
        sg.strokeStyle = l.col;
        sg.lineWidth = 1.2;
        sg.stroke();
      }
      return;
    }

    if (activeShape === 'dots') {
      const rows = Math.max(5, Math.min(9, Math.floor(h / 5)));
      const cellH = h / rows;
      const gap = effectiveMode === 'minimal' ? 1.5 : 2;
      const dotW = Math.max(2.0, bw - 2.2);
      const dotH = Math.max(2.0, cellH - gap);
      const dimCol = pal.isDaylight ? 'rgba(24,24,27,0.06)' : 'rgba(255,255,255,0.06)';
      for (let i = 0; i < BARS; i += 1) {
        const activeRows = Math.round(smooth[i] * rows);
        const peakRow = Math.min(rows - 1, Math.floor(peaks[i] * rows));
        const x = i * bw;
        for (let r = 0; r < rows; r += 1) {
          const y = h - (r + 1) * cellH + gap * 0.5;
          if (r < activeRows) {
            sg.fillStyle = linGrad;
            sg.globalAlpha = 0.72 + (r / rows) * 0.28;
            fillRoundRect(sg, x, y, dotW, dotH, 1.5);
          } else if (r === peakRow && peaks[i] > 0.08) {
            sg.fillStyle = peakCol;
            sg.globalAlpha = 0.88;
            fillRoundRect(sg, x, y, dotW, Math.max(1.4, dotH * 0.65), 1.2);
          } else if (idleBase) {
            sg.fillStyle = dimCol;
            sg.globalAlpha = 1;
            fillRoundRect(sg, x, y, dotW, dotH, 1.5);
          }
        }
      }
      sg.globalAlpha = 1;
      return;
    }

    if (activeShape === 'ribbon') {
      const cy = h * 0.5;
      for (let strand = 0; strand < 2; strand += 1) {
        const sign = strand === 0 ? 1 : -1;
        const pts = [];
        for (let i = 0; i < BARS; i += 1) {
          const t = i / (BARS - 1);
          const wave = Math.sin(t * Math.PI * 3 + phase * (1.8 + strand * 0.45)) * (0.28 + smooth[i] * 0.95);
          pts.push({ x: t * w, y: cy + sign * wave * cy * 0.76 });
        }
        drawSmoothPath(pts, cy, false);
        sg.strokeStyle = strand === 0 ? pal.on[0] : pal.on[2];
        sg.lineWidth = strand === 0 ? 2.1 : 1.7;
        sg.shadowColor = pal.glow;
        sg.shadowBlur = 7;
        sg.stroke();
        sg.shadowBlur = 0;
        sg.save();
        sg.globalAlpha = 0.16;
        drawSmoothPath(pts, cy, true);
        sg.fillStyle = strand === 0 ? pal.on[1] : pal.on[2];
        sg.fill();
        sg.restore();
      }
      return;
    }

    if (activeShape === 'halo') {
      const cx = w * 0.5, cy = h * 0.5;
      const baseR = Math.min(w, h) * 0.24 + avg * 5;
      const maxR = Math.min(w, h) * 0.18;
      const pts = [];
      for (let i = 0; i <= BARS; i += 1) {
        const idx = i % BARS;
        const ang = (idx / BARS) * Math.PI * 2 + phase * 0.25;
        const r = baseR + smooth[idx] * maxR + Math.sin(ang * 3 - phase * 1.4) * 1.8;
        pts.push({ x: cx + Math.cos(ang) * r, y: cy + Math.sin(ang) * r });
      }
      const g = sg.createRadialGradient(cx, cy, baseR * 0.12, cx, cy, baseR + maxR);
      g.addColorStop(0, pal.on[0]);
      g.addColorStop(0.55, pal.on[1]);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      sg.beginPath();
      for (let i = 0; i < pts.length; i += 1) {
        const p0 = pts[i];
        const p1 = pts[(i + 1) % pts.length];
        const mx = (p0.x + p1.x) * 0.5, my = (p0.y + p1.y) * 0.5;
        if (i === 0) sg.moveTo(mx, my);
        else sg.quadraticCurveTo(p0.x, p0.y, mx, my);
      }
      sg.closePath();
      sg.save();
      sg.globalAlpha = 0.72;
      sg.fillStyle = g;
      sg.fill();
      sg.restore();
      sg.strokeStyle = pal.on[2];
      sg.lineWidth = 1.5;
      sg.shadowColor = pal.glow;
      sg.shadowBlur = 9;
      sg.stroke();
      sg.shadowBlur = 0;
      return;
    }

    // 默认：bars 顺滑线性渐变 + 柔和圆角柱顶 + 落峰帽
    for (let i = 0; i < BARS; i += 1) {
      const x = i * bw;
      const rw = Math.max(1.8, bw - 2.3);
      if (hasSignal || idleBase) {
        const bh = Math.max(2.0, smooth[i] * h);
        sg.fillStyle = linGrad;
        sg.globalAlpha = hasSignal ? 0.94 : 0.48;
        fillRoundRect(sg, x, h - bh, rw, bh, rw * 0.45);
        if (hasSignal && peaks[i] > 0.06) {
          sg.globalAlpha = 0.85;
          sg.fillStyle = peakCol;
          fillRoundRect(sg, x, Math.max(0, h - peaks[i] * h - 2.2), rw, 1.5, 0.8);
        }
      }
    }
    sg.globalAlpha = 1;
  };

  let lastThemeCheckAt = 0;
  const paint = () => {
    const curOpts = opts();
    const settingMode = displayModeOverride || curOpts.displayMode || 'auto';
    const modeKey = `${settingMode}:${isNarrow() ? 'n' : 'w'}:${getSettingPosition()}`;
    if (modeKey !== lastModeCheck) {
      lastModeCheck = modeKey;
      syncLayoutMode(true);
    }
    if (curOpts.shape && curOpts.shape !== lastSettingShape) {
      lastSettingShape = curOpts.shape;
      setShape(curOpts.shape, true);
    }
    const optPal = normalizePaletteId(curOpts.palette);
    if (optPal !== lastSettingPalette) {
      lastSettingPalette = optPal;
      setPalette(optPal, true);
    }
    const now = performance.now();
    if (now - lastThemeCheckAt > 400) {
      lastThemeCheckAt = now;
      cachedPalette = resolvePalette(activePalette, ctx);
    }
    applySkin(cachedPalette);

    if (collapsed || hiddenByDock) return;
    const w = viewW, h = viewH;
    if (!w || !h) { readMeters(now); return; }
    sg.clearRect(0, 0, w, h);
    phase += 0.032;

    const a = getAudio();
    let spectrum = null;
    if (a && typeof a.getSpectrum === 'function') {
      const s = a.getSpectrum();
      if (s && s.length) spectrum = s;
    }
    if (effectiveMode === 'card' && spectrum && (spectrum.length !== axisSpecLen || sampleRate() !== axisSr)) buildAxis();

    renderShape(w, h, spectrum, curOpts.showIdleBase !== false, cachedPalette);
    readMeters(now);
  };

  const stopFrame = ctx.onFrame(() => paint());
  const stopPlaceTimer = ctx.every(350, () => autoPlace(performance.now()));

  return () => {
    stopFrame();
    stopPlaceTimer();
    window.removeEventListener('resize', onWinResize);
    if (notifyViewBack === onViewBack) notifyViewBack = null;
    clearTimeout(revealTimer);
    try { offSub && offSub(); } catch (_) {}
    try { ro.disconnect(); } catch (_) {}
    try { dockMo && dockMo.disconnect(); } catch (_) {}
    try { co && co.disconnect(); } catch (_) {}
    try { document.documentElement?.style.setProperty('--folia-sv-bottom-reserve', '0px'); } catch (_) {}
    try { shell.remove(); } catch (_) {}
    try {
      delete window.__foliaSvSetShape;
      delete window.__foliaSvSetPalette;
      delete window.__foliaSvSetCollapsed;
      delete window.__foliaSvSetDisplayMode;
      delete window.__foliaSvGetState;
    } catch (_) {}
  };
};

export default function activate(folium) {
  const section = folium.registries.settingsSections.register({
    id: 'spectrum-visualizer',
    label: { 'zh-CN': '频谱可视化', en: 'Spectrum visualizer' },
    description: {
      'zh-CN': '播放页频谱组件，默认跟随专辑主题色与底部锚定，支持 8 种形态、5 套配色与触控快切。',
      'en': 'A bottom-anchored player spectrum visualizer with album-theme gradient, 8 shapes, 5 palettes and touch controls.',
    },
    settings: [
      {
        key: 'position',
        type: 'select',
        label: { 'zh-CN': '显示位置', en: 'Position' },
        description: {
          'zh-CN': '宽屏卡片模式下的锚定位置，不会出现在左上角标题栏下方。',
          'en': 'Anchor position in wide-screen card mode.',
        },
        options: POSITIONS.map((p) => ({ value: p.id, label: { 'zh-CN': p.label, en: p.en } })),
        defaultValue: 'bottom-left',
      },
      {
        key: 'displayMode',
        type: 'select',
        label: { 'zh-CN': '显示样式', en: 'Display mode' },
        description: {
          'zh-CN': '自动模式下窄屏使用极简透明条（贴底栏上方），宽屏使用精简玻璃卡片。',
          'en': 'Auto uses a minimal transparent strip on narrow screens and a compact glass card on wide screens.',
        },
        options: DISPLAY_MODES.map((m) => ({ value: m.id, label: { 'zh-CN': m.label, en: m.en } })),
        defaultValue: 'auto',
      },
      {
        key: 'shape',
        type: 'select',
        label: { 'zh-CN': '频谱形状', en: 'Spectrum shape' },
        description: {
          'zh-CN': '选择频谱渲染形态，也可直接点击频谱图形或右上角胶囊循环切换。',
          'en': 'Choose the spectrum shape, or tap the visualizer or pill to cycle.',
        },
        options: SHAPES.map((s) => ({ value: s.id, label: { 'zh-CN': s.label, en: s.en } })),
        defaultValue: 'bars',
      },
      {
        key: 'palette',
        type: 'select',
        label: { 'zh-CN': '配色主题', en: 'Color palette' },
        description: {
          'zh-CN': '默认跟随当前歌曲专辑主题色生成通透渐变，也可点击右上角色点快切预设。',
          'en': 'Follows the album theme by default; tap the color dot to cycle presets.',
        },
        options: PALETTE_ORDER.map((id) => ({ value: id, label: { 'zh-CN': PRESET_PALETTES[id].label, en: PRESET_PALETTES[id].en } })),
        defaultValue: 'theme',
      },
      {
        key: 'showIdleBase',
        type: 'boolean',
        label: { 'zh-CN': '空闲时画底座', en: 'Idle base bar' },
        description: {
          'zh-CN': '无音频信号时是否在频谱最低位画微弱呼吸波形或线条。',
          'en': 'Show a subtle idle baseline when no audio signal is present.',
        },
        defaultValue: true,
      },
      {
        key: 'autoAvoid',
        type: 'boolean',
        label: { 'zh-CN': '自动避让', en: 'Auto avoid' },
        description: {
          'zh-CN': '仅在左下/右下卡片模式下微调上移避让，且绝不进入顶部标题栏区域。',
          'en': 'Subtle upward lift to avoid overlaps without entering the titlebar area.',
        },
        defaultValue: true,
      },
      {
        key: 'sampleRate',
        type: 'number',
        label: { 'zh-CN': '假定采样率（Hz）', en: 'Assumed sample rate (Hz)' },
        description: {
          'zh-CN': '默认 44100 Hz，峰值频率与频率轴按此折算。',
          'en': 'Default 44100 Hz used to compute peak frequency and axis ticks.',
        },
        min: 8000,
        max: 192000,
        step: 100,
        defaultValue: DEFAULT_SR,
      },
      {
        key: 'transparentBg',
        type: 'boolean',
        label: { 'zh-CN': '背景透明', en: 'Transparent background' },
        description: {
          'zh-CN': '去掉卡片底色、毛玻璃与描边，只留频谱与读数。',
          'en': 'Remove the card fill, blur and border.',
        },
        defaultValue: false,
      },
    ],
  });

  const offView = folium.events.on('app.viewChanged', (event) => {
    appView = event && typeof event.view === 'string' ? event.view : 'player';
    if (appView === 'player' && notifyViewBack) notifyViewBack();
  });

  const layerHandle = folium.registries.stageLayers.register({
    id: 'spectrum-widget',
    slot: 'player.stage.front',
    mount: (container, ctx) => mountStageWidget(section, container, ctx, folium.log),
  });

  return () => {
    try { offView(); } catch (_) {}
    try { layerHandle.unregister(); } catch (_) {}
    try { section.unregister(); } catch (_) {}
  };
}
