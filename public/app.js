// app.js — 画布台前端（原生 JS，无依赖）
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const COLORS = ['#e5484d', '#f0b429', '#3fa86b', '#e2643c', '#8b6bd6'];
const COLOR_NAMES = { '#e5484d': '红', '#f0b429': '黄', '#3fa86b': '绿', '#e2643c': '橙', '#8b6bd6': '紫' };
const COLOR_SEMANTICS = {
  '#e5484d': '要改', '#f0b429': '待定', '#3fa86b': '通过', '#e2643c': '小问题', '#8b6bd6': '参考',
};

const S = {
  assets: [], fbs: [], cur: null, folders: [], folderPaths: [],
  parent: null, children: [],
  related: { count: 0, ids: [] },
  linksIn: [], linksOut: [],
  graphFocus: null, graphFocusIds: null,
  view: 'single', graphZoom: 1,
  filter: 'all', q: '', folder: null, booted: false,
  tool: 'pen', color: COLORS[0], width: 3,
  shapes: [], drawing: null,
  zoom: 1, fitScale: 1, space: false,
  renderLimit: 60,
  fitMode: localStorage.getItem('canvas.fit') || 'contain',
  collapsed: new Set(JSON.parse(localStorage.getItem('canvas.collapsed') || '[]')),
};

const overlay = $('#overlay');
const baseImg = $('#baseImg');
const baseVideo = $('#baseVideo');
const frame = $('#frame');
const stage = $('#stage');

// 实时连接状态（必须在 init() 之前声明，否则会撞上 TDZ）
let ws = null, wsTimer = null, wsTries = 0, syncTimer = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (iso) => { try { return new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch { return iso; } };

/* ---------------- 启动 ---------------- */
init();

function init() {
  const saved = localStorage.getItem('canvas.theme');
  if (saved) document.body.dataset.theme = saved;
  syncThemeBtn();
  buildSwatches();
  bindToolbar();
  bindCanvas();
  bindGlobal();
  load();
  connectWS();
}

async function load(opts = {}) {
  const qs = new URLSearchParams({ q: S.q, filter: S.filter, folder: S.folder || '' });
  const r = await fetch('/api/bootstrap?' + qs);
  const d = await r.json();
  S.assets = d.assets || [];
  S.folders = d.folders || [];
  S.folderPaths = d.folderPaths || [];
  if (d.project && d.project.name) {
    document.title = `画布台 · ${d.project.name}`;
    const pn = $('#projName');
    if (pn) pn.textContent = `· ${d.project.name}`;
  }
  if (!opts.keepView) S.renderLimit = 60;
  renderStats(d.stats, d.server);
  renderTree();
  renderPathBar();
  renderGrid();
  renderFolderOptions();
  const g = $('#assetGrid');
  if (g && opts.scrollTop != null) g.scrollTop = opts.scrollTop;
  if (!S.booted) {
    S.booted = true;
    const id = decodeURIComponent(location.hash.slice(1));
    if (id && S.assets.some((a) => a.id === id)) openAsset(id);
  }
}

/* ---------------- 实时推送（服务端 WebSocket） ---------------- */
function setLink(ok) {
  const dot = $('#linkDot');
  if (!dot) return;
  dot.classList.toggle('on', !!ok);
  dot.title = ok ? '实时连接正常，AI 更新会自动刷新' : '实时连接断开，正在重连…';
}

function connectWS() {
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  try { ws = new WebSocket(`${proto}//${location.host}/ws`); } catch { reconnectWS(); return; }
  ws.onopen = () => { wsTries = 0; setLink(true); scheduleSync(); };
  ws.onmessage = (ev) => {
    let m = null;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (!m) return;
    if (m.type === 'changed') scheduleSync();
    else if (m.type === 'focus' && m.assetId) handleFocus(m.assetId);
    else if (m.type === 'hello' && m.focus && !S.cur && !location.hash) {
      if (S.assets.some((a) => a.id === m.focus)) openAsset(m.focus);
    }
  };
  ws.onclose = () => { setLink(false); reconnectWS(); };
  ws.onerror = () => { try { ws.close(); } catch {} };
}

function reconnectWS() {
  clearTimeout(wsTimer);
  const delay = Math.min(10000, 700 * Math.pow(1.7, wsTries++));
  wsTimer = setTimeout(connectWS, delay);
}

function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    if (document.hidden) { syncPending = true; return; } // 后台标签页先记账，切回来再刷
    syncAll();
  }, 260);
}

let syncing = false, syncPending = false;

async function syncAll() {
  if (syncing) { syncPending = true; return; }
  syncing = true;
  syncPending = false;
  const g = $('#assetGrid');
  const st = g ? g.scrollTop : 0;
  const lim = S.renderLimit;
  const before = S.assets.length;
  const curId = S.cur && S.cur.id;
  try {
    await load({ keepView: true, scrollTop: st });
    S.renderLimit = Math.max(lim, 60);
    renderGrid();
    if (g) g.scrollTop = st;
    if (curId) {
      const r = await fetch('/api/assets/' + encodeURIComponent(curId));
      if (r.ok) {
        const d = await r.json();
        S.cur = d.asset;
        S.fbs = d.feedbacks || [];
        S.parent = d.parent || null;
        S.children = d.children || [];
        S.related = d.related || { count: 0, ids: [] };
        S.linksIn = d.linksIn || [];
        S.linksOut = d.linksOut || [];
        renderMeta();
        renderInspector();
      } else {
        clearViewer();
      }
    }
    if (S.assets.length > before) toast(`画布已更新（+${S.assets.length - before}）`);
  } catch { /* 服务可能在重启，等重连 */ } finally {
    syncing = false;
    if (syncPending) { syncPending = false; syncAll(); }
  }
}

function renderStats(st, server) {
  $('#statLine').textContent = `${st.assets} 项 · ${st.pending} 条待处理`;
  $('#pendingBadge').textContent = st.pending;
  if (server) {
    const box = $('#sideFoot');
    if (box) {
      const info = box.querySelector('.footinfo');
      if (info) info.innerHTML = `<span>端口 ${server.port}</span>`;
    }
  }
}

/* ---------------- 资产列表 ---------------- */
function shortId(id) {
  // A-20261208-105 → 1208-105（月份+日期+序号，和完整编号一一对应，跨天不撞）
  const m = /^[A-Z]-(\d{4})(\d{2})(\d{2})-(\d+)$/.exec(id || '');
  return m ? `${m[2]}${m[3]}-${m[4]}` : id;
}

function cardHtml(a) {
  const badge = a.pending_count > 0 ? `<span class="badge">${a.pending_count}</span>` : '';
  const vtag = a.kind === 'video' ? `<span class="vtag">VIDEO</span>` : (a.kind === 'gif' ? `<span class="vtag">GIF</span>` : '');
  return `<div class="card ${S.cur && S.cur.id === a.id ? 'sel' : ''}" data-id="${esc(a.id)}">
    ${badge}
    <div class="thumbwrap">
      <img class="thumb" src="/thumb/${esc(a.id)}?v=2" loading="lazy" decoding="async" alt=""
           onerror="this.classList.add('thumbfail')">
      <span class="idtag" title="${esc(a.id)}">#${esc(shortId(a.id))}</span>
      ${vtag}
    </div>
    <button class="del" title="删除这张（不可恢复）">✕</button>
    <div class="cap">
      <span class="t">${esc(a.title || a.id)}</span>
      <span class="m"><span>${esc(a.id)}</span><span>${a.fb_count || 0} 评</span></span>
    </div>
  </div>`;
}

