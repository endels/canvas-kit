// projects.mjs — 多项目注册表与项目解析（server / CLI 共用）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(fileURLToPath(import.meta.url)); // .../canvas
export const CONFIG_FILE = path.join(ROOT, 'projects.json');

/** 没有 projects.json 时的单项目（老行为） */
export function legacyProject(env = process.env) {
  return normalizeProject({
    id: 'default',
    name: '画布台',
    port: env.CANVAS_PORT || 8787,
    prefix: env.CANVAS_PREFIX || 'A',
    data: env.CANVAS_DATA || path.join(ROOT, 'data'),
    workspace: env.CANVAS_WORKSPACE || path.dirname(ROOT),
  });
}

export function normalizeProject(p) {
  const workspace = path.resolve(ROOT, p.workspace || path.dirname(ROOT));
  const prefix = String(p.prefix || 'A').trim().toUpperCase().slice(0, 1) || 'A';
  return {
    id: String(p.id || 'default'),
    name: p.name || p.id || '画布台',
    port: Number(p.port || 8787),
    prefix,
    data: path.resolve(ROOT, p.data || path.join(workspace, 'canvas-data')),
    workspace,
  };
}

export function loadRegistry() {
  if (!fs.existsSync(CONFIG_FILE)) {
    return { legacy: true, projects: [legacyProject()] };
  }
  let raw;
  try { raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {
    throw new Error(`projects.json 解析失败: ${e.message}`);
  }
  const list = Array.isArray(raw) ? raw : (raw.projects || []);
  const projects = list.map((p) => normalizeProject(p));
  const ids = new Set();
  const ports = new Set();
  for (const p of projects) {
    if (ids.has(p.id)) throw new Error(`projects.json: 项目 id 重复 "${p.id}"`);
    ids.add(p.id);
    if (!Number.isFinite(p.port) || p.port <= 0) throw new Error(`projects.json: 项目 "${p.id}" 的 port 无效`);
    if (ports.has(p.port)) throw new Error(`projects.json: 端口 ${p.port} 被多个项目占用`);
    ports.add(p.port);
  }
  return { legacy: false, projects };
}

export function saveRegistry(registry) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: registry.projects }, null, 2) + '\n', 'utf8');
}

function normPath(p) {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

function isUnder(child, parent) {
  const c = normPath(child);
  const p = normPath(parent);
  return c === p || c.startsWith(p + path.sep);
}

/**
 * 决定当前命令属于哪个项目：
 *   --project / CANVAS_PROJECT > 向上找 .canvas-project 标记 > 最长 workspace 前缀匹配 > 只有一个项目时就用它
 */
export function resolveProject({ projectId = null, cwd = process.cwd(), env = process.env, registry = null } = {}) {
  const reg = registry || loadRegistry();
  const projects = reg.projects;
  const pick = (id) => projects.find((p) => p.id === id);

  const wanted = projectId || env.CANVAS_PROJECT;
  if (wanted) {
    const p = pick(wanted);
    if (!p) throw new Error(`没有这个项目: ${wanted}（可用: ${projects.map((x) => x.id).join(', ') || '无'}）`);
    return p;
  }

  // .canvas-project 标记文件（内容为项目 id）
  let dir = path.resolve(cwd);
  for (let i = 0; i < 16; i++) {
    const f = path.join(dir, '.canvas-project');
    if (fs.existsSync(f)) {
      const id = fs.readFileSync(f, 'utf8').trim().split(/\s+/)[0];
      const p = pick(id);
      if (p) return p;
      throw new Error(`${f} 指向不存在的项目: ${id}`);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // 最长 workspace 前缀匹配
  const matches = projects
    .filter((p) => isUnder(cwd, p.workspace))
    .sort((a, b) => normPath(b.workspace).length - normPath(a.workspace).length);
  if (matches.length) return matches[0];

  // 老模式（没有 projects.json）保持单项目兜底；一旦多项目注册表存在，就不猜，防止别的会话把资产写错库
  if (projects.length === 1 && reg.legacy) return projects[0];
  throw new Error(
    `无法确定当前属于哪个画布项目（cwd=${cwd}）。请在该项目目录里运行（需 .canvas-project 标记），`
    + `或用 project-add 登记该目录，或加 --project <id>；现有项目: `
    + projects.map((x) => `${x.id}(${x.port})`).join(', '),
  );
}
