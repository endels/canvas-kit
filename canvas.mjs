#!/usr/bin/env node
// canvas.mjs — 画布台命令行（AI 侧与人工侧共用）。直接读写同一个 SQLite，不依赖服务是否在跑。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import * as S from './store.mjs';

const PORT = Number(process.env.CANVAS_PORT || 8787);
const URL_BASE = `http://127.0.0.1:${PORT}`;

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const n = argv[i + 1];
      if (n === undefined || n.startsWith('--')) opt[k] = true;
      else { opt[k] = n; i++; }
    } else pos.push(a);
  }
  return { pos, opt };
}

const pad = (s, n) => String(s ?? '').padEnd(n);
const line = (n = 68) => '─'.repeat(n);
const abs = (p) => path.resolve(p);

function out(s = '') { process.stdout.write(s + '\n'); }

/* ---------------- add ---------------- */
function cmdAdd({ pos, opt }) {
  const file = pos[0];
  if (!file) { out('用法: node canvas.mjs add <文件> [--title 标题] [--prompt 提示词] [--tags a,b] [--folder 目录] [--parent 资产ID] [--from A,B] [--from-kind 拼接] [--resolves all|F-1,F-2] [--no-resolve] [--link]'); process.exit(1); }
  const p = abs(file);
  if (!fs.existsSync(p)) { out(`找不到文件: ${p}`); process.exit(1); }

  const parentId = typeof opt.parent === 'string' ? opt.parent : null;
  const a = S.createAsset({
    srcPath: p,
    title: typeof opt.title === 'string' ? opt.title : path.basename(p),
    prompt: typeof opt.prompt === 'string' ? opt.prompt : null,
    source: typeof opt.source === 'string' ? opt.source : 'ai',
    session: typeof opt.session === 'string' ? opt.session : null,
    parentId,
    folder: typeof opt.folder === 'string' ? opt.folder : null,
    tags: typeof opt.tags === 'string' ? opt.tags.split(',').map((s) => s.trim()).filter(Boolean) : null,
    copy: !opt.link,
  });

  out(`已登记 ${a.id}  ${a.kind}  ${a.w || '?'}×${a.h || '?'}  ${a.folder || '未分类'}  ${a.file}`);
  out(`打开: ${URL_BASE}/#${a.id}`);

  // 额外来源（拼接/参考等）：--from A,B[,C] → 每个来源连一条线到新图，关系图可见；不影响评审状态
  if (typeof opt.from === 'string') {
    const kind = typeof opt['from-kind'] === 'string' ? opt['from-kind'] : '来源';
    const srcs = opt.from.split(',').map((s) => s.trim()).filter(Boolean);
    const linked = [];
    for (const src of srcs) {
      if (S.linkAssets(src, a.id, kind)) linked.push(src);
      else out(`⚠ 来源不存在或=自身，跳过: ${src}`);
    }
    if (linked.length) out(`已连来源 ${linked.length} 条（${kind}）: ${linked.join(', ')} → ${a.id}`);
  }

  // 改版默认结掉父图上还开着的评审（--resolves 可指定具体几条，--no-resolve 保留）
  if (parentId && !opt['no-resolve']) {
    const ids = typeof opt.resolves === 'string' && opt.resolves !== 'all'
      ? opt.resolves.split(',').map((s) => s.trim()).filter(Boolean) : null;
    const closed = S.closeReviewsForNewVersion(parentId, a.id, ids);
    if (closed) out(`已结案 ${closed} 条评审 → 连线到 ${a.id}`);
    else out('（父图上没有未结案的评审）');
  } else if (!parentId) {
    const open = S.pendingFeedback({ statuses: ['pending', 'acked'], limit: 500 }).length;
    if (open) out(`⚠ 另有 ${open} 条评审未结案；如果这张是改版，请带 --parent 让它自动结案`);
  }

  process.stdout.write(a.id);
}

