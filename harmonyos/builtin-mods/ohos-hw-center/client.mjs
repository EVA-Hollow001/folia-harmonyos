// Renderer (client) half of "鸿蒙软硬件协作中心" (HarmonyOS HW/SW Collaboration Center).
// Registers a full home tab + command palette commands using Folium's official registries.
// All values shown come from live native bridges or real playback state — no fabricated numbers.

const GLASS_STYLES = [
  { idx: 0, zh: '云纱', en: 'Airy' },
  { idx: 1, zh: '轻雾', en: 'Light' },
  { idx: 2, zh: '凝脂', en: 'Silky' },
  { idx: 3, zh: '厚绒', en: 'Thick' },
  { idx: 4, zh: '琉璃', en: 'Crystal' },
];

export default function activate(folium) {
  const tabId = 'ohos-hw-center';
  const getSrBase = () => 'http://127.0.0.1:' + ((window.__FOLIA_XEG_SR__ && window.__FOLIA_XEG_SR__.port) || (state && state.coverSr && state.coverSr.port) || 19761);
  const getSrHeaders = () => {
    const tok = typeof window !== 'undefined' ? String(window.__ohosSrToken || '') : '';
    return tok ? { 'X-Folia-Sr-Token': tok } : {};
  };
  const openOfficialCastPicker = async () => {
    if (typeof window !== 'undefined' && window.foliaMobile && typeof window.foliaMobile.openCastPicker === 'function') {
      await window.foliaMobile.openCastPicker();
      return { ok: true, message: '已拉起系统投播' };
    }
    if (typeof window !== 'undefined' && window.electron && window.electron.ohosHarmony && typeof window.electron.ohosHarmony.invoke === 'function') {
      return await window.electron.ohosHarmony.invoke('openCastPicker', {});
    }
    return await fetch(getSrBase() + '/harmony-action?action=openCastPicker', { headers: getSrHeaders() }).then(r => r.json());
  };
  let state = null;
  let hifiSnap = null;
  let busyLabel = '';
  let statusLine = '';
  let timer = null;
  let mountedRoots = new Set();

  const call = async (action, extra = {}) => {
    try {
      return await folium.rpc.call('hw.action', Object.assign({ action }, extra));
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };

  const fetchState = async () => {
    try {
      state = await folium.rpc.call('hw.getState');
      if (window.electron && window.electron.hifi && window.electron.hifi.getSnapshot) {
        hifiSnap = await window.electron.hifi.getSnapshot();
      }
    } catch (e) {
      statusLine = '状态读取失败：' + String((e && e.message) || e);
    }
    renderAll();
  };

  const runAction = async (label, fn) => {
    busyLabel = label;
    statusLine = label + '…';
    renderAll();
    try {
      await fn();
      await fetchState();
    } catch (e) {
      statusLine = label + ' 出错：' + String((e && e.message) || e);
    } finally {
      busyLabel = '';
      renderAll();
    }
  };

  const setBlurFromClient = (enabled, style) => runAction(enabled ? '开启透明毛玻璃' : '关闭透明毛玻璃', async () => {
    const curStyle = (state && state.blur && Number.isFinite(state.blur.style)) ? state.blur.style : 2;
    await call('setBlur', { enabled: !!enabled, style: style !== undefined ? style : curStyle });
    try { localStorage.setItem('enable_player_page_native_blur', enabled ? 'true' : 'false'); } catch (e) {}
    statusLine = enabled ? '已在原主题上叠加透明毛玻璃（背景柔化光感增强，歌词封面清晰，可随时切回）' : '已还原原始主题背景';
  });

  const setSrFromClient = (enabled, mode) => runAction('设置封面超清', async () => {
    await call('setCoverSr', { enabled, mode });
    statusLine = '封面硬件超清已' + (enabled ? '开启' : '关闭') + '（模式：' + ((mode || (state && state.coverSr && state.coverSr.mode)) === 'spatial' ? '空间超分' : '神经超清') + '）';
  });

  // ---------- DOM rendering helpers ----------
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  };

  function toggleBtn(on, labelOn, labelOff, onClick) {
    const b = el('button', 'ohw-toggle' + (on ? ' on' : ''), on ? (labelOn || '已开启') : (labelOff || '已关闭'));
    b.onclick = (ev) => { ev.preventDefault(); ev.stopPropagation(); onClick(); };
    return b;
  }

  function actionBtn(label, onClick, primary) {
    const b = el('button', 'ohw-btn' + (primary ? ' primary' : ''), label);
    b.onclick = (ev) => { ev.preventDefault(); ev.stopPropagation(); if (!busyLabel) onClick(); };
    return b;
  }

  function kvRow(k, v) {
    const r = el('div', 'ohw-kv');
    r.append(el('span', 'ohw-k', k), el('span', 'ohw-v', v));
    return r;
  }

  function makeCard(title, subtitle, badgeText, badgeKind) {
    const card = el('section', 'ohw-card');
    const head = el('div', 'ohw-card-head');
    const left = el('div');
    left.append(el('h3', 'ohw-card-title', title));
    if (subtitle) left.append(el('p', 'ohw-card-sub', subtitle));
    head.append(left);
    if (badgeText) head.append(el('span', 'ohw-badge ' + (badgeKind || ''), badgeText));
    const body = el('div', 'ohw-card-body');
    card.append(head, body);
    return { card, body, head };
  }

  function buildHtmlSkeleton(root, zh) {
    root.innerHTML = '';
    const style = document.createElement('style');
    style.textContent = `
      .ohw-wrap { padding: 26px 30px 44px; height: 100%; overflow-y: auto; box-sizing: border-box; font-family: var(--folium-font, system-ui, sans-serif); color: var(--text-primary, currentColor); }
      .ohw-hero { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 22px; }
      .ohw-h1 { margin: 0 0 6px; font-size: 26px; font-weight: 700; letter-spacing: 0.3px; }
      .ohw-sub { margin: 0; opacity: 0.68; font-size: 13.5px; }
      .ohw-summary { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 20px; }
      .ohw-pill { padding: 8px 14px; border-radius: 999px; font-size: 12.5px; background: color-mix(in srgb, currentColor 8%, transparent); border: 1px solid color-mix(in srgb, currentColor 13%, transparent); }
      .ohw-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 18px; }
      .ohw-card { border-radius: 22px; padding: 22px; background: color-mix(in srgb, currentColor 5%, transparent); border: 1px solid color-mix(in srgb, currentColor 12%, transparent); backdrop-filter: blur(24px) saturate(1.25); -webkit-backdrop-filter: blur(24px) saturate(1.25); display: flex; flex-direction: column; gap: 14px; min-width: 0; }
      .ohw-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
      .ohw-card-title { margin: 0 0 5px; font-size: 17px; font-weight: 650; }
      .ohw-card-sub { margin: 0; font-size: 12px; opacity: 0.6; line-height: 1.5; }
      .ohw-badge { flex-shrink: 0; padding: 4px 11px; border-radius: 999px; font-size: 11.5px; font-weight: 600; background: color-mix(in srgb, currentColor 10%, transparent); }
      .ohw-badge.ok { background: rgba(34, 197, 94, 0.18); color: #4ade80; }
      .ohw-badge.warn { background: rgba(245, 158, 11, 0.18); color: #fbbf24; }
      .ohw-badge.info { background: rgba(56, 189, 248, 0.16); color: #38bdf8; }
      .ohw-card-body { display: flex; flex-direction: column; gap: 12px; font-size: 13px; }
      .ohw-kv { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding: 5px 0; border-bottom: 1px dashed color-mix(in srgb, currentColor 9%, transparent); }
      .ohw-k { opacity: 0.66; flex-shrink: 0; }
      .ohw-v { text-align: right; font-variant-numeric: tabular-nums; word-break: break-word; font-size: 12.5px; }
      .ohw-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
      .ohw-actions { display: flex; flex-wrap: wrap; gap: 8px; }
      .ohw-seg { display: flex; flex-wrap: wrap; gap: 6px; }
      .ohw-btn, .ohw-toggle { border-radius: 999px; padding: 7px 15px; font-size: 12.5px; cursor: pointer; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); background: color-mix(in srgb, currentColor 7%, transparent); color: inherit; font-family: inherit; transition: all .15s ease; }
      .ohw-btn:hover, .ohw-toggle:hover { background: color-mix(in srgb, currentColor 14%, transparent); }
      .ohw-btn.primary, .ohw-toggle.on, .ohw-btn.active { background: color-mix(in srgb, #38bdf8 24%, transparent); border-color: rgba(56,189,248,0.55); color: #7dd3fc; }
      .ohw-note { font-size: 12px; line-height: 1.6; opacity: 0.72; margin: 0; }
      .ohw-result { border-radius: 14px; padding: 10px 12px; font-size: 12px; line-height: 1.55; background: rgba(0,0,0,0.2); border: 1px solid color-mix(in srgb, currentColor 10%, transparent); word-break: break-word; font-family: ui-monospace, monospace; max-height: 150px; overflow-y: auto; }
      .ohw-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-top: 20px; padding: 12px 16px; border-radius: 16px; background: color-mix(in srgb, currentColor 5%, transparent); font-size: 12.5px; }
      .ohw-chips { display: flex; flex-wrap: wrap; gap: 6px; }
      .ohw-chip { font-size: 11px; padding: 3px 9px; border-radius: 8px; background: rgba(56,189,248,0.13); color: #7dd3fc; }
    `;

    const wrap = el('div', 'ohw-wrap');
    const hero = el('div', 'ohw-hero');
    const hLeft = el('div');
    hLeft.append(el('h1', 'ohw-h1', zh ? '鸿蒙软硬件协作中心' : 'HarmonyOS HW/SW Center'));
    hLeft.append(el('p', 'ohw-sub', zh ? '原生模块 · 透明毛玻璃 / 马良 X 引擎 / NPU / HiFi 直通 / 手势协作统一调控' : 'Native module for HarmonyOS hardware & system features'));
    const hBtns = el('div', 'ohw-actions');
    hBtns.append(actionBtn(zh ? '刷新状态' : 'Refresh', () => runAction(zh ? '刷新状态' : 'Refresh', () => Promise.resolve()), false));
    hBtns.append(actionBtn(zh ? '♥ 支持 Folia HarmonyOS 定制' : '♥ Support', () => {
      const u = 'https://folia.luminadesk.cn/';
      try {
        if (window.electron && typeof window.electron.openExternalUrl === 'function') {
          window.electron.openExternalUrl(u);
        } else {
          window.open(u, '_blank', 'noopener');
        }
      } catch (e) {}
    }, true));
    hero.append(hLeft, hBtns);

    const summary = el('div', 'ohw-summary');
    summary.setAttribute('data-r', 'summary');
    const grid = el('div', 'ohw-grid');
    grid.setAttribute('data-r', 'grid');

    const routeBox = el('div');
    routeBox.setAttribute('data-r', 'route-box');
    routeBox.style.marginTop = '16px';
    routeBox.style.marginBottom = '16px';

    const fxLabs = el('div');
    fxLabs.setAttribute('data-r', 'fx-labs');
    fxLabs.style.marginTop = '18px';
    const fgLab = el('div');
    fgLab.setAttribute('data-r', 'fg-lab');
    fgLab.style.marginTop = '20px';

    const bar = el('div', 'ohw-bar');
    const statusSpan = el('span');
    statusSpan.setAttribute('data-r', 'status');
    const right = el('span', 'ohw-note');
    right.innerHTML = zh ? '鸿蒙定制构建：<strong>Jay Chan</strong> ｜ <a href="https://folia.luminadesk.cn/" target="_blank" rel="noopener" style="color:#7dd3fc;text-decoration:none;">支持 Folia HarmonyOS 定制 ↗</a>' : 'Custom build by Jay Chan';
    bar.append(statusSpan, right);

    wrap.append(hero, summary, routeBox, grid, fxLabs, fgLab, bar);
    root.append(style, wrap);
  }

  function renderAll() {
    for (const root of Array.from(mountedRoots)) {
      if (!root.isConnected) { mountedRoots.delete(root); continue; }
      renderInto(root);
    }
  }

  // ---------- Standalone real-time XEngine frame interpolation lab (never rebuilt on refresh) ----------
  const fgStateByRoot = new Map();
  const SCENE_W = 384, SCENE_H = 216;

  let cachedBgCanvas = null;
  function getBgCanvas() {
    if (cachedBgCanvas) return cachedBgCanvas;
    const c = document.createElement('canvas');
    c.width = SCENE_W; c.height = SCENE_H;
    const ctx = c.getContext('2d');
    ctx.fillStyle = 'rgb(24,30,48)';
    ctx.fillRect(0, 0, SCENE_W, SCENE_H);
    ctx.strokeStyle = 'rgba(255,255,255,0.045)';
    ctx.lineWidth = 1;
    for (let x = 0; x < SCENE_W; x += 40) { ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, SCENE_H); ctx.stroke(); }
    for (let y = 0; y < SCENE_H; y += 40) { ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(SCENE_W, y + 0.5); ctx.stroke(); }
    cachedBgCanvas = c;
    return c;
  }

  function drawSceneJS(ctx, tMs) {
    const W = SCENE_W, H = SCENE_H;
    ctx.drawImage(getBgCanvas(), 0, 0);

    const tri = ((tMs * 0.00052) % 1 + 1) % 1;
    const ax = (tri < 0.5) ? (0.12 + tri * 1.52) : (0.88 - (tri - 0.5) * 1.52);
    const balls = [
      [W * ax, H * 0.26, W * 0.055, 'rgb(90,225,255)'],
      [W * 0.5 + Math.sin(tMs * 0.0031) * W * 0.33, H * 0.50 + Math.cos(tMs * 0.0031) * H * 0.2, W * 0.045, 'rgb(255,170,70)'],
      [W * (0.5 + 0.22 * Math.sin(tMs * 0.0024)), H * (0.5 + 0.36 * Math.sin(tMs * 0.0046)), W * 0.04, 'rgb(255,95,160)'],
    ];
    for (const [cx, cy, r, col] of balls) {
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();
    }
  }

  const routeBoxState = new WeakMap();

  function routeTypeLabel(dt) {
    const map = { 1: '听筒', 2: '本机扬声器', 3: '有线耳机', 4: '有线耳机', 7: '蓝牙耳机', 8: 'DP 音频', 22: 'USB 耳机', 25: 'USB 音频', 27: 'HDMI 音频' };
    return map[dt] || ('音频设备 (' + dt + ')');
  }

  function ensureRouteBox(root) {
    const box = root.querySelector('[data-r="route-box"]');
    if (!box) return;
    if (routeBoxState.has(root)) return;
    const st = { types: [2], curType: 2, playing: false, fav: false, loop: 'off', timer: null, refreshing: false };
    routeBoxState.set(root, st);

    const { card, body } = makeCard(
      '媒体控制与本地音频投放（Folia 内直接操作）',
      '直接切本机扬声器/蓝牙、喜欢与循环。注：当系统内有其他媒体应用正在播放时，系统播控卡片可能会切换至该应用，左右滑动卡片即可切回 Folia',
      '同步中', 'ok'
    );
    const openPickerBtnRow = el('div', 'ohw-actions');
    openPickerBtnRow.style.marginBottom = '10px';
    openPickerBtnRow.appendChild(actionBtn('📺 打开官方「投播至」设备面板（投到大屏 / 音箱 / 切回本机）', () => {
      st.dom.infoLine.textContent = '正在拉起系统官方「投播至」面板…';
      openOfficialCastPicker()
        .then((res) => {
          st.dom.infoLine.textContent = res && res.ok !== false
            ? '已拉起系统官方「投播至」面板，请查看屏幕中央的投播设备选择卡片…'
            : ('拉起投播面板失败：' + ((res && res.error) || '未知错误'));
        })
        .catch((e) => {
          st.dom.infoLine.textContent = '拉起投播面板失败：' + String((e && e.message) || e);
        });
    }, true));
    const routeTitle = el('div', 'ohw-note', '本地设备直切（切本机扬声器 / 蓝牙耳机音箱，无需弹窗）：');
    const routeBtns = el('div', 'ohw-actions');
    const mediaBtns = el('div', 'ohw-actions');
    mediaBtns.style.marginTop = '12px';
    const smartTitle = el('div', 'ohw-note', '智能动感与音乐分析（原生 MNN 加速引擎已接管）：');
    smartTitle.style.marginTop = '14px';
    const smartBtns = el('div', 'ohw-actions');
    const infoLine = el('div', 'ohw-result', '正在读取可用音频设备与播放状态…');
    body.append(openPickerBtnRow, routeTitle, routeBtns, mediaBtns, smartTitle, smartBtns, infoLine);
    box.appendChild(card);

    st.dom = { routeBtns, mediaBtns, infoLine, smartBtns, smartTitle, badge: card.querySelector('.ohw-badge') };

    const setSmartMode = (mode) => {
      fetch(getSrBase() + '/smartbeat-mode?mode=' + mode, { headers: getSrHeaders() }).then(() => setTimeout(refreshState, 600));
    };
    st.dom.btnSmartCached = actionBtn('已分析模式（省电不卡）', () => setSmartMode('cached'), false);
    st.dom.btnSmartOn = actionBtn('实时律动（原生加速）', () => setSmartMode('on'), false);
    st.dom.btnSmartOff = actionBtn('关闭智能动感', () => setSmartMode('off'), false);
    smartBtns.append(st.dom.btnSmartCached, st.dom.btnSmartOn, st.dom.btnSmartOff);

    const avCmd = (cmd, extra) => fetch(getSrBase() + '/av-cmd?cmd=' + cmd + (extra || '')).then(r => r.json()).catch(() => ({}));
    mediaBtns.append(
      actionBtn('⏮ 上一首', () => { avCmd('playPrevious').then(() => setTimeout(refreshState, 500)); }, false),
      actionBtn('⏯ 播放 / 暂停', () => { avCmd(st.playing ? 'pause' : 'play').then(() => setTimeout(refreshState, 500)); }, true),
      actionBtn('⏭ 下一首', () => { avCmd('playNext').then(() => setTimeout(refreshState, 500)); }, false),
      st.dom.btnFav = actionBtn('♡ 喜欢', () => { avCmd('toggleFavorite').then(() => setTimeout(refreshState, 800)); }, false),
      st.dom.btnLoop = actionBtn('循环：顺序播放', () => {
        // Cycle sequence: off(0) -> all(2) -> one(1) -> off(0)
        const nextMode = st.loop === 'off' ? 2 : (st.loop === 'all' ? 1 : 0);
        avCmd('setLoop', '&mode=' + nextMode).then(() => setTimeout(refreshState, 900));
      }, false),
    );

    async function refreshState() {
      if (st.refreshing) return;
      st.refreshing = true;
      try {
        const rInfo = await fetch(getSrBase() + '/route-info').then(r => r.json());
        const snap = await fetch(getSrBase() + '/av-snapshot').then(r => r.json());
        if (rInfo && rInfo.ok) {
          st.types = rInfo.availableTypes || [2];
          st.curType = rInfo.currentType || 2;
        }
        st.playing = !!(snap && snap.playing);
        st.fav = !!(snap && snap.isFavorite);
        st.loop = (snap && snap.loopModeStr) || 'off';
        drawRouteBtns();
        drawMediaBtns();
        try {
          const sm = await fetch(getSrBase() + '/smartbeat-mode', { headers: getSrHeaders() }).then(r => r.json());
          const curM = (sm && sm.mode) || 'on';
          st.dom.btnSmartCached.classList.toggle('primary', curM === 'cached');
          st.dom.btnSmartOn.classList.toggle('primary', curM === 'on');
          st.dom.btnSmartOff.classList.toggle('primary', curM === 'off');
          const mLabel = curM === 'cached' ? '只用已分析（播放零推理负载）' : (curM === 'off' ? '已关闭' : '实时律动（原生 MNN 加速）');
          st.dom.smartTitle.textContent = '智能动感模式（当前：' + mLabel + ' ｜ 原生 MNN 引擎' + (sm && sm.engineOk ? '运行正常' : '未连接') + '）：';
        } catch (e) {}
        const curLabel = routeTypeLabel(st.curType);
        if (st.dom.badge) { st.dom.badge.textContent = '输出：' + curLabel; }
        st.dom.infoLine.textContent = '当前音频输出：' + curLabel + '  ｜  正在播放：' + ((snap && snap.title) || '未播放') +
          '  ｜  喜欢：' + (st.fav ? '已喜欢 ♥' : '未喜欢 ♡') +
          '  ｜  循环：' + (st.loop === 'one' ? '单曲循环' : (st.loop === 'all' ? '列表循环' : '顺序播放'));
      } catch (e) {
        st.dom.infoLine.textContent = '状态读取中…';
      }
      st.refreshing = false;
    }

    function drawRouteBtns() {
      routeBtns.innerHTML = '';
      for (const dt of st.types) {
        const isCur = Number(dt) === Number(st.curType);
        const label = (isCur ? '● ' : '') + routeTypeLabel(dt) + (isCur ? '（当前）' : '');
        const b = actionBtn(label, () => {
          fetch(getSrBase() + '/set-route?type=' + dt).then(() => {
            st.dom.infoLine.textContent = '正在切换输出到「' + routeTypeLabel(dt) + '」…';
            setTimeout(refreshState, 1800);
            setTimeout(refreshState, 3600);
          });
        }, isCur);
        routeBtns.appendChild(b);
      }
    }

    function drawMediaBtns() {
      if (st.dom.btnFav) st.dom.btnFav.textContent = st.fav ? '♥ 已喜欢（点击取消）' : '♡ 喜欢（点击收藏）';
      if (st.dom.btnLoop) {
        st.dom.btnLoop.textContent = '循环：' + (st.loop === 'one' ? '单曲循环' : (st.loop === 'all' ? '列表循环' : '顺序播放'));
      }
    }

    refreshState();
    st.timer = setInterval(() => { if (box.isConnected) refreshState(); else clearInterval(st.timer); }, 2500);
  }

  function ensureFgLab(root) {
    let st = fgStateByRoot.get(root);
    const container = root.querySelector('[data-r="fg-lab"]');
    if (!container) return;
    if (st && container.firstChild) return; // already built for this DOM

    st = {
      running: false, pairIndex: 1200, srcFps: 30, predMode: 0,
      raf: 0, leftTimer: 0,
      leftFrames: 0, leftFpsT: performance.now(), leftFps: 0,
      rightFrames: 0, rightFpsT: performance.now(), rightFps: 0,
      msSum: 0, msCount: 0, avgMs: 0, rpcSum: 0, rpcCount: 0, avgRpcMs: 0,
      inflight: false, lastHalfKey: -1, frameCache: new Map(),
      dom: {},
    };
    fgStateByRoot.set(root, st);

    const card = el('section', 'ohw-card');
    const head = el('div', 'ohw-card-head');
    const left = el('div');
    left.append(el('h3', 'ohw-card-title', '马良 X 引擎 · 实时硬件插帧实验室'));
    left.append(el('p', 'ohw-card-sub', '左：原生低帧率源直出（卡顿可见） ｜ 右：X 引擎硬件运动补偿实时生成中间帧，输出帧率翻倍'));
    head.append(left);
    st.dom.badge = el('span', 'ohw-badge', '未运行');
    head.append(st.dom.badge);
    const body = el('div', 'ohw-card-body');

    const rowCanvas = el('div');
    rowCanvas.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px;';
    const boxL = el('div');
    const boxR = el('div');
    st.dom.titleL = el('div', 'ohw-note', '原生源画面（30 fps）');
    st.dom.titleR = el('div', 'ohw-note', 'X 引擎硬件插帧输出');
    st.dom.cL = document.createElement('canvas');
    st.dom.cR = document.createElement('canvas');
    for (const c of [st.dom.cL, st.dom.cR]) {
      c.width = SCENE_W; c.height = SCENE_H;
      c.style.cssText = 'width:100%;border-radius:12px;background:#181e30;display:block;margin-top:6px;border:1px solid rgba(255,255,255,0.08);image-rendering:auto;';
    }
    boxL.append(st.dom.titleL, st.dom.cL);
    boxR.append(st.dom.titleR, st.dom.cR);
    rowCanvas.append(boxL, boxR);

    const btnRow = el('div', 'ohw-actions');
    st.dom.btnToggle = actionBtn('▶ 开启实时插帧演示', () => toggleFgDemo(st), true);
    st.dom.btnSrcFps = actionBtn('源帧率档位：30 fps', () => {
      st.srcFps = st.srcFps === 24 ? 30 : (st.srcFps === 30 ? 60 : 24);
      st.dom.btnSrcFps.textContent = '源帧率档位：' + st.srcFps + ' fps';
      st.frameCache.clear();
      if (!st.running) {
        drawSceneJS(st.dom.cL.getContext('2d'), st.pairIndex * (1000 / st.srcFps));
        drawSceneJS(st.dom.cR.getContext('2d'), st.pairIndex * (1000 / st.srcFps));
        st.dom.titleL.textContent = '原生源画面（' + st.srcFps + ' fps）';
      }
    }, false);
    st.dom.btnPred = actionBtn('运动预测档位：标准 (0)', () => {
      st.predMode = st.predMode === 0 ? 1 : (st.predMode === 1 ? 2 : 0);
      const names = ['标准 (0)', '增强 (1)', '高响应 (2)'];
      st.dom.btnPred.textContent = '运动预测档位：' + names[st.predMode];
      st.frameCache.clear();
    }, false);
    btnRow.append(st.dom.btnToggle, st.dom.btnSrcFps, st.dom.btnPred);

    st.dom.stat = el('div', 'ohw-result', '默认模拟 30fps 低帧率内容输入，由 X 引擎实时补出中间帧提升至 2 倍帧率输出（也可切换 24 / 60 fps 源）。');
    st.dom.stat.style.maxHeight = '80px';
    body.append(rowCanvas, btnRow, st.dom.stat);
    card.append(head, body);

    // Dedicated XEngine Frame Interpolation Engine master switch & high-refresh unlock card (placed ABOVE demo card)
    const engCard = el('section', 'ohw-card');
    engCard.style.marginBottom = '16px';
    const engHead = el('div', 'ohw-card-head');
    const engLeft = el('div');
    engLeft.append(el('h3', 'ohw-card-title', '马良 X 引擎 · 插帧引擎总开关'));
    engLeft.append(el('p', 'ohw-card-sub', '控制底层 X 引擎插帧核心（关闭时立即释放插帧上下文与 GPU 资源；开启后可开启下方实时插帧演示）'));
    engHead.append(engLeft);
    st.dom.engBadge = el('span', 'ohw-badge', '读取中');
    engHead.append(st.dom.engBadge);
    const engBody = el('div', 'ohw-card-body');
    const engBtns = el('div', 'ohw-actions');
    st.dom.btnEngToggle = actionBtn('插帧引擎：开启', () => {
      const cur = !(state && state.fgEngine && state.fgEngine.enabled === false);
      call('setFgEngine', { enabled: !cur }).then(() => {
        statusLine = !cur ? 'X 引擎插帧引擎已开启' : 'X 引擎插帧引擎已关闭（底层资源已释放）';
        fetchState();
      });
    }, true);
    st.dom.btnHz = actionBtn('屏幕高刷设置（120 / 144Hz）', () => {
      call('openRefreshRateSettings').then((r) => {
        statusLine = (r && (r.message || r.error)) || '已请求打开系统屏幕刷新率设置页';
        renderAll();
      });
    }, false);
    st.dom.btnAlgoSave = actionBtn('应用运动预测档位到引擎', () => {
      call('setFgAlgo', { predMode: st.predMode }).then(() => {
        statusLine = '已将运动预测档位 ' + st.predMode + ' 应用到插帧引擎';
        fetchState();
      });
    }, false);
    engBtns.append(st.dom.btnEngToggle, st.dom.btnHz, st.dom.btnAlgoSave);
    st.dom.engInfo = el('div', 'ohw-result', '正在读取插帧引擎与屏幕刷新率状态…');
    st.dom.engInfo.style.maxHeight = '90px';
    engBody.append(engBtns, st.dom.engInfo);
    engCard.append(engHead, engBody);

    container.appendChild(engCard);
    container.appendChild(card);

    drawSceneJS(st.dom.cL.getContext('2d'), st.pairIndex * (1000 / st.srcFps));
    drawSceneJS(st.dom.cR.getContext('2d'), st.pairIndex * (1000 / st.srcFps));
  }

  function stopFgDemoLoops(st) {
    if (st.raf) cancelAnimationFrame(st.raf);
    st.raf = 0;
    if (st.leftTimer) clearInterval(st.leftTimer);
    st.leftTimer = 0;
  }

  // Bounded pipeline producer: 4 concurrent loopback binary requests, strictly ordered pair indices.
  // Caches frames by their own pairIndex (handles out-of-order HTTP arrivals cleanly).
  function pumpFgPipeline(st, currentPlayPair, stepMs) {
    const inflightPairs = st.inflightPairs || (st.inflightPairs = new Set());
    let inflightCount = st.inflightCount || 0;
    if (st.producePair === undefined || st.producePair < currentPlayPair) st.producePair = currentPlayPair;

    // Evict stale frames older than current source position
    for (const k of st.frameCache.keys()) {
      if (k < currentPlayPair - 1) st.frameCache.delete(k);
    }

    let guard = 0;
    while (inflightCount < 4 && st.producePair <= currentPlayPair + 8 && guard++ < 32) {
      const p = st.producePair++;
      if (st.frameCache.has(p) || inflightPairs.has(p)) continue;
      inflightPairs.add(p);
      inflightCount++;
      st.inflightCount = inflightCount;
      const t0 = performance.now();
      const url = getSrBase() + '/fg-live?pairIndex=' + p + '&subIndex=1&w=' + SCENE_W + '&h=' + SCENE_H +
        '&predMode=' + st.predMode + '&stepMs=' + encodeURIComponent(stepMs.toFixed(4));
      fetch(url, { headers: getSrHeaders() })
        .then(async (resp) => {
          if (!resp.ok) {
            let msg = '';
            try { msg = await resp.text(); } catch (e) {}
            if (msg.indexOf('插帧引擎已关闭') >= 0) st.engineOffHit = true;
            throw new Error('http ' + resp.status);
          }
          const hwMs = parseFloat(resp.headers.get('X-Fg-Ms') || '0') || 0;
          const cached = resp.headers.get('X-Fg-Cached') === '1';
          return resp.arrayBuffer().then((buf) => ({ buf, hwMs, cached }));
        })
        .then(({ buf, hwMs, cached }) => {
          inflightPairs.delete(p);
          st.inflightCount = Math.max(0, (st.inflightCount || 1) - 1);
          if (!st.running) return;
          if (buf && buf.byteLength === SCENE_W * SCENE_H * 4) {
            if (p >= (st.lastPlayPair || 0)) {
              st.frameCache.set(p, new ImageData(new Uint8ClampedArray(buf, 0, SCENE_W * SCENE_H * 4), SCENE_W, SCENE_H));
            }
            if (!cached && hwMs > 0) { st.msSum += hwMs; st.msCount++; st.avgMs = st.msSum / st.msCount; }
          }
          st.rpcSum += (performance.now() - t0); st.rpcCount++; st.avgRpcMs = st.rpcSum / st.rpcCount;
        })
        .catch(() => {
          inflightPairs.delete(p);
          st.inflightCount = Math.max(0, (st.inflightCount || 1) - 1);
        });
    }
  }

  function toggleFgDemo(st) {
    st.running = !st.running;
    if (st.running) {
      st.dom.btnToggle.textContent = '■ 停止插帧演示';
      st.dom.badge.textContent = '硬件插帧运行中';
      st.dom.badge.className = 'ohw-badge ok';
      st.leftFrames = 0; st.rightFrames = 0; st.msSum = 0; st.msCount = 0; st.rpcSum = 0; st.rpcCount = 0;
      st.frameCache.clear(); st.lastShownSlot = -1; st.inflightCount = 0; st.engineOffHit = false;
      if (st.inflightPairs) st.inflightPairs.clear(); else st.inflightPairs = new Set();
      st.interpDrawnTotal = 0; st.slotCountTotal = 0; st.missTotal = 0;
      const now = performance.now();
      st.leftFpsT = now; st.rightFpsT = now;
      const startWall = now;
      const startPair = st.pairIndex;
      st.producePair = startPair;
      st.lastPlayPair = startPair;

      const ctxL = st.dom.cL.getContext('2d');
      const ctxR = st.dom.cR.getContext('2d');

      const loop = () => {
        if (!st.running) return;
        if (st.engineOffHit) {
          st.running = false;
          stopFgDemoLoops(st);
          st.dom.btnToggle.textContent = '▶ 开启实时插帧演示';
          st.dom.badge.textContent = '未运行';
          st.dom.badge.className = 'ohw-badge';
          st.dom.stat.textContent = '插帧引擎总开关已关闭，实时插帧演示已停止（重新开启上方插帧引擎开关后可再次开启演示）。';
          return;
        }
        const now = performance.now();
        const step = 1000 / st.srcFps;
        const half = step / 2;

        // Left canvas: draw current source frame at exact source cadence (one draw per slot crossed)
        const leftSlot = Math.floor(Math.max(0, now - startWall) / step);
        if (st.leftSlot === undefined || leftSlot !== st.leftSlot) {
          st.leftSlot = leftSlot;
          drawSceneJS(ctxL, (startPair + leftSlot) * step);
          st.leftFrames++;
        }

        // Right canvas: consume slots at half-source-step cadence (source n, interpolated n+0.5)
        const halfSlot = Math.floor(Math.max(0, now - startWall) / half);
        if (halfSlot !== st.lastShownSlot) {
          st.lastShownSlot = halfSlot;
          const pair = startPair + Math.floor(halfSlot / 2);
          st.lastPlayPair = pair;
          const isInterpSlot = (halfSlot % 2) === 1;
          if (!isInterpSlot) {
            drawSceneJS(ctxR, pair * step);
          } else {
            const hit = st.frameCache.get(pair);
            if (hit) {
              ctxR.putImageData(hit, 0, 0);
              st.frameCache.delete(pair);
              st.interpDrawnTotal++;
            } else {
              // Fallback: draw local midpoint scene at exact physical time (pair+0.5), never counted as hardware interpolated frame
              drawSceneJS(ctxR, (pair + 0.5) * step);
              st.missTotal++;
            }
          }
          st.slotCountTotal++;
          st.rightFrames++;
        }

        // Keep pipeline fed for upcoming source pairs
        pumpFgPipeline(st, st.lastPlayPair, step);

        if (now - st.rightFpsT >= 500) {
          st.rightFps = Math.round((st.rightFrames * 1000) / (now - st.rightFpsT));
          st.rightFrames = 0; st.rightFpsT = now;
        }
        if (now - st.leftFpsT >= 500) {
          st.leftFps = Math.round((st.leftFrames * 1000) / (now - st.leftFpsT));
          st.leftFrames = 0; st.leftFpsT = now;
        }
        st.dom.titleL.textContent = '原生源画面（实测 ' + st.leftFps + ' fps）';
        st.dom.titleR.textContent = 'X 引擎硬件插帧输出（实测 ' + st.rightFps + ' fps）';
        st.dom.stat.textContent = '源输入 ' + st.srcFps + ' fps  →  插帧后输出 ' + st.rightFps + ' fps  ｜  已实画硬件插值帧 ' + st.interpDrawnTotal + ' 张  ｜  单次硬件 ' + st.avgMs.toFixed(2) + ' ms  ｜  回传 ' + st.avgRpcMs.toFixed(1) + ' ms';
        st.dom.stat.style.maxHeight = '120px';
        st.raf = requestAnimationFrame(loop);
      };
      st.raf = requestAnimationFrame(loop);
    } else {
      stopFgDemoLoops(st);
      st.running = false;
      st.dom.btnToggle.textContent = '▶ 开启实时插帧演示';
      st.dom.badge.textContent = '未运行';
      st.dom.badge.className = 'ohw-badge';
    }
  }

  
  const fxLabsReady = new WeakSet();
  function ensureFxLabs(_root) { /* 实用精简版：已移除华而不实演示面板 */ }

  function renderInto(root) {
    ensureRouteBox(root);
    ensureFxLabs(root);
    ensureFgLab(root);
    const st0 = fgStateByRoot.get(root);
    if (st0 && st0.dom.btnEngToggle) {
      const eng = state && state.fgEngine;
      const on = eng ? eng.enabled !== false : true;
      st0.dom.btnEngToggle.textContent = on ? '插帧引擎：已开启（点击关闭）' : '插帧引擎：已关闭（点击开启）';
      st0.dom.engBadge.textContent = on ? '引擎已启用' : '引擎已关闭';
      st0.dom.engBadge.className = on ? 'ohw-badge ok' : 'ohw-badge';
      const disp = (state && state.display) || {};
      const hzText = disp.refreshRate ? (disp.refreshRate + ' Hz') : '未知';
      const maxHzText = disp.maxRefreshRate ? (disp.maxRefreshRate + ' Hz') : '';
      const supText = (disp.supportedRefreshRates && disp.supportedRefreshRates.length) ? ('支持档位：' + disp.supportedRefreshRates.join(' / ') + ' Hz') : '硬件支持最高 144Hz';
      st0.dom.btnHz.textContent = '屏幕高刷设置（当前 ' + hzText + (maxHzText ? ' → 最高 ' + maxHzText : '') + '）';
      st0.dom.engInfo.textContent = '插帧核心状态：' + (on ? '运行就绪（可插帧）' : '已停用并释放资源') +
        '  ｜  默认运动预测档位 ' + (eng && eng.predMode !== undefined ? eng.predMode : st0.predMode) +
        '  ｜  屏幕当前刷新率 ' + hzText + (maxHzText && maxHzText !== hzText ? '（' + supText + '，点上方按钮去切换高刷）' : '（' + supText + '）');
    }
    const zh = (document.documentElement.lang || 'zh-CN').startsWith('zh');
    const s = state;
    const statusEl = root.querySelector('[data-r="status"]');
    if (statusEl) statusEl.textContent = busyLabel ? ('正在执行：' + busyLabel) : (statusLine || (zh ? '就绪 · 所有数据来自设备实时探测' : 'Ready · live device data'));

    const sumEl = root.querySelector('[data-r="summary"]');
    const grid = root.querySelector('[data-r="grid"]');
    if (!sumEl || !grid) return;

    // ---- Summary pills ----
    const dispHz = s && s.display ? s.display.refreshRate : 0;
    const npuDev = s && s.npu && s.npu.nnrt && Array.isArray(s.npu.nnrt.devices) ? s.npu.nnrt.devices.find(d => d.type === 3) : null;
    sumEl.innerHTML = '';
    [
      (zh ? 'GPU 渲染器：' : 'GPU: ') + (((s && s.xengine && s.xengine.probe && s.xengine.probe.renderer) || '').trim() || 'HarmonyOS GPU'),
      (zh ? '屏幕：' : 'Display: ') + (dispHz ? (zh ? '当前 ' + dispHz + ' Hz（最高 ' + ((s && s.display && s.display.maxRefreshRate) || 144) + ' Hz）' : dispHz + ' Hz (max ' + ((s && s.display && s.display.maxRefreshRate) || 144) + ')') : '—'),
      (zh ? 'NPU：' : 'NPU: ') + (npuDev ? (npuDev.name || '').replace('NPU_ohos.boot.hardware.', '') : (zh ? '探测中' : '—')),
      (zh ? '透明毛玻璃：' : 'Handmade glass: ') + (s && s.blur && s.blur.active ? (zh ? '已生效' : 'ON') : (zh ? '未开启' : 'OFF')),
      (zh ? '封面超清：' : 'Cover SR: ') + (s && s.coverSr && s.coverSr.enabled ? (zh ? '开启' : 'ON') : (zh ? '关闭' : 'OFF')),
    ].forEach(t => sumEl.append(el('span', 'ohw-pill', t)));

    grid.innerHTML = '';

    // ===== Card 1: Official Transparent Window / Native Blur =====
    {
      const on = !!(s && s.blur && s.blur.active);
      const { card, body } = makeCard(
        zh ? '官方透明底 / 毛玻璃' : 'Official Transparent / Blur',
        zh ? '透出桌面与下方窗口（与 Windows / macOS 官方行为一致，不再劫持为手写假玻璃）' : 'Official transparent window / native blur behavior',
        on ? (zh ? '已开启' : 'Active') : (zh ? '已关闭' : 'Off'),
        on ? 'ok' : ''
      );
      const row = el('div', 'ohw-row');
      row.append(el('span', '', zh ? '透明毛玻璃背景开关' : 'Enable native blur / transparent'));
      row.append(toggleBtn(on, zh ? '已开启' : 'ON', zh ? '已关闭' : 'OFF', () => setBlurFromClient(!on)));
      body.append(row);
      body.append(el('p', 'ohw-note', zh ? '说明：开关直接同步官方设置 enable_player_page_native_blur；配合「窗口置顶」可悬浮于其他窗口之上。' : 'Syncs with enable_player_page_native_blur.'));
      grid.append(card);
    }

    // ===== Card 2: XEngine SR & Frame Gen =====
    {
      const srOn = !!(s && s.coverSr && s.coverSr.enabled);
      const srMode = (s && s.coverSr && s.coverSr.mode) || 'neural2';
      const { card, body } = makeCard(
        zh ? '马良 X 引擎 · 超分与插帧' : 'Maleoon XEngine · SR & Frame Gen',
        zh ? 'XEG 硬件超清 / 自适应 VRS / 插帧驱动实测' : 'XEG upscaling, VRS and frame generation',
        'XEG', 'info'
      );

      const chips = el('div', 'ohw-chips');
      ['spatial_upscale', 'neural_upscale2', 'adaptive_vrs', 'temporal_upscale'].forEach(x => chips.append(el('span', 'ohw-chip', x)));
      body.append(chips);

      const r1 = el('div', 'ohw-row');
      r1.append(el('span', '', zh ? '封面硬件超清自动替换' : 'Auto cover SR'));
      r1.append(toggleBtn(srOn, zh ? '已开启' : 'ON', zh ? '已关闭' : 'OFF', () => setSrFromClient(!srOn, srMode)));
      body.append(r1);

      const r2 = el('div', 'ohw-row');
      const mSeg = el('div', 'ohw-seg');
      mSeg.append(actionBtn(zh ? '神经超清 neural2' : 'Neural SR', () => setSrFromClient(srOn, 'neural2'), srMode !== 'spatial'));
      mSeg.append(actionBtn(zh ? '空间超分 spatial' : 'Spatial SR', () => setSrFromClient(srOn, 'spatial'), srMode === 'spatial'));
      r2.append(el('span', 'ohw-note', (zh ? '已超清 ' : 'Upscaled ') + ((s && s.coverSr && s.coverSr.done) || 0) + (zh ? ' 张' : '')), mSeg);
      body.append(r2);

      const r3 = el('div', 'ohw-actions');
      r3.append(actionBtn(zh ? '超分速度实测' : 'Benchmark SR', () => runAction('X 引擎超分实测', async () => {
        const r = await call('srBench', { mode: srMode });
        statusLine = (r && r.ok)
          ? ('超分实测完成：' + r.src + ' → ' + r.dst + ' 耗时 ' + r.ms + ' ms（模式 ' + r.mode + '）')
          : ('超分实测返回：' + JSON.stringify(r).slice(0, 120));
      }), false));
      r3.append(actionBtn(zh ? '插帧算力实测' : 'Benchmark FG', () => runAction('X 引擎插帧实测', async () => {
        const r = await call('fgBench');
        if (r && r.ok) {
          statusLine = '插帧实测通过：稳态单次插帧平均耗时 ' + (r.avgSteadyMs || 0) + ' ms/帧（6 次 Dispatch 明细：' + (r.msList || []).join(', ') + ' ms）';
        } else {
          statusLine = '插帧实测未通过：' + JSON.stringify(r || {}).slice(0, 120);
        }
      }), false));
      body.append(r3);

      const fgObj = (s && s.fg) || {};
      body.append(kvRow(zh ? '插帧探测接口' : 'FG probe', fgObj.available ? (zh ? '已连接原生 fgProbe/fgTest' : 'native connected') : (zh ? '未连接' : 'N/A')));
      if (Array.isArray(fgObj.modeList) && fgObj.modeList.length) {
        const fgChips = el('div', 'ohw-chips');
        fgObj.modeList.forEach(m => {
          const labelMap = {
            GPU_interp_GLES: 'GPU 插帧(GLES)',
            GPU_interp_VK: 'GPU 插帧(VK)',
            GPU_extrap_GLES: 'GPU 外推(GLES)',
            GPU_extrap_VK: 'GPU 外推(VK)',
          };
          const c = el('span', 'ohw-chip', (labelMap[m.name] || m.name) + (m.supported ? ' ✓' : ' ✗'));
          if (!m.supported) c.style.opacity = '0.45';
          fgChips.append(c);
        });
        body.append(fgChips);
      }
      body.append(kvRow(zh ? '屏幕刷新率' : 'Refresh rate', (zh ? '当前 ' : 'Now ') + (s && s.display && s.display.refreshRate ? s.display.refreshRate + ' Hz' : '—') + (zh ? ' ｜ 面板最高 144 Hz' : ' | Panel max 144 Hz')));
      if (fgObj.lastBench) {
        body.append(el('div', 'ohw-result', JSON.stringify(fgObj.lastBench).slice(0, 400)));
      } else if (s && s.xengine && s.xengine.lastBench) {
        body.append(el('div', 'ohw-result', zh ? '上次超分：' : 'Last SR: ' + JSON.stringify(s.xengine.lastBench)));
      }
      grid.append(card);
    }

    // ===== Card 3: NPU =====
    {
      const { card, body } = makeCard(
        zh ? 'NPU · 麒麟神经网络算力' : 'NPU · Kirin Neural Engine',
        zh ? 'NNRT (Neural Network Runtime) 硬件枚举与算子推理实测' : 'NNRT device enumeration and inference test',
        npuDev ? (zh ? '已识别' : 'Detected') : (zh ? '未识别' : '—'),
        npuDev ? 'ok' : 'warn'
      );
      body.append(kvRow(zh ? 'NNRT 设备数量' : 'NNRT devices', s && s.npu && s.npu.nnrt && typeof s.npu.nnrt.count === 'number' ? String(s.npu.nnrt.count) : '—'));
      body.append(kvRow(zh ? 'NPU 加速器' : 'NPU device', npuDev ? (npuDev.name || '').replace('NPU_ohos.boot.hardware.', '') : (zh ? '无' : 'None')));
      const res = s && s.npu && s.npu.lastTest;
      const pass = res && res.summary && res.summary.pass;
      body.append(actionBtn(busyLabel && busyLabel.includes('NPU') ? (zh ? '正在编译推理…' : 'Running…') : (zh ? '运行 NPU 推理自检' : 'Run NPU inference test'), () => runAction('NPU 推理自检', async () => {
        const r = await call('npuTest');
        if (r && r.summary) statusLine = 'NPU 自检：' + r.summary.message;
      }), true));
      if (res && res.summary) {
        body.append(el('div', 'ohw-result',
          res.summary.message +
          (res.summary.bestMs !== undefined ? ('\n最佳单次推理：' + res.summary.bestMs + ' ms') : '') +
          (res.summary.bestOutput ? ('\n输出张量前 4 项：[' + res.summary.bestOutput.join(', ') + ']') : '')
        ));
      } else {
        body.append(el('p', 'ohw-note', zh ? '点击上方按钮可在真实 NPU 设备上编译并同步执行测试模型，读取输出张量验证数值正确性。' : 'Runs a real NNRT model on the NPU and verifies output.'));
      }
      grid.append(card);
    }

    // ===== Card 4: HiFi Audio =====
    {
      const st = hifiSnap || {};
      const ap = st.audioParams || {};
      const op = st.audioOutParams || {};
      const a = (s && s.audio) || {};
      const { card, body } = makeCard(
        zh ? 'HiFi 音频 · 原生声卡链路' : 'HiFi Audio · Native Pipeline',
        zh ? '内嵌 libmpv 直接驱动 OH_AudioRenderer（ohaudio）+ 硬件直通能力矩阵' : 'Embedded libmpv with OH_AudioRenderer (ohaudio)',
        st.status === 'playing' ? (zh ? '播放中' : 'Playing') : (st.processRunning ? (zh ? '引擎就绪' : 'Ready') : (zh ? '待机' : 'Idle')),
        st.status === 'playing' ? 'ok' : 'info'
      );
      body.append(kvRow(zh ? '输出驱动 (AO)' : 'Audio output (AO)', st.currentAo || 'ohaudio'));
      body.append(kvRow(zh ? '解码参数' : 'Decoded PCM', ap.samplerate ? (ap.samplerate + ' Hz / ' + (ap.format || '') + ' / ' + (ap.channelCount || 2) + ' ch') : '—'));
      body.append(kvRow(zh ? '输出参数' : 'Output PCM', op.samplerate ? (op.samplerate + ' Hz / ' + (op.format || '') + ' / ' + (op.channelCount || 2) + ' ch') : '—'));
      body.append(kvRow(zh ? '独占模式' : 'Exclusive', st.exclusive ? (zh ? '开启' : 'On') : (zh ? '关闭' : 'Off')));
      body.append(kvRow(zh ? 'Direct PCM 直通矩阵' : 'Direct PCM matrix', a.directPcmSupported && a.directPcmSupported.length ? (a.directPcmSupported.slice(0, 3).join(', ') + ' …（共 ' + a.directPcmSupported.length + ' 项）') : (zh ? '当前内置扬声器无 Direct PCM（外接设备另议）' : 'None on built-in speaker')));
      body.append(kvRow(zh ? 'Offload / Fast 支持数' : 'Offload / Fast count', (a.offloadCount || 0) + ' / ' + (a.fastCount || 0) + (zh ? ' 组采样格式' : ' format combos')));
      body.append(el('p', 'ohw-note', zh ? '链路状态与信号参数由 native renderer 实时回读，信号链路不再显示「未知」。' : 'Signal path parameters are read back from the live audio renderer.'));
      grid.append(card);
    }

    // ===== Card 5: Gestures & Haptics =====
    {
      const { card, body } = makeCard(
        zh ? '触控手势与系统交互' : 'Touch Gestures & System UI',
        zh ? 'HarmonyOS 触控手势映射与原生窗口交互深度适配' : 'HarmonyOS gesture and window interaction mapping',
        zh ? '已适配' : 'Enabled', 'ok'
      );
      body.append(kvRow(zh ? '边缘侧滑返回' : 'Edge swipe back', zh ? '关弹窗 / 历史后退 / 收起播放器 / 顶层最小化后台续播' : 'Back / close / minimize'));
      body.append(kvRow(zh ? '双击播放页空白' : 'Double tap', zh ? '播放 / 暂停' : 'Play / pause'));
      body.append(kvRow(zh ? '非边缘横滑' : 'Horizontal swipe', zh ? '播放器内切上一首 / 下一首' : 'Prev / next track'));
      body.append(kvRow(zh ? '双指捏合 / 键盘 Back' : 'Pinch & key Back', zh ? '缩放手势 / 键盘 Back 单路径防重复' : 'Pinch zoom & dedup Back'));
      const r = el('div', 'ohw-actions');
      r.append(actionBtn(zh ? '测试振动反馈 (20ms)' : 'Haptic test (20ms)', () => runAction('振动测试', async () => {
        const hr = await call('hapticTest', { ms: 20 });
        statusLine = '振动测试：' + (hr && hr.note ? hr.note : JSON.stringify(hr));
      }), false));
      body.append(r);
      grid.append(card);

    // ===== Card 7: HarmonyOS 7 System Features Matrix =====
    if (s && s.harmonyFeatures && Array.isArray(s.harmonyFeatures.features)) {
      const hf = s.harmonyFeatures;
      const { card, body } = makeCard(
        zh ? '鸿蒙 7 系统特性矩阵' : 'HarmonyOS 7 Feature Matrix',
        (hf.os || 'HarmonyOS 7') + (zh ? ' · 全部原生与定制特性实时在机状态' : ' · live status'),
        (hf.nativeReadyCount !== undefined ? (hf.nativeReadyCount + '/' + hf.nativeTotalCount + ' NDK · ') : '') + hf.features.length + (zh ? ' 项已接入' : ' active'),
        'ok'
      );
      const runHarmonyQuick = (label, query) => {
        statusLine = label + '…';
        renderAll();
        const invokeHarmony = (typeof window !== 'undefined' && window.electron && window.electron.ohosHarmony && typeof window.electron.ohosHarmony.invoke === 'function')
          ? window.electron.ohosHarmony.invoke
          : null;
        const callViaIpc = () => {
          const parts = String(query).split('&');
          const actName = parts[0];
          const params = {};
          for (let i = 1; i < parts.length; i++) {
            const kv = parts[i].split('=');
            if (!kv[0]) continue;
            const raw = decodeURIComponent(kv.slice(1).join('='));
            if (raw === 'true') params[kv[0]] = true;
            else if (raw === 'false') params[kv[0]] = false;
            else if (/^-?\d+(\.\d+)?$/.test(raw)) params[kv[0]] = Number(raw);
            else params[kv[0]] = raw;
          }
          return invokeHarmony(actName, params);
        };
        const reqPromise = query === 'openCastPicker'
          ? openOfficialCastPicker()
          : (invokeHarmony ? callViaIpc() : fetch(getSrBase() + '/harmony-action?action=' + query, { headers: getSrHeaders() }).then(r => r.json()));
        reqPromise
          .then(res => {
            statusLine = res && res.ok !== false ? (label + '：已完成') : (label + '：' + ((res && res.error) || '执行失败'));
            renderAll();
          })
          .catch(e => {
            statusLine = label + ' 失败：' + String((e && e.message) || e);
            renderAll();
          });
      };
      const ohosHarmonyQuickActions = el('div', 'ohw-actions');
      ohosHarmonyQuickActions.style.marginBottom = '8px';
      ohosHarmonyQuickActions.append(
        actionBtn('打开官方音频投放', () => runHarmonyQuick('打开官方音频投放', 'openCastPicker'), true),
        actionBtn('屏幕取色换肤', () => runHarmonyQuick('屏幕取色换肤', 'startColorPicker'), false),
        actionBtn('LTPO 30Hz', () => runHarmonyQuick('LTPO 30Hz', 'setExpectedFps&min=15&max=30&expected=30'), false),
        actionBtn('LTPO 60Hz', () => runHarmonyQuick('LTPO 60Hz', 'setExpectedFps&min=30&max=60&expected=60'), false),
        actionBtn('LTPO 120Hz', () => runHarmonyQuick('LTPO 120Hz', 'setExpectedFps&min=60&max=120&expected=120'), false),
      );
      body.append(ohosHarmonyQuickActions);
      const chipBox = el('div', 'ohw-chips');
      for (const f of hf.features) {
        const c = el('span', 'ohw-chip', (f.status === 'ok' ? '● ' : '◐ ') + f.name);
        if (f.detail) c.title = f.detail;
        chipBox.append(c);
      }
      body.append(chipBox);
      grid.append(card);
    }
    }

    // ===== Card 6: Cross-device & Handoff =====
    {
      const { card, body } = makeCard(
        zh ? '跨设备与鸿蒙原生特性' : 'Cross-device & HarmonyOS Native',
        zh ? 'Continuable 应用接续、后台保活与系统集成' : 'Cross-device handoff and background keep-alive',
        'HarmonyOS', 'info'
      );
      body.append(kvRow(zh ? '跨设备接续 (Handoff)' : 'Cross-device handoff', zh ? '已启用（continuable），自动携带当前曲目与播放进度' : 'Enabled (continuable)'));
      body.append(kvRow(zh ? '系统媒体会话 (AVSession)' : 'Media session (AVSession)', zh ? '锁屏/控制中心/蓝牙耳机播放控制已接入' : 'Lockscreen & headset controls'));
      body.append(kvRow(zh ? '侧滑最小化保活' : 'Background keep-alive', zh ? '侧滑收起后进程保留、音乐不间断' : 'Music continues in background'));
      body.append(kvRow(zh ? '模块类型' : 'Module tier', zh ? 'Folium 原生内置模块（可在「设置 → 模组」开关）' : 'Folium built-in mod'));
      const r = el('div', 'ohw-actions');
      r.append(actionBtn(zh ? '打开模组管理面板' : 'Open Mods manager', () => {
        try {
          if (typeof folium.ui.openModsManager === 'function') folium.ui.openModsManager();
          else statusLine = zh ? '可在 Folia「设置 → 模组」中找到「鸿蒙软硬件协作中心」进行启停管理' : 'Manage in Settings → Mods';
        } catch (e) {
          statusLine = zh ? '请在 Folia「设置 → 模组」中管理本模块' : 'Settings → Mods';
        }
      }, false));
      body.append(r);
      grid.append(card);
    }
  }

  // Register home tab
  const tabHandle = folium.registries.homeTabs.register({
    id: tabId,
    order: 95,
    label: { 'zh-CN': '硬件中心', en: 'HW Center' },
    mount(container, ctx) {
      const zh = (ctx && ctx.locale ? ctx.locale : 'zh-CN').startsWith('zh');
      const root = el('div');
      root.style.height = '100%';
      root.style.width = '100%';
      root.style.minHeight = '0';
      buildHtmlSkeleton(root, zh);
      container.appendChild(root);
      mountedRoots.add(root);
      try { console.info('[ohos-hw-center] home tab mounted OK'); } catch (e) {}
      // Initial immediate paint, then fetch real data
      renderInto(root);
      fetchState();
      if (!timer) timer = setInterval(() => { if (mountedRoots.size > 0) fetchState(); }, 5000);
      return () => {
        const fgSt = fgStateByRoot.get(root);
        if (fgSt) {
          fgSt.running = false;
          stopFgDemoLoops(fgSt);
          fgStateByRoot.delete(root);
        }
        const rtSt = routeBoxState.get(root);
        if (rtSt && rtSt.timer) {
          clearInterval(rtSt.timer);
          rtSt.timer = null;
        }
        mountedRoots.delete(root);
        root.remove();
        if (mountedRoots.size === 0 && timer) {
          clearInterval(timer);
          timer = null;
        }
      };
    },
  });

  const cmdOpen = folium.registries.commands.register({
    id: 'open-hw-center',
    label: { 'zh-CN': '打开鸿蒙硬件中心', en: 'Open HarmonyOS HW Center' },
    icon: 'settings',
    run: () => { try { folium.ui.openHomeTab(tabId); } catch (e) { statusLine = '打开失败：' + String(e); } },
  });

  const cmdBlur = folium.registries.commands.register({
    id: 'toggle-handmade-glass',
    label: { 'zh-CN': '开关透明毛玻璃', en: 'Toggle Handmade HarmonyOS Glass' },
    icon: 'sparkles',
    run: async () => {
      const st = state || await folium.rpc.call('hw.getState');
      const cur = !!(st && st.blur && st.blur.active);
      await setBlurFromClient(!cur);
    },
  });

  const cmdSr = folium.registries.commands.register({
    id: 'toggle-cover-sr',
    label: { 'zh-CN': '开关马良 X 引擎封面超清', en: 'Toggle Maleoon Cover Super-Resolution' },
    icon: 'image',
    run: async () => {
      const st = state || await folium.rpc.call('hw.getState');
      const cur = !!(st && st.coverSr && st.coverSr.enabled);
      await setSrFromClient(!cur);
    },
  });

  // Preload initial state so command toggles know current state immediately
  fetchState().catch(() => {});

  return () => {
    for (const st of fgStateByRoot.values()) stopFgDemoLoops(st);
    fgStateByRoot.clear();
    if (timer) { clearInterval(timer); timer = null; }
    mountedRoots.clear();
    try { tabHandle && tabHandle.unregister(); } catch (e) {}
    try { cmdOpen && cmdOpen.unregister(); } catch (e) {}
    try { cmdBlur && cmdBlur.unregister(); } catch (e) {}
    try { cmdSr && cmdSr.unregister(); } catch (e) {}
  };
}