function renderGrid() {
  const g = $('#assetGrid');
  g.classList.toggle('fit', S.fitMode === 'cover');
  if (!S.assets.length) {
    g.innerHTML = `<div style="color:var(--muted);font-size:12.5px;padding:14px 4px;line-height:1.8">
      还没有资产。<br>把图片拖进来，或让我出图时登记。</div>`;
    return;
  }
  const list = S.assets.slice(0, S.renderLimit);
  const more = S.assets.length - list.length;
  g.innerHTML = list.map(cardHtml).join('') + (more > 0
    ? `<div class="grid-more" id="gridMore">还有 ${more} 项 · 滚动加载</div>` : '');
  $$('.card', g).forEach((el) => el.addEventListener('click', () => openAsset(el.dataset.id)));
  $$('.card .del', g).forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    const id = b.closest('.card').dataset.id;
    const a = S.assets.find((x) => x.id === id);
    deleteAssetById(id, a ? a.title : '', a ? a.fb_count : 0);
  }));
}

/** 滚动到底自动追加（避免一次渲染上千个节点） */
function maybeLoadMore() {
  const g = $('#assetGrid');
  if (!g || g.scrollTop + g.clientHeight < g.scrollHeight - 400) return;
  if (S.renderLimit >= S.assets.length) return;
  S.renderLimit += 60;
  renderGrid();
}

function markSelected() {
  $$('.card').forEach((el) => el.classList.toggle('sel', S.cur && el.dataset.id === S.cur.id));
}