/* ---------------- import ---------------- */
function cmdImport({ pos, opt }) {
  const dir = abs(pos[0] || '.');
  if (!fs.existsSync(dir)) { out(`找不到路径: ${dir}`); process.exit(1); }
  const files = S.walkFiles(dir);
  if (opt.dry) {
    out(`会导入 ${files.length} 个文件（${dir}）:`);
    files.slice(0, 30).forEach((f) => out('  ' + path.relative(S.WORKSPACE, f)));
    if (files.length > 30) out(`  …以及另外 ${files.length - 30} 个`);
    return;
  }
  // 去重：已登记的绝对路径
  const known = new Set(S.listAssets({ limit: 100000 }).map((a) => path.resolve(S.resolveAssetPath(a.file)).toLowerCase()));
  const baseFolder = typeof opt.folder === 'string' ? opt.folder : '';
  let added = 0, skipped = 0, failed = 0;
  const ids = [];
  const seenFolders = new Set();
  for (const f of files) {
    if (known.has(path.resolve(f).toLowerCase())) { skipped++; continue; }
    try {
      // 目录 = 导入根下的相对目录 / 指定前缀
      const relDir = path.relative(dir, path.dirname(f)).split(path.sep).filter(Boolean).join('/');
      const folder = [baseFolder, relDir].filter(Boolean).join('/') || null;
      if (folder) seenFolders.add(folder);
      const a = S.createAsset({ srcPath: f, title: path.basename(f), source: 'import', copy: !opt.link, folder });
      added++;
      ids.push(a.id);
      if (added % 25 === 0) out(`  …已导入 ${added}`);
    } catch (e) {
      failed++;
      out(`  ✗ ${path.basename(f)}: ${e.message}`);
    }
  }
  out(line());
  out(`导入完成：新增 ${added}，跳过(已存在) ${skipped}，失败 ${failed}  →  ${S.DATA}`);
  if (seenFolders.size) out(`涉及 ${seenFolders.size} 个目录`);
  if (added) out(`首次 ${ids[0]}  …  末次 ${ids[ids.length - 1]}`);
}

