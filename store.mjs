// store.mjs — 画布台的数据层：资产台账 + 批注。每个项目一个实例（各自独立的 data 目录）。
// 零依赖：只用 node: 内置模块（Node 22.13+ 的 node:sqlite）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

export const ROOT = path.dirname(fileURLToPath(import.meta.url)); // .../canvas

/** 没配 projects.json 时的默认项目（保持老行为：数据在 canvas/data） */
export function defaultProject(env = process.env) {
  return {
    id: 'default',
    name: '画布台',
    port: Number(env.CANVAS_PORT || 8787),
    prefix: String(env.CANVAS_PREFIX || 'A').toUpperCase(),
    data: path.resolve(env.CANVAS_DATA || path.join(ROOT, 'data')),
    workspace: path.resolve(env.CANVAS_WORKSPACE || path.dirname(ROOT)),
  };
}

/**
 * 打开一个项目的存储。
 * @param {{id?:string,name?:string,port?:number,prefix?:string,data:string,workspace:string}} project
 */
export function createStore(project) {
  const P = project || defaultProject();
  const idName = P.id || 'default';
  const name = P.name || idName;
  const port = Number(P.port || 8787);
  const PREFIX = String(P.prefix || 'A').trim().toUpperCase().slice(0, 1) || 'A';
  const DATA = path.resolve(P.data || path.join(ROOT, 'data'));
  const WORKSPACE = path.resolve(P.workspace || path.dirname(ROOT));
  const ASSETS_DIR = path.join(DATA, 'assets');
  const FEEDBACK_DIR = path.join(DATA, 'feedback');
  const THUMBS_DIR = path.join(DATA, 'thumbs');
  const DB_FILE = path.join(DATA, 'canvas.db');
  for (const d of [DATA, ASSETS_DIR, FEEDBACK_DIR, THUMBS_DIR]) fs.mkdirSync(d, { recursive: true });

  const SCHEMA = `
CREATE TABLE IF NOT EXISTS assets (
  id         TEXT PRIMARY KEY,
  file       TEXT NOT NULL,              -- 'assets/<id>.png'（拷贝进库）或 workspace 相对路径 / 绝对路径（链接引用）
  kind       TEXT NOT NULL,              -- image | gif | video
  title      TEXT,
  prompt     TEXT,
  source     TEXT,                       -- ai | user | import | clipboard
  session    TEXT,
  parent_id  TEXT,
  folder     TEXT,
  tags       TEXT,
  status     TEXT NOT NULL DEFAULT 'draft',  -- draft | review | final | archived
  w          INTEGER,
  h          INTEGER,
  duration   REAL,
  thumb      TEXT,
  created_at TEXT NOT NULL,
  meta       TEXT
);
CREATE INDEX IF NOT EXISTS idx_assets_created ON assets(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assets_parent  ON assets(parent_id);

CREATE TABLE IF NOT EXISTS feedbacks (
  id         TEXT PRIMARY KEY,
  asset_id   TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'instruction',  -- instruction | note
  body       TEXT,
  shapes     TEXT,                       -- JSON，像素坐标，见 README 协议
  snapshot   TEXT,                       -- 相对 DATA 的路径：feedback/<asset>/<id>.png
  crops      TEXT,                       -- JSON [{bbox:[x,y,w,h], file}]
  timecode   REAL,                       -- 视频时间点，当前仅记录、后续启用
  status     TEXT NOT NULL DEFAULT 'pending', -- pending | acked | resolved | rejected
  reply      TEXT,
  resolved_by TEXT,                      -- 结案它的新资产 ID（评审 → 改图 的连线）
  w          INTEGER,
  h          INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_fb_asset  ON feedbacks(asset_id, created_at);
CREATE INDEX IF NOT EXISTS idx_fb_status ON feedbacks(status, created_at);

CREATE TABLE IF NOT EXISTS seq (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rev (k TEXT PRIMARY KEY, v INTEGER NOT NULL);

-- 额外的上下文关系（parent_id 之外的：拼接、参考、同源等）
CREATE TABLE IF NOT EXISTS asset_links (
  src        TEXT NOT NULL,
  dst        TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'related',
  created_at TEXT NOT NULL,
  PRIMARY KEY (src, dst, kind)
);
`;

let _db = null;
function db() {
  if (_db) return _db;
  _db = new DatabaseSync(DB_FILE);
  _db.exec('PRAGMA journal_mode = WAL');
  _db.exec('PRAGMA busy_timeout = 5000');
  _db.exec('PRAGMA foreign_keys = OFF');
  _db.exec(SCHEMA);
  ensureColumn(_db, 'assets', 'folder', 'TEXT');
  ensureColumn(_db, 'feedbacks', 'resolved_by', 'TEXT');
  return _db;
}

/** 老库补列（不破坏已有数据） */
function ensureColumn(d, table, col, decl) {
  try {
    const cols = d.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === col)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
  } catch { /* 补列失败不影响主流程 */ }
}

