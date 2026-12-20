// server.mjs — 画布台本地服务（零依赖）。单进程多项目：每个项目一个端口 + 一个独立数据目录。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createStore, ROOT } from './store.mjs';
import { loadRegistry } from './projects.mjs';

const HOST = '127.0.0.1';
const PUBLIC = path.join(ROOT, 'public');
const MAX_BODY = 512 * 1024 * 1024;

// 托盘模式没有控制台，日志写文件
const LOG_FILE = process.env.CANVAS_LOG || null;
if (LOG_FILE) {
  const stamp = () => `[${new Date().toLocaleString('zh-CN')}] `;
  const write = (s) => { try { fs.appendFileSync(LOG_FILE, stamp() + s + '\n'); } catch { /* 写日志失败不影响服务 */ } };
  console.log = (...a) => write(a.join(' '));
  console.error = (...a) => write('ERROR ' + a.join(' '));
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4',
  '.ico': 'image/x-icon',
};
const mimeOf = (p) => MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';

/** 版本线里只给这些字段，别把整行塞进响应 */
function briefAsset(a) {
  if (!a) return null;
  return {
    id: a.id, title: a.title, kind: a.kind, thumb: a.thumb,
    w: a.w, h: a.h, folder: a.folder, created_at: a.created_at,
  };
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serveFile(req, res, filePath, type, cache) {
  let st;
  try { st = fs.statSync(filePath); } catch { res.writeHead(404); res.end('not found'); return; }
  if (!st.isFile()) { res.writeHead(404); res.end('not found'); return; }
  const mime = type || mimeOf(filePath);
  const cc = cache || 'no-cache';
  const range = req.headers.range;
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
  if (m) {
    let start, end;
    if (m[1] === '') {
      const len = parseInt(m[2], 10);
      start = Math.max(0, st.size - len); end = st.size - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] === '' ? st.size - 1 : Math.min(parseInt(m[2], 10), st.size - 1);
    }
    if (!Number.isFinite(start) || start >= st.size || start < 0) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); res.end(); return;
    }
    res.writeHead(206, {
      'Content-Type': mime, 'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${st.size}`,
      'Accept-Ranges': 'bytes', 'Cache-Control': cc,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    'Content-Type': mime, 'Content-Length': st.size,
    'Accept-Ranges': 'bytes', 'Cache-Control': cc,
  });
  fs.createReadStream(filePath).pipe(res);
}

function parseDataUrl(s) {
  const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(s || '');
  if (!m) return null;
  const mime = m[1] || 'application/octet-stream';
  const buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'binary');
  return { mime, buf };
}

function safeUnder(base, rel) {
  const abs = path.resolve(base, rel);
  const b = path.resolve(base);
  return abs === b || abs.startsWith(b + path.sep) ? abs : null;
}

function writeDataUrl(base, dir, relName, dataUrl) {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return null;
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, relName);
  fs.writeFileSync(p, parsed.buf);
  return path.relative(base, p).split(path.sep).join('/');
}

/* ---------------- WebSocket 帧 ---------------- */
function wsFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