/* ---------------- folders ---------------- */
function cmdFolders() {
  const rows = S.folderStats();
  if (!rows.length) { out('（没有资产）'); return; }
  const tree = new Map();
  let total = 0, none = 0;
  for (const r of rows) {
    total += r.n;
    if (!r.folder) { none += r.n; continue; }
    let map = tree;
    for (const part of r.folder.split('/')) {
      if (!map.has(part)) map.set(part, { n: 0, p: 0, children: new Map() });
      const node = map.get(part);
      node.n += r.n;
      node.p += r.p || 0;
      map = node.children;
    }
  }
  const walk = (node, depth) => {
    for (const [name, v] of [...node.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh'))) {
      out('  '.repeat(depth) + name + `  (${v.n}${v.p ? ` · 待评 ${v.p}` : ''})`);
      walk(v.children, depth + 1);
    }
  };
  out(`共 ${total} 项资产`);
  walk(tree, 0);
  if (none) out(`未分类  (${none})`);
}

/* ---------------- list ---------------- */
function cmdList({ opt }) {
  const filter = opt.pending ? 'pending' : (typeof opt.filter === 'string' ? opt.filter : 'all');
  const limit = Number(opt.limit || 30);
  const rows = S.listAssets({
    filter,
    q: typeof opt.q === 'string' ? opt.q : '',
    folder: typeof opt.folder === 'string' ? opt.folder : '',
    limit,
  });
  if (!rows.length) { out('（空）'); return; }
  out(pad('ID', 20) + pad('类型', 7) + pad('尺寸', 12) + pad('评', 4) + pad('待', 4) + '目录 / 标题');
  out(line());
  for (const a of rows) {
    out(pad(a.id, 20) + pad(a.kind, 7) + pad(a.w ? `${a.w}×${a.h}` : '-', 12)
      + pad(a.fb_count, 4) + pad(a.pending_count, 4) + (a.folder ? a.folder + ' / ' : '') + (a.title || ''));
  }
  out(line());
  out(`${rows.length} 条 · ${S.DATA}`);
}

/* ---------------- pending ---------------- */
function ageDays(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  if (!isFinite(ms) || ms < 0) return '';
  const h = ms / 3600000;
  if (h < 1) return '刚刚';
  if (h < 24) return Math.round(h) + ' 小时';
  return Math.round(h / 24) + ' 天';
}

const COLOR_NAMES = { '#e5484d': '红', '#f0b429': '黄', '#3fa86b': '绿', '#e2643c': '橙', '#8b6bd6': '紫' };
const COLOR_SEMANTICS = {
  '#e5484d': '要改', '#f0b429': '待定', '#3fa86b': '通过', '#e2643c': '小问题', '#8b6bd6': '参考',
};
const SHAPE_NAMES = { pen: '铅笔', rect: '方框', ellipse: '圈', arrow: '箭头', text: '文字' };

function describeShape(s, i) {
  const raw = String(s.color || '');
  const cname = COLOR_NAMES[raw.toLowerCase()] || raw || '';
  const sem = COLOR_SEMANTICS[raw.toLowerCase()];
  const kind = `${cname}${SHAPE_NAMES[s.t] || s.t}`;
  let where = '';
  if (s.t === 'rect' || s.t === 'ellipse') {
    where = `(${Math.round(s.x)},${Math.round(s.y)} ${Math.round(s.w)}×${Math.round(s.h)})`;
  } else if (s.t === 'arrow') {
    where = `(${Math.round(s.x1)},${Math.round(s.y1)})→(${Math.round(s.x2)},${Math.round(s.y2)})`;
  } else if (s.t === 'text') {
    where = `「${String(s.text || '').replace(/\n/g, ' ').slice(0, 30)}」`;
  }
  return `#${i + 1} ${kind}${sem ? `[${sem}]` : ''}${where ? ' ' + where : ''}`;
}

function printFeedback(f, i) {
  const n = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
  const shapes = safeJson(f.shapes, []);
  const crops = safeJson(f.crops, []);
  out(`${n[i] || '·'} ${f.id}  ·  ${f.asset_id}  「${f.asset_title || '未命名'}」  ${f.kind === 'note' ? '备注' : '要改'}  挂 ${ageDays(f.created_at)}`);
  out(`   时间: ${new Date(f.created_at).toLocaleString('zh-CN')}   标注 ${shapes.length} 处 · 局部 ${crops.length} 张${f.timecode != null ? ` · t=${f.timecode}s` : ''}`);
  if (f.body) out(`   说明: ${f.body.replace(/\n/g, '\n         ')}`);
  else out('   说明: （无，看图）');
  if (f.snapshot) out(`   批注图: ${abs(path.join(S.DATA, f.snapshot))}`);
  if (f.asset_file) out(`   原图:   ${abs(S.resolveAssetPath(f.asset_file))}`);
  crops.forEach((c, j) => out(`   局部${j + 1}: ${abs(path.join(S.DATA, c.file))}   bbox=${c.bbox.join(',')}`));
  if (shapes.length) out(`   图形: ${shapes.map((s, j) => describeShape(s, j)).join(' ; ')}`);
  out('');
}

function cmdPending({ opt }) {
  const fresh = S.pendingFeedback({ statuses: ['pending'] });
  const acked = S.pendingFeedback({ statuses: ['acked'] });
  if (opt.json) { out(JSON.stringify([...fresh, ...acked], null, 2)); return; }
  if (!fresh.length && !acked.length) { out('没有待处理的批注。'); return; }
  if (fresh.length) {
    out(`⏳ ${fresh.length} 条新批注`);
    out(line());
    fresh.forEach((f, i) => printFeedback(f, i));
  }
  if (acked.length) {
    out(`🕘 ${acked.length} 条已读未决（记得 resolve）`);
    out(line());
    acked.forEach((f, i) => printFeedback(f, i));
  }
  out('处理完用: node canvas.mjs ack/resolve <批注ID> --reply "回话"');
}

/* ---------------- show ---------------- */
function cmdShow({ pos }) {
  const id = pos[0];
  if (!id) { out('用法: node canvas.mjs show <资产ID>'); process.exit(1); }
  const a = S.getAsset(id);
  if (!a) { out('没有这个资产: ' + id); process.exit(1); }
  out(line());
  out(`资产 ${a.id}   ${a.kind}   ${a.w || '?'}×${a.h || '?'}   ${a.status}`);
  out(`标题 ${a.title || '-'}`);
  out(`文件 ${abs(S.resolveAssetPath(a.file))}`);
  if (a.prompt) out(`提示 ${a.prompt}`);
  if (a.parent_id) out(`父版 ${a.parent_id}`);
  if (a.tags) out(`标签 ${a.tags}`);
  out(`时间 ${new Date(a.created_at).toLocaleString('zh-CN')}`);
  out(line());
  const fbs = S.listFeedback(id);
  if (!fbs.length) { out('（没有批注）'); return; }
  for (const f of fbs) {
    const shapes = safeJson(f.shapes, []);
    out(`${f.id}  [${f.status}]  ${f.kind === 'note' ? '备注' : '要改'}  ${shapes.length} 处`);
    if (f.body) out(`   ${f.body.replace(/\n/g, '\n   ')}`);
    if (f.snapshot) out(`   批注图: ${abs(path.join(S.DATA, f.snapshot))}`);
    if (f.reply) out(`   回复: ${f.reply}`);
  }
}

/* ---------------- 状态 ---------------- */
function cmdStatus({ pos, opt }) {
  const st = pos[0];
  const id = pos[1];
  if (!id) { out('用法: node canvas.mjs ack|resolve|reject <批注ID> [--reply "…"]'); process.exit(1); }
  const map = { ack: 'acked', resolve: 'resolved', reject: 'rejected' };
  const s = map[st];
  if (!s) { out('未知子命令: ' + st); process.exit(1); }
  const fb = S.setFeedbackStatus(id, s, typeof opt.reply === 'string' ? opt.reply : null);
  if (!fb) { out('没有这条批注: ' + id); process.exit(1); }
  out(`${fb.id} → ${fb.status}${fb.reply ? '  回复: ' + fb.reply : ''}`);
  const a = S.getAsset(fb.asset_id);
  if (a && s === 'resolved' && a.status === 'review') {
    const open = S.pendingFeedback({ assetId: a.id, statuses: ['pending', 'acked'] });
    if (!open.length) {
      S.updateAsset(a.id, { status: 'final' });
      out(`${a.id} 已无未决批注 → 状态置为 final`);
    }
  }
}

/* ---------------- rm ---------------- */
function cmdRm({ pos, opt }) {
  const id = pos[0];
  if (!id) { out('用法: node canvas.mjs rm <资产ID> [--force]'); process.exit(1); }
  const a = S.getAsset(id);
  if (!a) { out('没有这个资产: ' + id); process.exit(1); }
  const n = S.listFeedback(id).length;
  if (!opt.force) {
    out(`将删除 ${a.id}「${a.title || ''}」`);
    out(`  媒体: ${a.file}${a.file.startsWith('assets/') ? '（库内文件，会一并删除）' : '（外部链接，只解除引用）'}`);
    out(`  批注: ${n} 条（连同批注图一起删）`);
    out('加 --force 执行。不可恢复；只想隐藏请把状态改成 archived。');
    return;
  }
  const r = S.deleteAsset(id);
  out(`已删除 ${a.id}：媒体 ${r.files} 个 · 缩略图 ${r.thumbs} 个 · 批注 ${r.feedbacks} 条${r.linked ? ' · 源文件保留' : ''}`);
}

/* ---------------- 批量关闭遗留评审 ---------------- */
function cmdCloseOpen({ opt }) {
  const before = typeof opt.before === 'string' ? opt.before : null;
  const reply = typeof opt.reply === 'string' ? opt.reply : '历史遗留，批量关闭';
  const rows = S.db().prepare(`SELECT f.id, f.asset_id, f.created_at, a.title
    FROM feedbacks f JOIN assets a ON a.id = f.asset_id
    WHERE f.status IN ('pending','acked') ORDER BY f.created_at ASC`).all();
  if (!rows.length) { out('没有未结案的评审。'); return; }
  const list = before ? rows.filter((r) => String(r.created_at).slice(0, 10) <= before) : rows;
  out(`未结案共 ${rows.length} 条，本次关闭 ${list.length} 条${before ? `（截至 ${before}）` : ''}：`);
  for (const r of list.slice(0, 12)) {
    out(`  ${r.id}  ${r.asset_id}  ${String(r.created_at).slice(0, 10)}  ${r.title || ''}`);
  }
  if (list.length > 12) out(`  …另 ${list.length - 12} 条`);
  if (!opt.force) { out('加 --force 执行（只改评审状态，图片/批注图都不动）'); return; }
  let n = 0;
  for (const r of list) { if (S.setFeedbackStatus(r.id, 'rejected', reply)) n++; }
  out(`已关闭 ${n} 条评审（状态→rejected，图保留）`);
}

/* ---------------- 删评审记录 ---------------- */
function cmdRmFb({ pos, opt }) {
  if (!pos.length) { out('用法: node canvas.mjs rm-fb <批注ID...> [--force]'); process.exit(1); }
  const rows = pos.map((id) => ({ id, fb: S.getFeedback(id) }));
  const missing = rows.filter((r) => !r.fb);
  if (missing.length) out('找不到: ' + missing.map((r) => r.id).join(', '));
  const ok = rows.filter((r) => r.fb);
  if (!ok.length) return;
  out(`将删除 ${ok.length} 条评审记录（含批注图，资产不动）：`);
  for (const r of ok) out(`  ${r.fb.id}  ${r.fb.asset_id}  [${r.fb.status}]  ${String(r.fb.body || '').slice(0, 40)}`);
  if (!opt.force) { out('加 --force 执行'); return; }
  let n = 0;
  for (const r of ok) { if (S.deleteFeedback(r.id)) n++; }
  out(`已删除 ${n} 条评审记录`);
}

/* ---------------- 焦点 / 关系 ---------------- */
async function cmdFocus({ pos }) {
  const id = pos[0];
  if (!id) { out('用法: node canvas.mjs focus <资产ID>'); process.exit(1); }
  const a = S.getAsset(id);
  if (!a) { out('没有这个资产: ' + id); process.exit(1); }
  try {
    const r = await fetch(URL_BASE + '/api/focus', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assetId: id }), signal: AbortSignal.timeout(1500),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
    out(`已把画布焦点指向 ${id}「${a.title || ''}」（${d.clients} 个页面在线）`);
  } catch (e) {
    out('焦点切换失败（页面服务没在跑？）: ' + e.message);
    process.exitCode = 1;
  }
}