/* ---------------- 视图切换：单图 / 矩阵 / 关系 ---------------- */
function setView(v) {
  S.view = (v === 'matrix' || v === 'graph') ? v : 'single';
  const viewer = $('#viewer');
  viewer.classList.toggle('view-matrix', S.view === 'matrix');
  viewer.classList.toggle('view-graph', S.view === 'graph');
  $('#matrixView').classList.toggle('hidden', S.view !== 'matrix');
  $('#graphView').classList.toggle('hidden', S.view !== 'graph');
  $$('#viewTabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === S.view));
  if (S.view === 'matrix') renderMatrix();
  else if (S.view === 'graph') renderGraph();
}

function mxCard(a) {
  const badge = a.pending_count > 0 ? `<span class="badge">${a.pending_count}</span>` : '';
  const vtag = a.kind === 'video' ? '<span class="vtag">VIDEO</span>' : (a.kind === 'gif' ? '<span class="vtag">GIF</span>' : '');
  return `<div class="mx-card" data-id="${esc(a.id)}">
    ${badge}
    <div class="mx-thumb">
      <img src="/thumb/${esc(a.id)}?v=2" loading="lazy" decoding="async" alt=""
           onerror="this.classList.add('thumbfail')">
      <span class="idtag" title="${esc(a.id)}">#${esc(shortId(a.id))}</span>${vtag}
    </div>
    <div class="mx-cap"><span class="t">${esc(a.title || a.id)}</span></div>
  </div>`;
}

function renderMatrix() {
  const box = $('#matrixView');
  if (!S.assets.length) {
    box.innerHTML = `<div class="empty-hint" style="margin:60px auto">当前筛选下没有资产</div>`;
    return;
  }
  const list = S.assets.slice(0, S.renderLimit);
  const more = S.assets.length - list.length;
  box.innerHTML = `<div class="mx-grid">${list.map(mxCard).join('')}</div>`
    + (more > 0 ? `<div class="grid-more" id="matrixMore">还有 ${more} 项 · 滚动加载</div>` : '');
  $$('.mx-card', box).forEach((el) => el.addEventListener('click', () => {
    setView('single');
    openAsset(el.dataset.id);
  }));
}

function maybeLoadMoreMatrix() {
  const box = $('#matrixView');
  if (!box || box.scrollTop + box.clientHeight < box.scrollHeight - 400) return;
  if (S.renderLimit >= S.assets.length) return;
  S.renderLimit += 60;
  renderMatrix();
}

/* ---------------- 关系图 ---------------- */
const GNODE_W = 150, GNODE_H = 138, GAP_X = 76, GAP_Y = 22, COMP_GAP = 46;
let graphToken = 0;

async function renderGraph() {
  const nodesBox = $('#graphNodes');
  const svg = $('#graphSvg');
  const world = $('#graphWorld');
  const empty = $('#graphEmpty');
  const token = ++graphToken;
  $('#graphHint').textContent = '加载中…';
  let d;
  try { d = await (await fetch('/api/graph')).json(); } catch { $('#graphHint').textContent = '加载失败'; return; }
  if (token !== graphToken) return;

  const nodes = new Map((d.nodes || []).map((n) => [n.id, n]));
  const seenEdge = new Set();
  let elist = [];
  for (const e of (d.edges || [])) {
    if (!nodes.has(e.src) || !nodes.has(e.dst) || e.src === e.dst) continue;
    const k = `${e.src}>${e.dst}`;
    if (seenEdge.has(k)) continue;
    seenEdge.add(k);
    elist.push(e);
  }
  let connected = new Set(elist.flatMap((e) => [e.src, e.dst]));
  let isolated = nodes.size - connected.size;
  const focusId = S.graphFocus && nodes.has(S.graphFocus) ? S.graphFocus : null;

  // 从单图进入：只看这张所在的连通分量
  let focusKeep = null;
  if (focusId) {
    let keep = S.graphFocusIds ? new Set(S.graphFocusIds) : null;
    if (!keep || !keep.has(focusId)) {
      keep = new Set([focusId]);
      const adj = new Map();
      for (const e of elist) {
        if (!adj.has(e.src)) adj.set(e.src, []);
        if (!adj.has(e.dst)) adj.set(e.dst, []);
        adj.get(e.src).push(e.dst);
        adj.get(e.dst).push(e.src);
      }
      const q = [focusId];
      while (q.length) {
        const u = q.pop();
        for (const v of adj.get(u) || []) if (!keep.has(v)) { keep.add(v); q.push(v); }
      }
    }
    keep.add(focusId);
    focusKeep = keep;
    elist = elist.filter((e) => keep.has(e.src) && keep.has(e.dst));
    connected = new Set([...connected].filter((id) => keep.has(id)));
  }

  // 关系图工具栏上的「当前焦点」提示
  const gFocus = $('#gFocus'), gAll = $('#gAll');
  if (focusId) {
    gFocus.textContent = `仅看 ${shortLabel(focusId)} 的关系 · ${connected.size} 张`;
    gFocus.classList.remove('hidden');
    gAll.classList.remove('hidden');
  } else {
    gFocus.classList.add('hidden');
    gAll.classList.add('hidden');
  }

  if (!elist.length) {
    world.style.width = '0px'; world.style.height = '0px';
    svg.setAttribute('width', 0); svg.setAttribute('height', 0);
    nodesBox.innerHTML = '';
    svg.innerHTML = '';
    empty.classList.remove('hidden');
    if (focusId) {
      const ft = nodes.get(focusId);
      empty.innerHTML = `这张（<b>${esc(shortLabel(focusId))}</b> ${esc(ft.title || '')}）还没有上下文关系。<br>改版用 <code>--parent</code> 登记，或用 <code>link</code> 连线后就会出现在这里。`;
      $('#graphHint').textContent = '0 张关联';
    } else {
      empty.innerHTML = '还没有上下文关系。<br>改版时带 <code>--parent</code> 登记，或用 <code>canvas.mjs link A B</code> 手动连线，这里就会出现连线图。';
      $('#graphHint').textContent = '';
    }
    return;
  }
  empty.classList.add('hidden');

  // 邻接表
  const out = new Map(), und = new Map();
  for (const id of connected) { out.set(id, []); und.set(id, []); }
  for (const e of elist) { out.get(e.src).push(e.dst); und.get(e.src).push(e.dst); und.get(e.dst).push(e.src); }

  // 连通分量
  const comps = [];
  const seen = new Set();
  for (const start of connected) {
    if (seen.has(start)) continue;
    const stack = [start], comp = [];
    seen.add(start);
    while (stack.length) {
      const u = stack.pop();
      comp.push(u);
      for (const v of und.get(u)) if (!seen.has(v)) { seen.add(v); stack.push(v); }
    }
    comps.push(comp);
  }

  // 分层布局（无入边的当根；环则用迭代上限兜住）
  const pos = new Map();
  let worldW = 0, worldH = 24;
  for (const comp of comps) {
    const level = new Map();
    for (const id of comp) level.set(id, 0);
    for (let it = 0; it < comp.length; it++) {
      let changed = false;
      for (const u of comp) {
        for (const v of out.get(u)) {
          if (level.get(v) < level.get(u) + 1) { level.set(v, level.get(u) + 1); changed = true; }
        }
      }
      if (!changed) break;
    }
    const rows = new Map();
    for (const id of comp) {
      const l = level.get(id);
      if (!rows.has(l)) rows.set(l, []);
      rows.get(l).push(id);
    }
    let compH = 0;
    for (const [l, ids] of rows) {
      ids.sort((a, b) => String(nodes.get(a).created_at).localeCompare(String(nodes.get(b).created_at)));
      ids.forEach((id, idx) => {
        pos.set(id, { x: 24 + l * (GNODE_W + GAP_X), y: worldH + idx * (GNODE_H + GAP_Y) });
      });
      compH = Math.max(compH, ids.length * (GNODE_H + GAP_Y));
      worldW = Math.max(worldW, 24 + l * (GNODE_W + GAP_X) + GNODE_W);
    }
    worldH += compH + COMP_GAP;
  }

  world.style.width = (worldW + 40) + 'px';
  world.style.height = worldH + 'px';
  world.style.zoom = String(S.graphZoom || 1);
  svg.setAttribute('width', worldW + 40);
  svg.setAttribute('height', worldH);
  const colorOf = (kind) => kind === 'version' ? 'var(--accent)' : (kind === 'feedback' ? 'var(--ok)' : 'var(--muted)');
  svg.innerHTML = elist.map((e) => {
    const a = pos.get(e.src), b = pos.get(e.dst);
    const x1 = a.x + GNODE_W, y1 = a.y + GNODE_H / 2;
    const x2 = b.x, y2 = b.y + GNODE_H / 2;
    const dx = Math.max(34, Math.abs(x2 - x1) * 0.45);
    const dPath = x2 >= x1
      ? `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${x1 + dx} ${y1 + 60}, ${x2 - dx} ${y2 + 60}, ${x2} ${y2}`;
    return `<path d="${dPath}" fill="none" stroke="${colorOf(e.kind)}" stroke-width="2" opacity="0.7"/>`;
  }).join('');

  nodesBox.innerHTML = [...connected].map((id) => {
    const n = nodes.get(id);
    const p = pos.get(id);
    const cls = (S.cur && S.cur.id === id ? ' sel' : '') + (focusId === id ? ' focus' : '');
    return `<div class="gnode${cls}" data-id="${esc(id)}" style="left:${p.x}px;top:${p.y}px;width:${GNODE_W}px;height:${GNODE_H}px" title="${esc(n.title || id)}">
      <div class="gthumb">
        <img src="/thumb/${esc(id)}?v=2" loading="lazy" decoding="async" alt=""
             onerror="this.classList.add('thumbfail')">
        <span class="idtag">#${esc(shortId(id))}</span>
      </div>
      <div class="gcap">
        <span class="gt">${esc(n.title || id)}</span>
        <span class="gi">${esc(n.folder || '未分类')}</span>
      </div>
    </div>`;
  }).join('');

  if (focusId) {
    $('#graphHint').textContent = `焦点 ${shortLabel(focusId)} · 关联 ${connected.size - 1} 张`;
    const wrap = $('#graphWrap');
    const p = pos.get(focusId);
    const z = S.graphZoom || 1;
    if (wrap && p) {
      requestAnimationFrame(() => {
        wrap.scrollLeft = Math.max(0, (p.x + GNODE_W / 2) * z - wrap.clientWidth / 2);
        wrap.scrollTop = Math.max(0, (p.y + GNODE_H / 2) * z - wrap.clientHeight / 2);
      });
    }
  } else {
    $('#graphHint').textContent = `${connected.size} 张有关联 · 另有 ${isolated} 张无关联（用矩阵或列表看）`;
  }
  $$('.gnode', nodesBox).forEach((el) => el.addEventListener('click', () => {
    S.graphFocus = null;
    S.graphFocusIds = null;
    setView('single');
    openAsset(el.dataset.id);
  }));
}

function setGraphZoom(z) {
  S.graphZoom = Math.min(1.6, Math.max(0.4, z));
  const w = $('#graphWorld');
  if (w) w.style.zoom = String(S.graphZoom);
  const lab = $('#gZoomLabel');
  if (lab) lab.textContent = Math.round(S.graphZoom * 100) + '%';
}

/* ---------------- AI 指向 ---------------- */
function handleFocus(assetId) {
  if (!assetId) return;
  if (S.cur && S.cur.id === assetId) { toast(`AI 指向了 ${shortLabel(assetId)}`); return; }
  if (S.shapes.length) {
    toast(`AI 指向了 ${shortLabel(assetId)}（你有未提交的标注，先不切）`);
    return;
  }
  if (S.view !== 'single') setView('single');
  openAsset(assetId);
  toast(`AI 指向了 ${shortLabel(assetId)}`);
}

/* ---------------- 目录树 ---------------- */
function renderTree() {
  const box = $('#folderTree');
  const root = new Map();
  let none = null;
  for (const r of S.folders) {
    if (!r.folder) { none = { n: r.n, p: r.p || 0 }; continue; }
    let map = root;
    let path = '';
    for (const part of r.folder.split('/')) {
      path = path ? path + '/' + part : part;
      if (!map.has(part)) map.set(part, { path, n: 0, p: 0, children: new Map() });
      const node = map.get(part);
      node.n += r.n;
      node.p += r.p || 0;
      map = node.children;
    }
  }

  const walk = (map) => {
    let html = '';
    for (const [name, v] of [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))) {
      const open = !S.collapsed.has(v.path);
      const sel = S.folder === v.path ? ' sel' : '';
      const twist = v.children.size
        ? `<button class="twist${open ? ' open' : ''}" data-twist="${esc(v.path)}" title="展开/收起">▸</button>`
        : '<span class="twist-sp"></span>';
      html += `<div class="tnode${sel}" data-path="${esc(v.path)}">
        <div class="trow">${twist}<span class="tname" data-sel="${esc(v.path)}">${esc(name)}</span>
          <span class="cnt">${v.n}${v.p ? ` · <b class="pend">${v.p}待</b>` : ''}</span></div>
        ${open && v.children.size ? `<div class="tchildren">${walk(v.children)}</div>` : ''}
      </div>`;
    }
    return html;
  };

  const total = S.folders.reduce((s, r) => s + r.n, 0);
  const anyPending = S.folders.reduce((s, r) => s + (r.p || 0), 0);
  let html = `<div class="tleaf tall${S.folder ? '' : ' sel'}" data-all="1">
    <span class="tname">全部资产</span><span class="cnt">${total}${anyPending ? ` · <b class="pend">${anyPending}待</b>` : ''}</span></div>`;
  html += walk(root);
  if (none) {
    const sel = S.folder === '__none__' ? ' sel' : '';
    html += `<div class="tleaf${sel}" data-path="__none__"><span class="tname">未分类</span>
      <span class="cnt">${none.n}${none.p ? ` · <b class="pend">${none.p}待</b>` : ''}</span></div>`;
  }
  box.innerHTML = html;

  $$('.twist', box).forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    const p = b.dataset.twist;
    if (S.collapsed.has(p)) S.collapsed.delete(p); else S.collapsed.add(p);
    localStorage.setItem('canvas.collapsed', JSON.stringify([...S.collapsed]));
    renderTree();
  }));
  // 整行都可点，不只是文字
  $$('.trow', box).forEach((row) => row.addEventListener('click', (e) => {
    if (e.target.closest('.twist')) return;
    const holder = row.closest('.tnode');
    if (holder && holder.dataset.path) selectFolder(holder.dataset.path);
  }));
  $$('.tleaf[data-all]', box).forEach((el) => el.addEventListener('click', () => selectFolder(null)));
  $$('.tleaf[data-path]', box).forEach((el) => el.addEventListener('click', () => selectFolder('__none__')));
}