/** 目录规范化：去掉首尾斜杠，空值当未分类；「未分类」是虚拟桶，不打标签 */
function normFolder(f) {
  if (f === undefined || f === null) return null;
  const s = String(f).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/').trim();
  if (!s || s === '未分类') return null;
  return s;
}

const nowISO = () => new Date().toISOString();

/** 数据版本号：任何写操作 +1，服务端据此推送页面刷新 */
function bumpRev() {
  try {
    db().prepare(`INSERT INTO rev (k, v) VALUES ('n', 1)
      ON CONFLICT(k) DO UPDATE SET v = v + 1`).run();
  } catch { /* 版本号失败不影响主流程 */ }
}

function getRev() {
  try {
    const r = db().prepare(`SELECT v FROM rev WHERE k = 'n'`).get();
    return r ? Number(r.v) : 0;
  } catch { return 0; }
}

function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** 发号：A-20261206-001 / F-20261206-001 */
function nextId(prefix) {
  const d = db();
  const key = `${prefix}-${localDay()}`;
  const row = d.prepare('SELECT v FROM seq WHERE k = ?').get(key);
  const v = (row ? row.v : 0) + 1;
  d.prepare('INSERT INTO seq (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, v);
  return `${key}-${String(v).padStart(3, '0')}`;
}

const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.avif']);
const VID_EXT = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv']);

function kindOf(ext) {
  const e = ext.toLowerCase();
  if (e === '.gif') return 'gif';
  if (VID_EXT.has(e)) return 'video';
  if (IMG_EXT.has(e)) return 'image';
  return 'image';
}

function extFromMime(mime = '', name = '') {
  const m = mime.toLowerCase();
  const map = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
    'image/bmp': '.bmp', 'image/avif': '.avif', 'video/mp4': '.mp4', 'video/webm': '.webm',
    'video/quicktime': '.mov',
  };
  if (map[m]) return map[m];
  const e = path.extname(name || '').toLowerCase();
  if (e) return e;
  return '.bin';
}

/** ffprobe 探测宽高/时长，失败返回空值（不影响入库） */
function probe(file) {
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height:format=duration',
        '-of', 'json', file],
      { encoding: 'utf8', timeout: 10000, windowsHide: true },
    );
    const j = JSON.parse(out);
    const s = (j.streams && j.streams[0]) || {};
    return {
      w: s.width || null,
      h: s.height || null,
      duration: j.format && j.format.duration ? Number(j.format.duration) : null,
    };
  } catch {
    return { w: null, h: null, duration: null };
  }
}

/** 源图是否带透明通道（决定缩略图用 png 还是 jpg） */
function hasAlpha(file) {
  try {
    const out = execFileSync('ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt',
        '-of', 'default=nw=1:nk=1', file],
      { encoding: 'utf8', timeout: 8000, windowsHide: true });
    const fmt = out.trim();
    return /a$/.test(fmt) || fmt === 'pal8' || fmt === 'ya8' || fmt.includes('rgba') || fmt.includes('bgra');
  } catch { return false; }
}