function cmdLink({ pos, opt }) {
  const [src, dst] = pos;
  if (!src || !dst) { out('用法: node canvas.mjs link <源资产> <目标资产> [--kind 拼接|参考|同源]'); process.exit(1); }
  const kind = typeof opt.kind === 'string' ? opt.kind : 'related';
  if (!S.linkAssets(src, dst, kind)) { out('资产不存在或源=目标'); process.exit(1); }
  out(`已连线 ${src} → ${dst}（${kind}）`);
}

function cmdUnlink({ pos, opt }) {
  const [src, dst] = pos;
  if (!src || !dst) { out('用法: node canvas.mjs unlink <源资产> <目标资产> [--kind …]'); process.exit(1); }
  const n = S.unlinkAssets(src, dst, typeof opt.kind === 'string' ? opt.kind : null);
  out(n ? `已断开 ${n} 条连线` : '没有找到这条连线');
}

/* ---------------- open ---------------- */
async function cmdOpen() {
  let alive = false;
  try {
    const r = await fetch(URL_BASE + '/api/pending', { signal: AbortSignal.timeout(700) });
    alive = r.ok;
  } catch { alive = false; }
  if (!alive) {
    out('启动托盘…');
    spawn('wscript.exe', [path.join(S.ROOT, '启动画布台.vbs')], {
      detached: true, stdio: 'ignore',
    }).unref();
    for (let i = 0; i < 20 && !alive; i++) {
      await new Promise((r) => setTimeout(r, 300));
      try { alive = (await fetch(URL_BASE + '/api/pending', { signal: AbortSignal.timeout(800) })).ok; } catch { alive = false; }
    }
  }
  try { execFileSync('cmd', ['/c', 'start', '', URL_BASE], { windowsHide: false }); } catch {}
  out(`画布台: ${URL_BASE}`);
}