function selectFolder(path) {
  S.folder = path === '__none__' ? '__none__' : (path || null);
  const g = $('#assetGrid');
  if (g) g.scrollTop = 0;
  load();
}

function renderPathBar() {
  const bar = $('#pathBar');
  if (!S.folder) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  $('#pathText').textContent = S.folder === '__none__' ? '未分类' : S.folder;
}

function renderFolderOptions() {
  const dl = $('#folderList');
  if (dl) dl.innerHTML = S.folderPaths.map((p) => `<option value="${esc(p)}"></option>`).join('');
}

/* ---------------- 删除 ---------------- */
function clearViewer() {
  S.cur = null; S.fbs = []; S.shapes = []; S.drawing = null; S.zoom = 1;
  S.parent = null; S.children = [];
  S.related = { count: 0, ids: [] }; S.linksIn = []; S.linksOut = [];
  baseImg.removeAttribute('src');
  baseImg.classList.add('hidden');
  baseVideo.pause();
  baseVideo.removeAttribute('src');
  baseVideo.classList.add('hidden');
  frame.classList.add('hidden');
  $('#zoombar').classList.add('hidden');
  $('#emptyHint').classList.remove('hidden');
  $('#fbList').innerHTML = '';
  $('#inspFoot').hidden = true;
  $('#inspNote').textContent = '';
  $('#assetMeta').textContent = '未选中资产';
  $('#btnSubmit').disabled = true;
  history.replaceState(null, '', location.pathname);
}

async function deleteAssetById(id, title, fbCount) {
  const msg = `永久删除 ${id}「${title || '未命名'}」？\n\n`
    + `媒体文件、缩略图${fbCount ? `、${fbCount} 条批注及其批注图` : ''}会一起删掉，**不可恢复**。\n`
    + '只想从常用视图里收起来的话，用「归档」。';
  if (!confirm(msg)) return;
  try {
    const r = await fetch('/api/assets/' + encodeURIComponent(id), { method: 'DELETE' });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '删除失败');
    if (S.cur && S.cur.id === id) clearViewer();
    toast(`已删除 ${id}`);
    await load();
  } catch (err) {
    toast('删除失败：' + err.message);
  }
}

/* ---------------- 打开资产 ---------------- */
async function openAsset(id) {
  if (S.shapes.length && S.cur && S.cur.id !== id) {
    if (!confirm('当前还有没提交的标注，切换会丢弃，继续？')) return;
  }
  const r = await fetch('/api/assets/' + encodeURIComponent(id));
  if (!r.ok) { toast('打不开这个资产'); return; }
  const d = await r.json();
  S.cur = d.asset;
  S.fbs = d.feedbacks || [];
  S.parent = d.parent || null;
  S.children = d.children || [];
  S.related = d.related || { count: 0, ids: [] };
  S.linksIn = d.linksIn || [];
  S.linksOut = d.linksOut || [];
  S.shapes = [];
  S.drawing = null;
  history.replaceState(null, '', '#' + S.cur.id);
  $('#emptyHint').classList.add('hidden');
  frame.classList.remove('hidden');
  $('#zoombar').classList.remove('hidden');
  S.zoom = 1;
  showBase(S.cur);
  renderMeta();
  renderInspector();
  updateSubmit();
  markSelected();
}

function showBase(asset) {
  if (asset.kind === 'video') {
    baseImg.classList.add('hidden');
    baseImg.removeAttribute('src');
    baseVideo.classList.remove('hidden');
    $('#vbar').classList.remove('hidden');
    baseVideo.preload = 'auto';
    baseVideo.poster = asset.thumb ? '/data/' + asset.thumb : '';
    baseVideo.src = '/media/' + asset.id;
    baseVideo.onloadedmetadata = () => {
      // 有的浏览器不播就不解码首帧，轻推一下拿到画面
      if (!baseVideo.currentTime) { try { baseVideo.currentTime = 0.01; } catch {} }
      applySize();
      syncSeek();
    };
  } else {
    baseVideo.pause();
    baseVideo.classList.add('hidden');
    baseVideo.removeAttribute('src');
    baseVideo.removeAttribute('poster');
    $('#vbar').classList.add('hidden');
    baseImg.classList.remove('hidden');
    baseImg.onload = () => applySize();
    baseImg.src = '/media/' + asset.id;
  }
}

function baseEl() { return S.cur && S.cur.kind === 'video' ? baseVideo : baseImg; }

/** 按容器计算基准缩放，再乘用户缩放；小图基准最多放大 3 倍 */
function applySize() {
  if (!S.cur) return;
  const el = baseEl();
  const w = S.cur.kind === 'video' ? el.videoWidth : el.naturalWidth;
  const h = S.cur.kind === 'video' ? el.videoHeight : el.naturalHeight;
  if (!w || !h) return;
  const availW = Math.max(120, stage.clientWidth - 30);
  const availH = Math.max(120, stage.clientHeight - 30);
  S.fitScale = Math.min(availW / w, availH / h, 3);
  const k = S.fitScale * S.zoom;
  el.style.width = Math.round(w * k) + 'px';
  el.style.height = Math.round(h * k) + 'px';
  el.style.imageRendering = (k >= 1.8 && (S.cur.kind !== 'image' || w < 700)) ? 'pixelated' : 'auto';
  overlay.width = w;
  overlay.height = h;
  redraw();
  updateZoomLabel();
}

function updateZoomLabel() {
  const lab = $('#zoomLabel');
  if (lab) lab.textContent = Math.round(S.fitScale * S.zoom * 100) + '%';
}

function resetZoom() {
  S.zoom = 1;
  applySize();
  stage.scrollLeft = 0;
  stage.scrollTop = 0;
}

/** 以鼠标位置为锚点缩放 */
function zoomAt(z, cx, cy) {
  if (!S.cur) return;
  const f = frame.getBoundingClientRect();
  const rx = f.width ? (cx - f.left) / f.width : 0.5;
  const ry = f.height ? (cy - f.top) / f.height : 0.5;
  S.zoom = Math.min(16, Math.max(0.1, z));
  applySize();
  const f2 = frame.getBoundingClientRect();
  stage.scrollLeft += (f2.left + rx * f2.width) - cx;
  stage.scrollTop += (f2.top + ry * f2.height) - cy;
}