/* ---------------- 单个项目的运行时：独立 store / 端口 / WS / 版本号 / 焦点 ---------------- */
function createRuntime(project) {
  const S = createStore(project);
  const PORT = project.port;
  const wsClients = new Set();
  let lastRev = S.getRev();
  let lastFocus = null;
  let bcastTimer = null;

  function wsSend(client, obj) {
    try {
      client.socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    } catch { wsClients.delete(client); }
  }
  function broadcast(obj) {
    for (const c of [...wsClients]) wsSend(c, obj);
  }
  function flushBroadcast() {
    bcastTimer = null;
    broadcast({ type: 'changed', rev: lastRev });
  }
  function checkRev() {
    let r;
    try { r = S.getRev(); } catch { return; }
    if (r === lastRev) return;
    lastRev = r;
    if (bcastTimer) clearTimeout(bcastTimer);
    bcastTimer = setTimeout(flushBroadcast, 500);
  }
  function insideAllowed(abs) {
    for (const base of [S.WORKSPACE, S.DATA]) {
      const b = path.resolve(base);
      const a = path.resolve(abs);
      if (a === b || a.startsWith(b + path.sep)) return true;
    }
    return false;
  }
  function wsOnData(client, chunk) {
    client.buf = client.buf ? Buffer.concat([client.buf, chunk]) : chunk;
    for (;;) {
      const b = client.buf;
      if (b.length < 2) return;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(b.readBigUInt64BE(2)); off = 10;
      }
      let mask = null;
      if (masked) {
        if (b.length < off + 4) return;
        mask = b.subarray(off, off + 4); off += 4;
      }
      if (b.length < off + len) return;
      let payload = b.subarray(off, off + len);
      if (mask) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      client.buf = b.subarray(off + len);
      if (opcode === 0x8) { try { client.socket.end(); } catch {} wsClients.delete(client); return; }
      if (opcode === 0x9) { try { client.socket.write(wsFrame(0xA, payload)); } catch {} continue; }
    }
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://${HOST}`);
    const p = decodeURIComponent(u.pathname);
    try {
      // ---------- 静态页面 ----------
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        serveFile(req, res, path.join(PUBLIC, 'index.html'), MIME['.html']); return;
      }
      if (req.method === 'GET' && (p === '/app.js' || p === '/style.css')) {
        serveFile(req, res, path.join(PUBLIC, p.slice(1))); return;
      }
      if (p === '/favicon.ico') { res.writeHead(204); res.end(); return; }

      // ---------- 媒体 ----------
      if (req.method === 'GET' && p.startsWith('/media/')) {
        const id = p.slice('/media/'.length);
        const a = S.getAssetRow(id);
        if (!a) { res.writeHead(404); res.end('no asset'); return; }
        const abs = S.resolveAssetPath(a.file);
        if (!insideAllowed(abs)) { res.writeHead(403); res.end('forbidden'); return; }
        serveFile(req, res, abs); return;
      }
      if (req.method === 'GET' && p.startsWith('/thumb/')) {
        const id = p.slice('/thumb/'.length);
        const a = S.getAssetRow(id);
        if (!a) { res.writeHead(404); res.end('no asset'); return; }
        const rel = S.ensureThumb(a);
        if (!rel) { res.writeHead(404); res.end('no thumb'); return; }
        serveFile(req, res, path.join(S.DATA, rel), mimeOf(rel), 'public, max-age=31536000, immutable');
        return;
      }
      if (req.method === 'GET' && p.startsWith('/data/')) {
        const abs = safeUnder(S.DATA, p.slice('/data/'.length));
        if (!abs) { res.writeHead(403); res.end('forbidden'); return; }
        serveFile(req, res, abs); return;
      }

      // ---------- API ----------
      if (p === '/api/bootstrap' && req.method === 'GET') {
        const q = u.searchParams.get('q') || '';
        const filter = u.searchParams.get('filter') || 'all';
        const folder = u.searchParams.get('folder') || '';
        json(res, 200, {
          assets: S.listAssets({ q, filter, folder }),
          total: S.countAssets({ q, filter, folder }),
          folders: S.folderStats(),
          folderPaths: S.folderPaths(),
          stats: S.stats(),
          rev: S.getRev(),
          project: { id: S.id, name: S.name, port: PORT },
          server: { port: PORT, workspace: S.WORKSPACE, data: S.DATA },
        });
        return;
      }

      if (p === '/api/assets' && req.method === 'GET') {
        json(res, 200, {
          assets: S.listAssets({
            q: u.searchParams.get('q') || '',
            filter: u.searchParams.get('filter') || 'all',
            status: u.searchParams.get('status') || '',
            folder: u.searchParams.get('folder') || '',
            limit: Number(u.searchParams.get('limit') || 300),
            offset: Number(u.searchParams.get('offset') || 0),
          }),
        });
        return;
      }

      if (p === '/api/assets' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const parsed = parseDataUrl(body.dataUrl);
        if (!parsed) { json(res, 400, { error: '缺少 dataUrl' }); return; }
        const asset = S.createAsset({
          buffer: parsed.buf, mime: parsed.mime, ext: S.extFromMime(parsed.mime, body.name),
          title: body.title || body.name || null, prompt: body.prompt || null,
          source: body.source || 'clipboard', session: body.session || null,
          parentId: body.parentId || null, folder: body.folder || null, tags: body.tags || null, meta: body.meta || null,
        });
        json(res, 200, { asset }); return;
      }

      // 大文件直传（原始二进制）
      if (p === '/api/upload' && req.method === 'POST') {
        const buf = await readBody(req);
        const name = decodeURIComponent(req.headers['x-filename'] || 'upload');
        const ext = S.extFromMime(req.headers['content-type'] || '', name);
        const asset = S.createAsset({
          buffer: buf, mime: req.headers['content-type'] || '', ext,
          title: req.headers['x-title'] ? decodeURIComponent(req.headers['x-title']) : name,
          prompt: req.headers['x-prompt'] ? decodeURIComponent(req.headers['x-prompt']) : null,
          source: req.headers['x-source'] || 'user',
          parentId: req.headers['x-parent'] || null,
          folder: req.headers['x-folder'] ? decodeURIComponent(req.headers['x-folder']) : null,
        });
        json(res, 200, { asset }); return;
      }

      if (p.startsWith('/api/assets/') && req.method === 'GET') {
        const id = p.slice('/api/assets/'.length);
        const asset = S.getAsset(id);
        if (!asset) { json(res, 404, { error: '没有这个资产' }); return; }
        const { parent, children } = S.lineage(asset);
        const feedbacks = S.listFeedback(id).map((f) => ({ ...f, resolver: briefAsset(S.resolverOf(f)) }));
        const relIds = S.relatedIds(id);
        const links = S.linksOf(id);
        json(res, 200, {
          asset,
          feedbacks,
          parent: briefAsset(parent),
          children: children.map(briefAsset),
          linksIn: links.incoming,
          linksOut: links.outgoing,
          related: { count: relIds.length, ids: relIds },
        });
        return;
      }

      if (p.startsWith('/api/assets/') && req.method === 'PATCH') {
        const id = p.slice('/api/assets/'.length);
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const asset = S.updateAsset(id, body);
        if (!asset) { json(res, 404, { error: '没有这个资产' }); return; }
        json(res, 200, { asset }); return;
      }

      if (p.startsWith('/api/assets/') && req.method === 'DELETE') {
        const id = p.slice('/api/assets/'.length);
        const removed = S.deleteAsset(id);
        if (!removed) { json(res, 404, { error: '没有这个资产' }); return; }
        json(res, 200, { ok: true, removed }); return;
      }

      // 提交批注
      if (p === '/api/feedback' && req.method === 'POST') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!b.assetId) { json(res, 400, { error: '缺少 assetId' }); return; }
        const asset = S.getAsset(b.assetId);
        if (!asset) { json(res, 404, { error: '没有这个资产' }); return; }

        const fid = S.nextId('F');
        const dir = path.join(S.FEEDBACK_DIR, b.assetId);
        fs.mkdirSync(dir, { recursive: true });

        const snapshot = b.snapshot ? writeDataUrl(S.DATA, dir, `${fid}.png`, b.snapshot) : null;
        const crops = [];
        for (let i = 0; i < (b.crops || []).length; i++) {
          const c = b.crops[i];
          const file = writeDataUrl(S.DATA, dir, `${fid}-c${i + 1}.png`, c.dataUrl);
          if (file) crops.push({ bbox: c.bbox, file });
        }

        const fb = S.addFeedback({
          id: fid, assetId: b.assetId, kind: b.kind === 'note' ? 'note' : 'instruction',
          body: b.body || null, shapes: b.shapes || [], snapshot, crops,
          timecode: b.timecode ?? null, w: b.w ?? asset.w, h: b.h ?? asset.h,
        });
        if (asset.status === 'draft') S.updateAsset(b.assetId, { status: 'review' });

        json(res, 200, {
          feedback: fb,
          asset: S.getAsset(b.assetId),
          summary: `【画布】${b.assetId}「${asset.title || '未命名'}」新增批注 ${fid}`,
        });
        return;
      }

      if (p.startsWith('/api/feedback/') && req.method === 'POST') {
        const rest = p.slice('/api/feedback/'.length);
        const m = /^([^/]+)\/status$/.exec(rest);
        if (!m) { json(res, 404, { error: 'no route' }); return; }
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const fb = S.setFeedbackStatus(m[1], b.status || 'acked', b.reply || null);
        if (!fb) { json(res, 404, { error: '没有这条批注' }); return; }
        json(res, 200, { feedback: fb }); return;
      }

      if (p === '/api/pending' && req.method === 'GET') {
        json(res, 200, { items: S.pendingFeedback({}), stats: S.stats() }); return;
      }

      if (p === '/api/graph' && req.method === 'GET') {
        json(res, 200, S.graphData()); return;
      }

      // AI 助手把页面焦点切到某张图（只影响本项目端口上的页面）
      if (p === '/api/focus' && req.method === 'POST') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const a = b.assetId ? S.getAsset(b.assetId) : null;
        if (!a) { json(res, 404, { error: '没有这个资产' }); return; }
        lastFocus = a.id;
        broadcast({ type: 'focus', assetId: a.id, by: 'ai' });
        json(res, 200, { ok: true, assetId: a.id, clients: wsClients.size }); return;
      }

      // CLI 写完库后戳一下，服务端立即比对版本号并广播（不用等轮询）
      if (p === '/api/notify' && req.method === 'POST') {
        checkRev();
        json(res, 200, { ok: true, rev: lastRev, clients: wsClients.size }); return;
      }

      if (p === '/api/exit' && req.method === 'POST') {
        json(res, 200, { ok: true });
        setTimeout(() => { try { server.close(); } catch {} process.exit(0); }, 150);
        return;
      }

      json(res, 404, { error: 'not found' });
    } catch (err) {
      json(res, 500, { error: String(err && err.message ? err.message : err) });
    }
  });

  server.on('upgrade', (req, socket) => {
    if (!String(req.url || '').startsWith('/ws')) { socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.setNoDelay(true);
    const client = { socket, buf: null };
    wsClients.add(client);
    wsSend(client, { type: 'hello', rev: S.getRev(), focus: lastFocus });
    socket.on('data', (c) => wsOnData(client, c));
    socket.on('close', () => wsClients.delete(client));
    socket.on('error', () => wsClients.delete(client));
  });

  const timer = setInterval(checkRev, 1200);
  timer.unref();
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`[${S.id}] 端口 ${PORT} 被占用，这个项目没起来；改 projects.json 里的 port 后重启服务`);
    } else {
      console.error(`[${S.id}] 服务错误: ${e.message}`);
    }
  });

  return { project, S, server, timer, checkRev };
}