function cmdPaths() {
  out(`根目录   ${S.ROOT}`);
  out(`工作区   ${S.WORKSPACE}`);
  out(`数据     ${S.DATA}`);
  out(`资产     ${S.ASSETS_DIR}`);
  out(`批注     ${S.FEEDBACK_DIR}`);
  out(`数据库   ${S.DB_FILE}`);
}

function usage() {
  out(`画布台 CLI

  node canvas.mjs add <文件> [--title ..] [--prompt ..] [--folder 角色/莲娜] [--tags a,b] [--parent 资产ID] [--from A,B] [--from-kind 拼接] [--link]
  node canvas.mjs import <目录> [--folder 前缀] [--link] [--dry]
  node canvas.mjs list [--limit 30] [--pending] [--folder 目录] [--q 关键词]
  node canvas.mjs folders
  node canvas.mjs pending [--json]
  node canvas.mjs show <资产ID>
  node canvas.mjs rm <资产ID> [--force]   真删（媒体+批注一起，不可恢复）
  node canvas.mjs close-open [--before 2026-12-10] [--reply "…"] [--force]   批量收口遗留评审
  node canvas.mjs ack|resolve|reject <批注ID> [--reply "…"]
  node canvas.mjs focus <资产ID>           让打开的画布页面切到这张图
  node canvas.mjs link <源ID> <目标ID> [--kind 拼接|参考]   加一条上下文连线
  node canvas.mjs unlink <源ID> <目标ID>
  node canvas.mjs open         启动服务并打开浏览器
  node canvas.mjs paths
`);
}