function zoomBy(factor) {
  const r = stage.getBoundingClientRect();
  zoomAt(S.zoom * factor, r.left + r.width / 2, r.top + r.height / 2);
}

/* ---------------- 绘制 ---------------- */
const scale = () => {
  const r = overlay.getBoundingClientRect();
  return r.width > 0 ? overlay.width / r.width : 1;
};

function drawShape(ctx, sh, sc) {
  const lw = Math.max(1, sh.width * sc);
  ctx.strokeStyle = sh.color;
  ctx.fillStyle = sh.color;
  ctx.lineWidth = lw;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (sh.t === 'pen') {
    const pts = sh.points;
    if (!pts || pts.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
    return;
  }
  if (sh.t === 'rect') {
    ctx.strokeRect(sh.x, sh.y, sh.w, sh.h);
    return;
  }
  if (sh.t === 'ellipse') {
    ctx.beginPath();
    ctx.ellipse(sh.x + sh.w / 2, sh.y + sh.h / 2, Math.abs(sh.w / 2), Math.abs(sh.h / 2), 0, 0, Math.PI * 2);
    ctx.stroke();
    return;
  }
  if (sh.t === 'arrow') {
    const { x1, y1, x2, y2 } = sh;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const head = Math.max(10 * sc, lw * 4);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(ang - 0.42), y2 - head * Math.sin(ang - 0.42));
    ctx.lineTo(x2 - head * Math.cos(ang + 0.42), y2 - head * Math.sin(ang + 0.42));
    ctx.closePath();
    ctx.fill();
    return;
  }
  if (sh.t === 'text') {
    const pad = sh.size * 0.3;
    const lh = sh.size * 1.3;
    const lines = String(sh.text).split('\n');
    ctx.font = `600 ${sh.size}px "Microsoft YaHei UI","Microsoft YaHei",sans-serif`;
    let w = 0;
    for (const l of lines) w = Math.max(w, ctx.measureText(l).width);
    const boxW = w + pad * 2;
    const boxH = lh * lines.length + pad * 2;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(sh.x, sh.y, boxW, boxH, Math.max(3, sh.size * 0.22));
    else ctx.rect(sh.x, sh.y, boxW, boxH);
    ctx.fillStyle = 'rgba(24,18,12,.78)';
    ctx.fill();
    ctx.fillStyle = '#fff5e6';
    lines.forEach((l, i) => ctx.fillText(l, sh.x + pad, sh.y + pad + lh * (i + 0.8)));
    return;
  }
}

function redraw() {
  if (!overlay.width || !overlay.height) return;
  const ctx = overlay.getContext('2d');
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  const sc = scale();
  const list = S.drawing ? [...S.shapes, S.drawing] : S.shapes;
  for (const sh of list) drawShape(ctx, sh, sc);
}

function bakeBase() {
  const c = document.createElement('canvas');
  c.width = overlay.width;
  c.height = overlay.height;
  c.getContext('2d').drawImage(baseEl(), 0, 0, c.width, c.height);
  return c;
}

/* ---------------- 指针交互 ---------------- */
function toNatural(e) {
  const r = overlay.getBoundingClientRect();
  return {
    x: (e.clientX - r.left) * (overlay.width / r.width),
    y: (e.clientY - r.top) * (overlay.height / r.height),
  };
}

function bindCanvas() {
  overlay.addEventListener('pointerdown', (e) => {
    if (!S.cur) return;
    const p = toNatural(e);
    if (S.tool === 'text') {
      e.preventDefault();          // 防止默认的焦点行为把刚创建的输入框 blur 掉
      openTextEditor(p);
      return;
    }
    overlay.setPointerCapture(e.pointerId);
    const base = { color: S.color, width: S.width };
    if (S.tool === 'pen') S.drawing = { t: 'pen', points: [[p.x, p.y]], ...base };
    else if (S.tool === 'rect' || S.tool === 'ellipse') S.drawing = { t: S.tool, x: p.x, y: p.y, w: 0, h: 0, ...base };
    else if (S.tool === 'arrow') S.drawing = { t: 'arrow', x1: p.x, y1: p.y, x2: p.x, y2: p.y, ...base };
    redraw();
  });

  overlay.addEventListener('pointermove', (e) => {
    if (!S.drawing) return;
    const p = toNatural(e);
    const d = S.drawing;
    if (d.t === 'pen') {
      const last = d.points[d.points.length - 1];
      const dx = p.x - last[0], dy = p.y - last[1];
      if (dx * dx + dy * dy > 4) d.points.push([p.x, p.y]);
    } else if (d.t === 'rect' || d.t === 'ellipse') {
      d.w = p.x - d.x;
      d.h = p.y - d.y;
    } else if (d.t === 'arrow') {
      d.x2 = p.x; d.y2 = p.y;
    }
    redraw();
  });

  const finish = () => {
    if (!S.drawing) return;
    const d = S.drawing;
    S.drawing = null;
    const ok = d.t === 'pen' ? d.points.length > 1
      : d.t === 'arrow' ? Math.hypot(d.x2 - d.x1, d.y2 - d.y1) > 6
        : Math.abs(d.w) > 4 && Math.abs(d.h) > 4;
    if (ok) {
      if (d.t === 'rect' || d.t === 'ellipse') {
        if (d.w < 0) { d.x += d.w; d.w = -d.w; }
        if (d.h < 0) { d.y += d.h; d.h = -d.h; }
      }
      S.shapes.push(d);
    }
    redraw();
    updateSubmit();
  };
  overlay.addEventListener('pointerup', finish);
  overlay.addEventListener('pointercancel', finish);
}

function openTextEditor(p) {
  const sc = scale();
  const size = Math.max(12, 20 * sc);
  const ed = document.createElement('textarea');
  ed.className = 'text-editor';
  ed.style.left = (p.x / overlay.width * 100) + '%';
  ed.style.top = (p.y / overlay.height * 100) + '%';
  ed.rows = 1;
  const pxPerPct = frame.getBoundingClientRect().width / 100;
  ed.style.width = Math.max(120, pxPerPct * 36) + 'px';
  frame.appendChild(ed);
  ed.focus();
  // 有些浏览器在 pointerdown 的默认动作里会把焦点还给 body，下一帧再抢一次
  setTimeout(() => { if (!done && document.activeElement !== ed) ed.focus(); }, 0);

  let done = false;
  const commit = () => {
    if (done) return;
    done = true;
    const text = ed.value.trim();
    ed.remove();
    if (text) {
      S.shapes.push({ t: 'text', x: p.x, y: p.y, text, size, color: S.color, width: S.width });
      redraw();
      updateSubmit();
    }
  };
  ed.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { done = true; ed.remove(); return; }
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); commit(); }
    ev.stopPropagation();
  });
  ed.addEventListener('blur', commit);
  ed.addEventListener('input', () => {
    ed.style.height = 'auto';
    ed.style.height = ed.scrollHeight + 'px';
  });
}

/* ---------------- 提交 ---------------- */
function updateSubmit() {
  const hasText = $('#fbBody').value.trim().length > 0;
  $('#btnSubmit').disabled = !(S.cur && (S.shapes.length || hasText));
}