/** 生成缩略图（图片/动图/视频通吃，最长边 420）；有透明通道存 png，否则 jpg */
function makeThumb(id, filePath, kind) {
  try {
    const alpha = hasAlpha(filePath);
    const out = path.join(THUMBS_DIR, `${id}.${alpha ? 'png' : 'jpg'}`);
    const args = ['-y', '-v', 'error'];
    if (kind === 'video') args.push('-ss', '0.3');
    args.push('-i', filePath,
      '-vf', 'scale=420:420:force_original_aspect_ratio=decrease',
      '-frames:v', '1');
    if (alpha) args.push('-pix_fmt', 'rgba');
    else args.push('-q:v', '4');
    args.push(out);
    execFileSync('ffmpeg', args, { timeout: 20000, windowsHide: true });
    return fs.existsSync(out) ? path.relative(DATA, out).split(path.sep).join('/') : null;
  } catch {
    return null;
  }
}

/** 给一条资产补缩略图（已有就跳过），返回相对 DATA 的路径 */
function ensureThumb(asset) {
  for (const ext of ['png', 'jpg']) {
    const p = path.join(THUMBS_DIR, `${asset.id}.${ext}`);
    if (fs.existsSync(p)) {
      const rel = path.relative(DATA, p).split(path.sep).join('/');
      if (asset.thumb !== rel) {
        try { db().prepare('UPDATE assets SET thumb = ? WHERE id = ?').run(rel, asset.id); } catch {}
      }
      return rel;
    }
  }
  const rel = makeThumb(asset.id, resolveAssetPath(asset.file), asset.kind);
  if (rel) {
    try { db().prepare('UPDATE assets SET thumb = ? WHERE id = ?').run(rel, asset.id); } catch {}
  }
  return rel;
}

function relToWorkspace(p) {
  const abs = path.resolve(p);
  const rel = path.relative(WORKSPACE, abs);
  const inside = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  return inside ? rel.split(path.sep).join('/') : abs;
}

/** 把绝对路径解析回可读的绝对路径（file 字段可能是库内相对 or 工作区相对 or 绝对） */
function resolveAssetPath(file) {
  if (path.isAbsolute(file)) return file;
  if (file.startsWith('assets/')) return path.join(DATA, file);
  return path.join(WORKSPACE, file);
}