/** 后台补齐缺失的缩略图（每张让出一次事件循环，不堵请求） */
function warmThumbs(S) {
  let rows;
  try {
    rows = S.db().prepare('SELECT id, file, kind, thumb FROM assets').all();
  } catch { return; }
  let i = 0, n = 0;
  const step = () => {
    while (i < rows.length) {
      const r = rows[i++];
      if (r.thumb) {
        try { if (fs.existsSync(path.join(S.DATA, r.thumb))) continue; } catch {}
      }
      try { if (S.ensureThumb(r)) n++; } catch {}
      setTimeout(step, 25);
      return;
    }
    if (n) console.log(`[${S.id}] 缩略图补齐 ${n} 张`);
  };
  step();
}

/* ---------------- 启动所有项目 ---------------- */
process.title = '画布台 (Canvas)';
let registry;
try {
  registry = loadRegistry();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
if (!registry.projects.length) {
  console.error('projects.json 里没有项目');
  process.exit(1);
}
if (registry.legacy) {
  console.log('没有 projects.json，按单项目（老行为）启动');
}
for (const project of registry.projects) {
  let rt;
  try {
    rt = createRuntime(project);
  } catch (e) {
    console.error(`[${project.id}] 初始化失败: ${e.message}`);
    continue;
  }
  rt.server.listen(project.port, HOST, () => {
    console.log('─'.repeat(56));
    console.log(` ${rt.S.name} 已启动  http://${HOST}:${project.port}  [项目 ${project.id}]`);
    console.log(` 工作区: ${rt.S.WORKSPACE}`);
    console.log(` 数据:   ${rt.S.DATA}`);
    console.log(' 退出：托盘图标右键 → 退出（或页面右上角「退出」会停掉所有项目）');
    console.log('─'.repeat(56));
    setTimeout(() => warmThumbs(rt.S), 600);
  });
}