function bboxOf(sh) {
  if (sh.t === 'pen') {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const [x, y] of sh.points) { x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y); }
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }
  if (sh.t === 'rect' || sh.t === 'ellipse') return { x: sh.x, y: sh.y, w: sh.w, h: sh.h };
  if (sh.t === 'arrow') return { x: Math.min(sh.x1, sh.x2), y: Math.min(sh.y1, sh.y2), w: Math.abs(sh.x2 - sh.x1), h: Math.abs(sh.y2 - sh.y1) };
  return null;
}

function buildCrops(clean) {
  const out = [];
  const boxes = [];
  for (const sh of S.shapes) {
    if (sh.t === 'text') continue;
    const b = bboxOf(sh);
    if (!b || !isFinite(b.x)) continue;
    const pad = Math.max(10, Math.min(b.w, b.h) * 0.15);
    const x = Math.max(0, b.x - pad);
    const y = Math.max(0, b.y - pad);
    const w = Math.min(clean.width - x, b.w + pad * 2);
    const h = Math.min(clean.height - y, b.h + pad * 2);
    if (w < 16 || h < 16) continue;
    const cx = x + w / 2, cy = y + h / 2;
    if (boxes.some((o) => cx > o[0] && cx < o[0] + o[2] && cy > o[1] && cy < o[1] + o[3])) continue;
    boxes.push([x, y, w, h]);
    const c = document.createElement('canvas');
    c.width = Math.round(w);
    c.height = Math.round(h);
    c.getContext('2d').drawImage(clean, x, y, w, h, 0, 0, c.width, c.height);
    out.push({ bbox: [Math.round(x), Math.round(y), Math.round(w), Math.round(h)], dataUrl: c.toDataURL('image/png') });
    if (out.length >= 6) break;
  }
  return out;
}

async function submit() {
  if (!S.cur) return;
  const body = $('#fbBody').value.trim();
  if (!S.shapes.length && !body) { toast('先画点什么，或写一句说明'); return; }
  const btn = $('#btnSubmit');
  btn.disabled = true;
  btn.textContent = '提交中…';

  try {
    const clean = bakeBase();
    const annotated = document.createElement('canvas');
    annotated.width = clean.width;
    annotated.height = clean.height;
    const ctx = annotated.getContext('2d');
    ctx.drawImage(clean, 0, 0);
    const sc = scale();
    for (const sh of S.shapes) drawShape(ctx, sh, sc);

    const payload = {
      assetId: S.cur.id,
      kind: $('input[name=fbkind]:checked').value,
      body,
      shapes: S.shapes.map((s) => ({ ...s })),
      snapshot: annotated.toDataURL('image/png'),
      crops: buildCrops(clean),
      w: clean.width,
      h: clean.height,
      timecode: S.cur.kind === 'video' ? Number(baseVideo.currentTime.toFixed(2)) : null,
    };
    const r = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '提交失败');

    const n = payload.shapes.length;
    S.shapes = [];
    $('#fbBody').value = '';
    redraw();

    const summary = `【画布】${S.cur.id}「${S.cur.title || '未命名'}」有 ${n} 处标注${payload.kind === 'note' ? '（备注）' : '（要改）'}${body ? '：' + body.slice(0, 60) : ''}`;
    copyText(summary);
    toast('已提交，摘要已复制 —— 粘贴给 AI 就行');
    await refreshAsset(S.cur.id);
  } catch (err) {
    toast('提交失败：' + err.message);
  } finally {
    btn.textContent = '提交给 AI';
    updateSubmit();
  }
}

async function refreshAsset(id) {
  const r = await fetch('/api/assets/' + encodeURIComponent(id));
  if (!r.ok) return;
  const d = await r.json();
  S.cur = d.asset;
  S.fbs = d.feedbacks || [];
  S.parent = d.parent || null;
  S.children = d.children || [];
  S.related = d.related || { count: 0, ids: [] };
  S.linksIn = d.linksIn || [];
  S.linksOut = d.linksOut || [];
  renderMeta();
  renderInspector();
  load();
}

function copyText(t) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(t).catch(() => fallbackCopy(t));
  } else fallbackCopy(t);
}
function fallbackCopy(t) {
  const ta = document.createElement('textarea');
  ta.value = t;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch {}
  ta.remove();
}

/* ---------------- 右侧面板 ---------------- */
function renderMeta() {
  if (!S.cur) { $('#assetMeta').textContent = '未选中资产'; return; }
  const a = S.cur;
  const size = a.w ? `${a.w}×${a.h}` : '';
  $('#assetMeta').textContent = [a.id, size, a.status, a.prompt ? a.prompt.slice(0, 70) : ''].filter(Boolean).join(' · ');
  $('#assetStatus').value = a.status || 'draft';
  $('#assetFolder').value = a.folder || '';
  $('#inspFoot').hidden = false;
  $('#inspNote').textContent = a.tags ? '标签: ' + a.tags : '';
  renderLineage();
}

/** 版本连线：上一版 ← 当前 → 后续版本 */
function renderLineage() {
  const box = $('#lineage');
  if (!box) return;
  const parts = [];
  if (S.parent) {
    parts.push(`<button class="lp" data-open="${esc(S.parent.id)}" title="${esc(S.parent.title || '')}">← ${esc(shortLabel(S.parent.id))}</button>`);
  }
  const kids = S.children || [];
  if (kids.length) {
    const shown = kids.slice(-4).map((k) => `<button class="lp" data-open="${esc(k.id)}" title="${esc(k.title || '')}">${esc(shortLabel(k.id))}</button>`).join('');
    parts.push(`<span class="lbl">后续 ${kids.length} 版</span>${kids.length > 4 ? '<span class="lbl">…</span>' : ''}${shown}`);
  }
  const inLinks = S.linksIn || [];
  if (inLinks.length) {
    const kinds = [...new Set(inLinks.map((l) => l.kind).filter(Boolean))];
    parts.push(`<span class="lbl">${inLinks.length > 1 ? '合并自' : '来源'}${kinds.length === 1 ? `（${esc(kinds[0])}）` : ''}</span>`
      + inLinks.map((l) => `<button class="lp" data-open="${esc(l.id)}" title="${esc(l.kind || '')} · ${esc(l.title || '')}">${esc(shortLabel(l.id))}</button>`).join(''));
  }
  const outLinks = S.linksOut || [];
  if (outLinks.length) {
    const kinds = [...new Set(outLinks.map((l) => l.kind).filter(Boolean))];
    parts.push(`<span class="lbl">派生${kinds.length === 1 ? `（${esc(kinds[0])}）` : ''}</span>`
      + outLinks.map((l) => `<button class="lp" data-open="${esc(l.id)}" title="${esc(l.kind || '')} · ${esc(l.title || '')}">${esc(shortLabel(l.id))}</button>`).join(''));
  }
  const relN = (S.related && S.related.count) || 0;
  if (relN > 0) {
    parts.push(`<button class="lp gopen" data-graph="${esc(S.cur.id)}" title="在关系图里只看这张的关联">关系图 ${relN} 张</button>`);
  }
  box.innerHTML = parts.length ? parts.join('') : '<span class="lbl">独立资产（无版本连线）</span>';
  $$('.lp[data-open]', box).forEach((b) => b.addEventListener('click', () => openAsset(b.dataset.open)));
  $$('.lp[data-graph]', box).forEach((b) => b.addEventListener('click', () => openGraphFocus(b.dataset.graph)));
}

/** 从单图进入关系图：只显示这张所在的关系分量并居中高亮 */
function openGraphFocus(assetId) {
  S.graphFocus = assetId;
  S.graphFocusIds = (S.cur && S.cur.id === assetId && S.related && S.related.ids) ? new Set(S.related.ids) : null;
  setView('graph');
}