function createAsset(opts) {
  const {
    srcPath = null, buffer = null, ext = null, mime = '',
    title = null, prompt = null, source = 'user', session = null,
    parentId = null, folder = null, tags = null, copy = true, meta = null, status = 'draft',
  } = opts || {};
  const d = db();
  const id = nextId(PREFIX);
  let file, kind, probed = { w: null, h: null, duration: null };

  if (srcPath) {
    const e = path.extname(srcPath);
    kind = kindOf(e);
    if (copy) {
      const dest = path.join(ASSETS_DIR, id + e.toLowerCase());
      fs.copyFileSync(srcPath, dest);
      file = `assets/${id}${e.toLowerCase()}`;
      probed = probe(dest);
    } else {
      file = relToWorkspace(srcPath);
      probed = probe(srcPath);
    }
  } else if (buffer) {
    const e = ext || extFromMime(mime);
    kind = kindOf(e);
    const dest = path.join(ASSETS_DIR, id + e.toLowerCase());
    fs.writeFileSync(dest, buffer);
    file = `assets/${id}${e.toLowerCase()}`;
    probed = probe(dest);
  } else {
    throw new Error('createAsset 需要 srcPath 或 buffer');
  }

  const abs = resolveAssetPath(file);
  const thumb = makeThumb(id, abs, kind);

  d.prepare(`INSERT INTO assets
    (id, file, kind, title, prompt, source, session, parent_id, folder, tags, status, w, h, duration, thumb, created_at, meta)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, file, kind, title, prompt, source, session, parentId, normFolder(folder),
      Array.isArray(tags) ? tags.join(',') : (tags || null), status,
      probed.w, probed.h, probed.duration, thumb, nowISO(), meta ? JSON.stringify(meta) : null);

  bumpRev();
  return getAssetRow(id);
}

const ASSET_COLS = `a.*,
  (SELECT COUNT(*) FROM feedbacks f WHERE f.asset_id = a.id) AS fb_count,
  (SELECT COUNT(*) FROM feedbacks f WHERE f.asset_id = a.id AND f.status = 'pending') AS pending_count`;

function getAssetRow(id) {
  return db().prepare(`SELECT ${ASSET_COLS} FROM assets a WHERE a.id = ?`).get(id) || null;
}

// 列表只需要这些字段（提示词、meta 等大字段留给详情接口，省带宽）
const SLIM_COLS = `a.id, a.kind, a.title, a.folder, a.status, a.w, a.h, a.thumb, a.created_at, a.tags,
  (SELECT COUNT(*) FROM feedbacks f WHERE f.asset_id = a.id) AS fb_count,
  (SELECT COUNT(*) FROM feedbacks f WHERE f.asset_id = a.id AND f.status = 'pending') AS pending_count`;

function buildAssetWhere({ q = '', status = '', filter = 'all', folder = '' }) {
  const where = [];
  const args = [];
  if (status) { where.push('a.status = ?'); args.push(status); }
  if (q) {
    where.push('(a.title LIKE ? OR a.prompt LIKE ? OR a.tags LIKE ? OR a.id LIKE ?)');
    const like = `%${q}%`;
    args.push(like, like, like, like);
  }
  if (folder === '__none__') {
    where.push(`(a.folder IS NULL OR a.folder = '')`);
  } else if (folder) {
    const f = normFolder(folder);
    where.push('(a.folder = ? OR a.folder LIKE ?)');
    args.push(f, f + '/%');
  }
  if (filter === 'pending') where.push(`EXISTS (SELECT 1 FROM feedbacks f WHERE f.asset_id = a.id AND f.status = 'pending')`);
  if (filter === 'empty') where.push(`NOT EXISTS (SELECT 1 FROM feedbacks f WHERE f.asset_id = a.id)`);
  if (filter === 'archived') where.push(`a.status = 'archived'`);
  else where.push(`a.status <> 'archived'`);
  return { where, args };
}

function listAssets({ q = '', status = '', filter = 'all', folder = '', limit = 5000, offset = 0 } = {}) {
  const { where, args } = buildAssetWhere({ q, status, filter, folder });
  const sql = `SELECT ${SLIM_COLS} FROM assets a
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`;
  return db().prepare(sql).all(...args, limit, offset);
}

/** 同条件下的总数（用于判断是否还有更多） */
function countAssets({ q = '', status = '', filter = 'all', folder = '' } = {}) {
  const { where, args } = buildAssetWhere({ q, status, filter, folder });
  const sql = `SELECT COUNT(*) AS n FROM assets a
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  return db().prepare(sql).get(...args).n;
}

/** 目录统计（只统计有资产的目录，前端按 '/' 拼树） */
function folderStats() {
  return db().prepare(`SELECT a.folder AS folder, COUNT(*) AS n,
      SUM((SELECT COUNT(*) FROM feedbacks f WHERE f.asset_id = a.id AND f.status = 'pending')) AS p
    FROM assets a WHERE a.status <> 'archived' GROUP BY a.folder`).all();
}

/** 所有用过的目录（用于输入提示） */
function folderPaths() {
  return db().prepare(`SELECT DISTINCT folder FROM assets WHERE folder IS NOT NULL AND folder <> '' ORDER BY folder`).all().map((r) => r.folder);
}

function getAsset(id) {
  return getAssetRow(id);
}

function listFeedback(assetId) {
  return db().prepare('SELECT * FROM feedbacks WHERE asset_id = ? ORDER BY created_at ASC').all(assetId);
}

function getFeedback(id) {
  return db().prepare('SELECT * FROM feedbacks WHERE id = ?').get(id) || null;
}

function addFeedback(f) {
  const d = db();
  const id = f.id || nextId('F');
  d.prepare(`INSERT INTO feedbacks
    (id, asset_id, kind, body, shapes, snapshot, crops, timecode, status, reply, w, h, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, f.assetId, f.kind || 'instruction', f.body || null,
      JSON.stringify(f.shapes || []), f.snapshot || null,
      JSON.stringify(f.crops || []), f.timecode ?? null,
      f.status || 'pending', f.reply || null, f.w ?? null, f.h ?? null,
      nowISO(), nowISO());
  bumpRev();
  return getFeedback(id);
}

function setFeedbackStatus(id, status, reply) {
  const d = db();
  const cur = getFeedback(id);
  if (!cur) return null;
  d.prepare('UPDATE feedbacks SET status = ?, reply = COALESCE(?, reply), updated_at = ? WHERE id = ?')
    .run(status, reply ?? null, nowISO(), id);
  bumpRev();
  return getFeedback(id);
}

/** 真删：库内媒体 + 缩略图 + 批注图 + DB 记录。链接引用的外部文件只解除引用、不删源文件。 */
function deleteAsset(id) {
  const d = db();
  const a = getAssetRow(id);
  if (!a) return null;
  const removed = { files: 0, thumbs: 0, feedbacks: 0, linked: false };

  const fbs = d.prepare('SELECT id, snapshot, crops FROM feedbacks WHERE asset_id = ?').all(id);
  for (const f of fbs) {
    if (f.snapshot) { try { fs.rmSync(path.join(DATA, f.snapshot), { force: true }); } catch {} }
    try {
      for (const c of JSON.parse(f.crops || '[]')) {
        if (c.file) try { fs.rmSync(path.join(DATA, c.file), { force: true }); } catch {}
      }
    } catch {}
    removed.feedbacks++;
  }
  d.prepare('DELETE FROM feedbacks WHERE asset_id = ?').run(id);
  d.prepare('DELETE FROM asset_links WHERE src = ? OR dst = ?').run(id, id);
  // 别的图上指向它的“结案连线”要断开（评审本身保留为已处理）
  d.prepare('UPDATE feedbacks SET resolved_by = NULL WHERE resolved_by = ?').run(id);

  try { fs.rmSync(path.join(FEEDBACK_DIR, id), { recursive: true, force: true }); } catch {}

  for (const ext of ['png', 'jpg']) {
    const t = path.join(THUMBS_DIR, `${id}.${ext}`);
    if (fs.existsSync(t)) { try { fs.unlinkSync(t); removed.thumbs++; } catch {} }
  }

  if (a.file.startsWith('assets/')) {
    const p = path.join(DATA, a.file);
    if (fs.existsSync(p)) { try { fs.unlinkSync(p); removed.files++; } catch {} }
  } else {
    removed.linked = true; // 只解除引用，源文件保留
  }

  d.prepare('DELETE FROM assets WHERE id = ?').run(id);
  bumpRev();
  return removed;
}

/** 新版本落地时，把老图上还开着的评审结案并连线到新资产。
 *  ids 为空 = 老图上所有 pending/acked 都算被这一版回应了。 */
function closeReviewsForNewVersion(parentId, newAssetId, ids = null) {
  const d = db();
  const rows = ids && ids.length
    ? ids.map((i) => getFeedback(i)).filter(Boolean)
    : d.prepare(`SELECT * FROM feedbacks WHERE asset_id = ? AND status IN ('pending','acked')`).all(parentId);
  let closed = 0;
  for (const f of rows) {
    if (f.status === 'resolved' || f.status === 'rejected') continue;
    d.prepare(`UPDATE feedbacks SET status = 'resolved', resolved_by = ?, updated_at = ? WHERE id = ?`)
      .run(newAssetId, nowISO(), f.id);
    closed++;
  }
  if (closed) bumpRev();
  return closed;
}

/** 版本连线：上一版 + 后续所有版本 */
function lineage(asset) {
  const d = db();
  const parent = asset && asset.parent_id ? getAssetRow(asset.parent_id) : null;
  const children = asset
    ? d.prepare(`SELECT ${ASSET_COLS} FROM assets a WHERE a.parent_id = ? ORDER BY a.created_at ASC`).all(asset.id)
    : [];
  return { parent, children };
}

/** 某条评审是由哪张新图结案的 */
function resolverOf(fb) {
  if (!fb || !fb.resolved_by) return null;
  return getAssetRow(fb.resolved_by);
}

/** 手动加一条上下文关系（dirname: 拼接/参考/同源…） */
function linkAssets(src, dst, kind = 'related') {
  const d = db();
  if (!getAssetRow(src) || !getAssetRow(dst) || src === dst) return false;
  d.prepare(`INSERT INTO asset_links (src, dst, kind, created_at) VALUES (?,?,?,?)
    ON CONFLICT(src, dst, kind) DO NOTHING`).run(src, dst, kind, nowISO());
  bumpRev();
  return true;
}

function unlinkAssets(src, dst, kind = null) {
  const d = db();
  const r = kind
    ? d.prepare('DELETE FROM asset_links WHERE src = ? AND dst = ? AND kind = ?').run(src, dst, kind)
    : d.prepare('DELETE FROM asset_links WHERE src = ? AND dst = ?').run(src, dst);
  if (r.changes) bumpRev();
  return r.changes;
}

/** 与某张图有上下文关系的所有资产 id（按连线传递闭包，不含自己；已归档不算） */
function relatedIds(assetId) {
  const d = db();
  const alive = new Set(d.prepare(`SELECT id FROM assets WHERE status <> 'archived'`).all().map((r) => r.id));
  if (!alive.has(assetId)) return [];
  const adj = new Map();
  const add = (a, b) => {
    if (!alive.has(a) || !alive.has(b) || a === b) return;
    if (!adj.has(a)) adj.set(a, []);
    if (!adj.has(b)) adj.set(b, []);
    adj.get(a).push(b);
    adj.get(b).push(a);
  };
  for (const r of d.prepare(`SELECT parent_id AS src, id AS dst FROM assets WHERE parent_id IS NOT NULL AND parent_id <> ''`).all()) add(r.src, r.dst);
  for (const r of d.prepare('SELECT src, dst FROM asset_links').all()) add(r.src, r.dst);
  const seen = new Set([assetId]);
  const q = [assetId];
  while (q.length) {
    const u = q.pop();
    for (const v of adj.get(u) || []) if (!seen.has(v)) { seen.add(v); q.push(v); }
  }
  seen.delete(assetId);
  return [...seen];
}

/** 某张图的手动关系线（asset_links）：来源（多对一）和派生物（一对多） */
function linksOf(assetId) {
  const d = db();
  const incoming = d.prepare(`SELECT l.src AS id, l.kind, a.title, a.kind AS asset_kind
    FROM asset_links l JOIN assets a ON a.id = l.src WHERE l.dst = ? ORDER BY l.created_at`).all(assetId);
  const outgoing = d.prepare(`SELECT l.dst AS id, l.kind, a.title, a.kind AS asset_kind
    FROM asset_links l JOIN assets a ON a.id = l.dst WHERE l.src = ? ORDER BY l.created_at`).all(assetId);
  return { incoming, outgoing };
}

/** 关系图数据：节点（全部未归档资产）+ 边（parent_id 版本线 + asset_links） */
function graphData() {
  const d = db();
  const nodes = d.prepare(`SELECT id, title, kind, thumb, parent_id, folder, created_at
    FROM assets WHERE status <> 'archived' ORDER BY created_at ASC`).all();
  const ids = new Set(nodes.map((n) => n.id));
  const edges = [];
  const seen = new Set();
  const push = (src, dst, kind) => {
    if (!src || !dst || src === dst || !ids.has(src) || !ids.has(dst)) return;
    const k = `${src}>${dst}>${kind}`;
    if (seen.has(k)) return;
    seen.add(k);
    edges.push({ src, dst, kind });
  };
  for (const n of nodes) if (n.parent_id) push(n.parent_id, n.id, 'version');
  for (const l of d.prepare('SELECT src, dst, kind FROM asset_links').all()) push(l.src, l.dst, l.kind);
  return { nodes, edges };
}

/** 删一条评审记录（连同它的批注图/局部图），资产本身不动 */
function deleteFeedback(id) {
  const d = db();
  const f = getFeedback(id);
  if (!f) return null;
  const removed = { snapshot: 0, crops: 0 };
  if (f.snapshot) {
    try { fs.rmSync(path.join(DATA, f.snapshot), { force: true }); removed.snapshot++; } catch {}
  }
  try {
    for (const c of JSON.parse(f.crops || '[]')) {
      if (!c.file) continue;
      try { fs.rmSync(path.join(DATA, c.file), { force: true }); removed.crops++; } catch {}
    }
  } catch {}
  d.prepare('DELETE FROM feedbacks WHERE id = ?').run(id);
  // 目录空了就删掉
  try {
    const dir = path.join(FEEDBACK_DIR, f.asset_id);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {}
  bumpRev();
  return removed;
}

function updateAsset(id, patch = {}) {
  const allowed = ['title', 'prompt', 'tags', 'status', 'parent_id', 'folder'];
  const sets = [];
  const args = [];
  for (const k of allowed) {
    if (patch[k] !== undefined) {
      sets.push(`${k} = ?`);
      args.push(k === 'folder' ? normFolder(patch[k]) : patch[k]);
    }
  }
  if (!sets.length) return getAssetRow(id);
  args.push(id);
  db().prepare(`UPDATE assets SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  bumpRev();
  return getAssetRow(id);
}

function pendingFeedback({ assetId = null, limit = 200, statuses = ['pending'] } = {}) {
  const marks = statuses.map(() => '?').join(',');
  const sql = `SELECT f.*, a.title AS asset_title, a.kind AS asset_kind, a.file AS asset_file,
      a.w AS asset_w, a.h AS asset_h, a.prompt AS asset_prompt
    FROM feedbacks f JOIN assets a ON a.id = f.asset_id
    WHERE f.status IN (${marks}) ${assetId ? 'AND f.asset_id = ?' : ''}
    ORDER BY f.created_at ASC LIMIT ?`;
  const args = [...statuses];
  if (assetId) args.push(assetId);
  args.push(limit);
  return db().prepare(sql).all(...args);
}

function stats() {
  const d = db();
  const one = (sql) => d.prepare(sql).get().n;
  return {
    assets: one('SELECT COUNT(*) n FROM assets'),
    pending: one(`SELECT COUNT(*) n FROM feedbacks WHERE status='pending'`),
    feedbacks: one('SELECT COUNT(*) n FROM feedbacks'),
    videos: one(`SELECT COUNT(*) n FROM assets WHERE kind='video'`),
  };
}

function walkFiles(dir, out = [], depth = 0) {
  if (depth > 6) return out;
  let items;
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const it of items) {
    if (it.name.startsWith('.')) continue;
    const p = path.join(dir, it.name);
    if (it.isDirectory()) walkFiles(p, out, depth + 1);
    else if (/\.(png|jpe?g|webp|gif|bmp|avif|mp4|webm|mov|m4v)$/i.test(it.name)) out.push(p);
  }
  return out;
}

  return {
    project: P, id: idName, name, port, prefix: PREFIX, ROOT,
    DATA, WORKSPACE, ASSETS_DIR, FEEDBACK_DIR, THUMBS_DIR, DB_FILE,
    db, normFolder, nowISO, bumpRev, getRev, nextId, kindOf, extFromMime, probe, makeThumb, ensureThumb, resolveAssetPath, createAsset, getAssetRow, listAssets, countAssets, folderStats, folderPaths, getAsset, listFeedback, getFeedback, addFeedback, setFeedbackStatus, deleteAsset, closeReviewsForNewVersion, lineage, resolverOf, linkAssets, unlinkAssets, relatedIds, linksOf, graphData, deleteFeedback, updateAsset, pendingFeedback, stats, walkFiles,
  };
}