/* ---------------- 通知页面刷新 ---------------- */
async function notifyServer() {
  try {
    await fetch(URL_BASE + '/api/notify', { method: 'POST', signal: AbortSignal.timeout(800) });
  } catch { /* 服务没起就算了，页面下次连上会自动刷新 */ }
}

function safeJson(s, dflt) { try { return JSON.parse(s || ''); } catch { return dflt; } }

/* ---------------- main ---------------- */
const argv = process.argv.slice(2);
const cmd = argv.shift();
const parsed = parseArgs(argv);

switch (cmd) {
  case 'add': cmdAdd(parsed); break;
  case 'import': cmdImport(parsed); break;
  case 'list': cmdList(parsed); break;
  case 'folders': cmdFolders(); break;
  case 'rm': cmdRm(parsed); break;
  case 'close-open': cmdCloseOpen(parsed); break;
  case 'rm-fb': cmdRmFb(parsed); break;
  case 'focus': await cmdFocus(parsed); break;
  case 'link': cmdLink(parsed); break;
  case 'unlink': cmdUnlink(parsed); break;
  case 'pending': cmdPending(parsed); break;
  case 'show': cmdShow(parsed); break;
  case 'ack':
  case 'resolve':
  case 'reject': cmdStatus({ pos: [cmd, ...parsed.pos], opt: parsed.opt }); break;
  case 'open': await cmdOpen(); break;
  case 'paths': cmdPaths(); break;
  default: usage(); process.exit(cmd ? 1 : 0);
}

// 改了数据就通知在跑的页面刷新（服务没起也无所谓）
if (['add', 'import', 'rm', 'ack', 'resolve', 'reject'].includes(cmd)) {
  await notifyServer();
}