const STATUS_TEXT = { pending: '待处理', acked: '已读', resolved: '已处理', rejected: '不改' };

/** 挂起多久了（待处理/已读才显示） */
function ageText(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  if (!isFinite(ms) || ms < 0) return '';
  const h = Math.floor(ms / 3600000);
  if (h < 1) return '刚刚';
  if (h < 24) return `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}

function shortLabel(id) {
  const m = /^[A-Z]-(\d{4})(\d{2})(\d{2})-(\d+)$/.exec(id || '');
  return m ? `#${m[2]}${m[3]}-${m[4]}` : id;
}

function renderInspector() {
  const box = $('#fbList');
  if (!S.fbs.length) {
    box.innerHTML = `<div style="color:var(--muted);font-size:12.5px;line-height:1.9">还没有评审记录。<br>标注完点「提交给 AI」。</div>`;
    return;
  }
  box.innerHTML = S.fbs.slice().reverse().map((f) => {
    const shapes = safeJson(f.shapes, []);
    const crops = safeJson(f.crops, []);
    const snap = f.snapshot ? `/data/${f.snapshot}` : '';
    const openState = f.status === 'pending' || f.status === 'acked';
    const age = openState ? ageText(f.created_at) : '';
    const resolver = f.resolver
      ? `<div class="resolver" data-open="${esc(f.resolver.id)}">
           <img src="/thumb/${esc(f.resolver.id)}?v=2" alt="">
           <span>已由 ${esc(shortLabel(f.resolver.id))} 结案</span>
         </div>`
      : (f.resolved_by ? `<div class="resolver gone"><span>结案图已删除（${esc(shortLabel(f.resolved_by))}）</span></div>` : '');
    return `<div class="fb">
      <div class="h">
        <span class="id">${esc(f.id)}</span>
        ${age ? `<span class="chip age" title="还没结案">挂 ${esc(age)}</span>` : ''}
        <span class="chip ${esc(f.status)}">${STATUS_TEXT[f.status] || f.status}</span>
      </div>
      ${f.body ? `<div class="body">${esc(f.body)}</div>` : ''}
      ${snap ? `<img class="snap" src="${esc(snap)}" data-src="${esc(snap)}" alt="">` : ''}
      <div class="note">${fmt(f.created_at)} · ${shapes.length} 处标注${crops.length ? ` · ${crops.length} 张局部` : ''}${f.timecode != null ? ` · t=${f.timecode}s` : ''}</div>
      ${f.reply ? `<div class="reply">AI：${esc(f.reply)}</div>` : ''}
      ${resolver}
      ${openState ? `<button class="fb-close" data-close="${esc(f.id)}" title="我不打算再管这条，直接结束它">结束这条</button>` : ''}
    </div>`;
  }).join('');
  $$('.snap', box).forEach((img) => img.addEventListener('click', () => window.open(img.dataset.src, '_blank')));
  $$('.resolver[data-open]', box).forEach((el) => el.addEventListener('click', () => openAsset(el.dataset.open)));
  $$('.fb-close', box).forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('结束这条评审？（标记为「不改」，保留记录）')) return;
    await fetch('/api/feedback/' + encodeURIComponent(b.dataset.close) + '/status', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'rejected', reply: '用户手动结束' }),
    });
    await refreshAsset(S.cur.id);
  }));
}

function safeJson(s, dflt) { try { return JSON.parse(s || ''); } catch { return dflt; } }

/* ---------------- 工具条 ---------------- */
function buildSwatches() {
  const box = $('#swatches');
  box.innerHTML = COLORS.map((c) => `<button data-color="${c}" style="background:${c}" class="${c === S.color ? 'active' : ''}" title="${COLOR_NAMES[c]} · ${COLOR_SEMANTICS[c]}"></button>`).join('');
  $$('button', box).forEach((b) => b.addEventListener('click', () => {
    S.color = b.dataset.color;
    $$('button', box).forEach((x) => x.classList.toggle('active', x === b));
  }));
}

function setTool(t) {
  S.tool = t;
  $$('#tools button').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  overlay.style.cursor = t === 'text' ? 'text' : 'crosshair';
}

function bindToolbar() {
  $$('#tools button').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
  $('#width').addEventListener('input', (e) => { S.width = Number(e.target.value); });
  $('#btnUndo').addEventListener('click', () => { S.shapes.pop(); redraw(); updateSubmit(); });
  $('#btnClear').addEventListener('click', () => { S.shapes = []; redraw(); updateSubmit(); });
  $('#btnSubmit').addEventListener('click', submit);
  $('#fbBody').addEventListener('input', updateSubmit);
  $('#assetStatus').addEventListener('change', async (e) => {
    if (!S.cur) return;
    await fetch('/api/assets/' + encodeURIComponent(S.cur.id), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: e.target.value }),
    });
    S.cur.status = e.target.value;
    renderMeta();
  });

  $('#assetFolder').addEventListener('change', async (e) => {
    if (!S.cur) return;
    const folder = e.target.value.trim() || null;
    await fetch('/api/assets/' + encodeURIComponent(S.cur.id), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder }),
    });
    S.cur.folder = folder;
    toast(folder ? `已移到「${folder}」` : '已移出目录');
    await load();
  });

  $('#btnDeleteAsset').addEventListener('click', () => {
    if (!S.cur) return;
    deleteAssetById(S.cur.id, S.cur.title, S.fbs.length);
  });
}

/* ---------------- 视频条 ---------------- */
function bindVideo() {
  $('#btnPlay').addEventListener('click', () => {
    if (baseVideo.paused) baseVideo.play(); else baseVideo.pause();
  });
  baseVideo.addEventListener('play', () => { $('#btnPlay').textContent = '❚❚'; });
  baseVideo.addEventListener('pause', () => { $('#btnPlay').textContent = '▶'; });
  baseVideo.addEventListener('timeupdate', syncSeek);
  baseVideo.addEventListener('loadedmetadata', syncSeek);
  baseVideo.addEventListener('seeked', () => redraw());
  $('#seek').addEventListener('input', (e) => {
    if (!baseVideo.duration) return;
    baseVideo.currentTime = (Number(e.target.value) / 1000) * baseVideo.duration;
  });
}
function syncSeek() {
  const d = baseVideo.duration || 0;
  if (d) $('#seek').value = Math.round((baseVideo.currentTime / d) * 1000);
  $('#tcLabel').textContent = `${baseVideo.currentTime.toFixed(1)}s${d ? ' / ' + d.toFixed(1) + 's' : ''}`;
}

/* ---------------- 缩放与平移 ---------------- */
function bindZoom() {
  $('#zoomIn').addEventListener('click', () => zoomBy(1.25));
  $('#zoomOut').addEventListener('click', () => zoomBy(1 / 1.25));
  $('#zoomFit').addEventListener('click', () => resetZoom());
  $('#zoomLabel').addEventListener('click', () => {
    // 100% 显示（原始像素）与适应之间切换
    if (Math.abs(S.zoom - 1) < 0.01) { S.zoom = 1 / (S.fitScale || 1); applySize(); }
    else resetZoom();
  });

  stage.addEventListener('wheel', (e) => {
    if (!S.cur || (e.target.closest && e.target.closest('.zoombar'))) return;
    e.preventDefault();
    zoomAt(S.zoom * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
  }, { passive: false });

  stage.addEventListener('dblclick', (e) => {
    if (!S.cur || (e.target.closest && e.target.closest('.zoombar'))) return;
    e.preventDefault();
    if (Math.abs(S.zoom - 1) > 0.01) resetZoom();
    else { S.zoom = 1 / (S.fitScale || 1); applySize(); }
  });

  let pan = null;
  stage.addEventListener('pointerdown', (e) => {
    if (!(e.button === 1 || (e.button === 0 && S.space))) return;
    e.preventDefault();
    pan = { x: e.clientX, y: e.clientY, l: stage.scrollLeft, t: stage.scrollTop };
    try { stage.setPointerCapture(e.pointerId); } catch {}
    stage.classList.add('panning');
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pan) return;
    stage.scrollLeft = pan.l - (e.clientX - pan.x);
    stage.scrollTop = pan.t - (e.clientY - pan.y);
  });
  const endPan = () => { if (pan) { pan = null; stage.classList.remove('panning'); } };
  stage.addEventListener('pointerup', endPan);
  stage.addEventListener('pointercancel', endPan);

  window.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    if (e.code === 'Space' && S.cur) { S.space = true; stage.classList.add('grab'); e.preventDefault(); }
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomBy(1.25); }
    else if (e.key === '-') { e.preventDefault(); zoomBy(1 / 1.25); }
    else if (e.key === '0') { e.preventDefault(); resetZoom(); }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') { S.space = false; stage.classList.remove('grab'); }
  });
}

function syncFitBtn() {
  const b = $('#btnFitMode');
  if (!b) return;
  const cover = S.fitMode === 'cover';
  b.textContent = cover ? '缩略：填充' : '缩略：完整';
  b.classList.toggle('on', cover);
}

/* ---------------- 全局交互 ---------------- */
function bindGlobal() {
  bindVideo();
  bindZoom();
  syncFitBtn();

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!ws || ws.readyState > 1) connectWS();
    if (syncPending) { syncPending = false; syncAll(); }
  });

  $('#assetGrid').addEventListener('scroll', maybeLoadMore, { passive: true });

  $$('#viewTabs button').forEach((b) => b.addEventListener('click', () => {
    S.graphFocus = null;
    S.graphFocusIds = null;
    setView(b.dataset.view);
  }));
  $('#gAll').addEventListener('click', () => {
    S.graphFocus = null;
    S.graphFocusIds = null;
    renderGraph();
  });
  $('#matrixView').addEventListener('scroll', maybeLoadMoreMatrix, { passive: true });
  $('#gZoomIn').addEventListener('click', () => setGraphZoom((S.graphZoom || 1) * 1.15));
  $('#gZoomOut').addEventListener('click', () => setGraphZoom((S.graphZoom || 1) / 1.15));
  $('#gFit').addEventListener('click', () => setGraphZoom(1));

  $('#btnFitMode').addEventListener('click', () => {
    S.fitMode = S.fitMode === 'cover' ? 'contain' : 'cover';
    localStorage.setItem('canvas.fit', S.fitMode);
    syncFitBtn();
    renderGrid();
  });

  $('#pathClear').addEventListener('click', () => { S.folder = null; load(); });

  $('#btnTheme').addEventListener('click', () => {
    const next = document.body.dataset.theme === 'night' ? 'day' : 'night';
    document.body.dataset.theme = next;
    localStorage.setItem('canvas.theme', next);
    syncThemeBtn();
  });

  $('#btnQuit').addEventListener('click', async () => {
    if (!confirm('退出画布台？（所有项目的服务都会停止，页面将断开）')) return;
    try { await fetch('/api/exit', { method: 'POST' }); } catch {}
    toast('服务已退出，可以关掉这个页面了');
  });

  let t = null;
  const runSearch = () => {
    S.q = ($('#search').value || '').trim().replace(/^#+/, '');
    return load();
  };
  $('#search').addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(runSearch, 220);
  });
  $('#search').addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    clearTimeout(t);
    await runSearch();
    if (!S.assets.length) { toast('没有匹配的资产'); return; }
    if (S.assets.length === 1) { openAsset(S.assets[0].id); return; }
    const q2 = S.q.toLowerCase();
    const exact = S.assets.find((a) => a.id.toLowerCase() === q2);
    if (exact) { openAsset(exact.id); return; }
    if (/^\d{1,4}$/.test(q2)) { openAsset(S.assets[0].id); return; } // 只输序号时取最新那张
    toast(`匹配 ${S.assets.length} 项，再选一个`);
  });

  $$('#tabs button').forEach((b) => b.addEventListener('click', () => {
    S.filter = b.dataset.filter;
    $$('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    load();
  }));

  $('#btnUpload').addEventListener('click', () => $('#filePicker').click());
  $('#filePicker').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length) return;
    await importFiles(files);
  });

  window.addEventListener('paste', async (e) => {
    if (!e.clipboardData) return;
    const items = [...e.clipboardData.items];
    const file = items.find((i) => i.type.startsWith('image/') || i.type.startsWith('video/'));
    if (!file) return;
    e.preventDefault();
    const blob = file.getAsFile();
    if (blob) await importFiles([new File([blob], `paste-${Date.now()}.png`, { type: blob.type })]);
  });

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    const files = [...(e.dataTransfer?.files || [])].filter((f) => /^(image|video)\//.test(f.type) || /\.(png|jpe?g|webp|gif|bmp|mp4|webm|mov)$/i.test(f.name));
    if (files.length) await importFiles(files);
  });

  window.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || e.target.isContentEditable) return;
    const k = e.key.toLowerCase();
    if (k === 'p') setTool('pen');
    else if (k === 'r') setTool('rect');
    else if (k === 'e') setTool('ellipse');
    else if (k === 'a') setTool('arrow');
    else if (k === 't') setTool('text');
    else if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); S.shapes.pop(); redraw(); updateSubmit(); }
    else if (e.key === 'Escape') { S.shapes.pop(); redraw(); updateSubmit(); }
  });

  window.addEventListener('resize', () => applySize());

  window.addEventListener('hashchange', () => {
    const id = decodeURIComponent(location.hash.slice(1));
    if (id && (!S.cur || S.cur.id !== id)) openAsset(id);
  });
}

function syncThemeBtn() {
  $('#btnTheme').textContent = document.body.dataset.theme === 'night' ? '日' : '夜';
}

/* ---------------- 导入 ---------------- */
function currentFolder() {
  return S.folder && S.folder !== '__none__' ? S.folder : null;
}

async function importFiles(files) {
  let last = null;
  const folder = currentFolder();
  for (const f of files) {
    toast(`导入 ${f.name}…`);
    try {
      let d;
      if (f.size > 8 * 1024 * 1024) {
        const headers = {
          'Content-Type': f.type || 'application/octet-stream',
          'X-Filename': encodeURIComponent(f.name),
          'X-Source': 'user',
        };
        if (folder) headers['X-Folder'] = encodeURIComponent(folder);
        const r = await fetch('/api/upload', { method: 'POST', headers, body: f });
        d = await r.json();
      } else {
        const dataUrl = await new Promise((res, rej) => {
          const fr = new FileReader();
          fr.onload = () => res(fr.result);
          fr.onerror = rej;
          fr.readAsDataURL(f);
        });
        const r = await fetch('/api/assets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataUrl, name: f.name, source: 'user', folder }),
        });
        d = await r.json();
      }
      if (d.asset) last = d.asset;
    } catch (err) {
      toast('导入失败：' + f.name);
    }
  }
  await load();
  if (last) await openAsset(last.id);
  toast('导入完成');
}

/* ---------------- 提示 ---------------- */
let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
