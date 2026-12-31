/**
 * 记忆层（A38）—— 四层记忆的最小可用实现。
 *
 * ## 为什么需要这一层
 *
 * 会话是持久的，但「用户的偏好 / 项目规范 / 踩过的坑」每次都要重新交代。
 * 解法是把记忆分成四层，且**记忆是结构化 Markdown，不是嵌入向量** ——
 * 人能读、能改、能审。
 *
 * ## 四层在本仓库的落点
 *
 * | 层 | 落点 | 容量策略 |
 * |---|---|---|
 * | L1 核心记忆 `MEMORY.md` | `data/memory/MEMORY.md` | ≤800 token，会话启动时冻结注入 |
 * | L2 用户画像 `USER.md` | `data/memory/USER.md` | ≈500 token，同上 |
 * | L3 技能记忆 `skills/` | `data/memory/skills/*.md` | 不限量，A39 自动沉淀，索引进 FTS5 |
 * | L4 长期存储 | `memory_fts`（SQLite FTS5） | 语义检索 + 全文检索，按需召回 |
 *
 * ## 两个必须说清的边界
 *
 * 1. **只注入我们自己的装配链路**（`sdk` 适配器与 `http` 模型直连）。
 *    CLI / ACP 类 agent 的系统提示是它们自己的 harness 拼的，我们塞不进去；
 *    硬塞只会得到「改了人家的 prompt」。这一条在 UI 上如实标注。
 * 2. **token 估算是粗粒度**（没有真的分词器）。用「CJK 字符≈1 token、
 *    其他≈4 字符 1 token」的加权公式 —— 它的作用只是**给编辑框一个刻度**，
 *    让用户知道「快到顶了」，不是给模型做精确计费。
 */

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import db from './db';
import { dataDirPath } from './db';
import { releaseMilestones, scopeCore } from './memstore/fields.js';
import { projectKey } from './project-key.js';

export const MEMORY_DIR = path.join(dataDirPath, 'memory');
export const CORE_MEMORY_PATH = path.join(MEMORY_DIR, 'MEMORY.md');
export const USER_PROFILE_PATH = path.join(MEMORY_DIR, 'USER.md');
export const SKILLS_DIR = path.join(MEMORY_DIR, 'skills');

/**
 * A98：项目记忆的根目录。每个项目一个子目录，目录名是 `projectKey(cwd)`。
 *
 * ## 分层口径（这轮改动的核心）
 *
 * | 层 | 位置 | 是否随项目变 |
 * |---|---|---|
 * | 核心记忆 MEMORY.md | 全局一份 + 每个项目一份 | 是（两层都注入） |
 * | 用户画像 USER.md | **只有全局一份** | 否 |
 * | 技能 skills/ | 全局一份 + 每个项目一份 | 是 |
 *
 * 用户画像刻意**不分区**：它描述的是「这个人」（语言偏好、沟通习惯、
 * 通用禁忌），不随仓库变化。给每个项目复制一份画像，只会让用户在
 * 三个项目里维护三份互相矛盾的自我描述。
 *
 * ## 为什么项目记忆是「按需创建」
 *
 * 全局 MEMORY.md 在 ensureDirs 里就写好模板了；项目记忆不一样 ——
 * 读的时候**不创建**文件，只有真正写入时才建目录。否则用户每打开一个
 * 新项目就会多出一个空模板文件，注入时还要为它浪费一段「本项目暂无
 * 记忆」的废话。
 */
export const PROJECTS_DIR = path.join(MEMORY_DIR, 'projects');

/** 一个项目的记忆目录三件套。`key` 同时用作 FTS 的 scope 值。 */
export interface ProjectScope {
  key: string;
  dir: string;
  corePath: string;
  skillsDir: string;
}

/**
 * 把 cwd 解析成项目记忆作用域。空 cwd / 无法归一化的路径 → null（= 全局层）。
 *
 * 注意这里**不碰文件系统**：即使目录还不存在也照样返回路径，
 * 由调用方决定是读（不存在就当作空）还是写（写时创建）。
 */
export function projectScope(cwd: string | null | undefined): ProjectScope | null {
  const raw = typeof cwd === 'string' ? cwd.trim() : '';
  if (!raw) return null;
  const key = projectKey(raw);
  if (!key) return null;
  const dir = path.join(PROJECTS_DIR, key);
  return {
    key,
    dir,
    corePath: path.join(dir, 'MEMORY.md'),
    skillsDir: path.join(dir, 'skills'),
  };
}

/** 列出磁盘上所有已存在的项目记忆目录（用于重建索引） */
export function listProjectScopes(): ProjectScope[] {
  try {
    if (!fs.existsSync(PROJECTS_DIR)) return [];
    return fs
      .readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => {
        const dir = path.join(PROJECTS_DIR, d.name);
        return {
          key: d.name,
          dir,
          corePath: path.join(dir, 'MEMORY.md'),
          skillsDir: path.join(dir, 'skills'),
        };
      });
  } catch {
    return [];
  }
}

/** L1 预算（token）。Hermes 也是 800，超过就说明把「日记」写进核心记忆了。 */
export const CORE_MEMORY_BUDGET = 800;
/** L2 预算（token）。画像要短，长了就等于没画像。 */
export const USER_PROFILE_BUDGET = 500;

const FTS_TABLE = 'memory_fts';

/**
 * CJK 连续段：表意文字 + 中文标点 + 日文假名。
 * （标点也算进来，是为了让「连接池。」这类带尾缀的句子整段被切碎重组。）
 */
const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff\uff00-\uffef\u3040-\u30ff]+/g;

/**
 * 把 CJK 连续段切成「单字 + 相邻双字」再交给 FTS5。
 *
 * ## 为什么必须自己切（这坑值一条注释）
 *
 * SQLite 的 `unicode61` 分词器（3.51.2 实测）**不把表意文字当 token 字符**：
 * 直接索引「连接池」会得到零个 token，整段中文在索引里等于不存在 ——
 * 实测连单字「周」都检索不到，而同样的 `Postgres` 一查就中。
 * 这是分词器的字符分类决定的，换 `tokenize=` 选项绕不过去。
 * 所以在写入与查询两侧都先过这个函数：单字保证「周」能中，双字保证
 * 「周报」这个完整词能中（且不会把「周」和「报」强行变成同义词）。
 */
function cjkGrams(text: string): string {
  return text.replace(CJK_RUN_RE, run => {
    const grams: string[] = [...run];
    for (let i = 0; i + 1 < run.length; i += 1) grams.push(run.slice(i, i + 2));
    return grams.join(' ');
  });
}

// ── 目录与默认文件 ────────────────────────────────────────────────────────

const LEGACY_CORE = [
  '# 核心记忆',
  '',
  '写跨会话必须知道的事实：项目规范、环境约定、长期在做的任务。',
  '每行一条，控制在 800 token 内 —— 超长会被截断，优先级从上到下。',
  '',
].join('\n');

// Recognize the exact untouched template from earlier releases without editing user files.
const LEGACY_USER = [
  '# 用户画像',
  '',
  '- 技术栈偏好：',
  '- 沟通风格：（简洁 / 详细）',
  '- 长期目标：',
  '',
].join('\n');

function ensureDirs(): void {
  if (!fs.existsSync(MEMORY_DIR)) fs.mkdirSync(MEMORY_DIR, { recursive: true });
  if (!fs.existsSync(SKILLS_DIR)) fs.mkdirSync(SKILLS_DIR, { recursive: true });
  if (!fs.existsSync(CORE_MEMORY_PATH)) fs.writeFileSync(CORE_MEMORY_PATH, '', 'utf8');
  if (!fs.existsSync(USER_PROFILE_PATH)) fs.writeFileSync(USER_PROFILE_PATH, '', 'utf8');
}

// ── L4：FTS5 全文检索 ─────────────────────────────────────────────────────

function ensureSchema(): void {
  // FTS5 是 Node 22 `node:sqlite` 编译进来的（实测可建表）。
  // 用**独立表**而不是 external content：删除一行就是 `DELETE ... WHERE key=?`，
  // 不需要维护影子表，对一个记忆索引来说是更划算的复杂度。
  //
  // 列的排布是为了同时满足「可读」与「可检索中文」：
  //   2 title    原文      —— SELECT 出来直接给人看
  //   3 title_grams 切碎    —— 让标题里的中文可被检索
  //   4 body     切碎       —— 检索用
  //   5 raw      原文       —— snippet() 取第 6 列，摘要才是人话
  //   6 scope    作用域     —— '' = 全局；项目键 = 某个项目（A98）
  // 见 cjkGrams 的注释：unicode61 不索引表意文字，所以中文必须切碎了才存在。
  //
  // ⚠️ scope 必须加在**最后一列**：`snippet(FTS_TABLE, 5, ...)` 按列下标
  // 取 raw，插在中间会让摘要变成一串切碎的字。
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS ${FTS_TABLE}
    USING fts5(kind, key, title, title_grams, body, raw, scope, tokenize='unicode61');
  `);
  // A38 内部结构从 4 列改成 6 列时留下的旧表：直接重建。
  // A98 又加了 scope（6 → 7），同样重建。
  // 记忆文件是唯一事实来源，索引随时可再生，所以这里可以放心删。
  const cols = db.prepare(`PRAGMA table_info(${FTS_TABLE})`).all() as unknown as Array<{ name: string }>;
  if (cols.length && cols.length !== 7) {
    db.exec(`DROP TABLE ${FTS_TABLE}`);
    ensureSchema();
  }
}

/**
 * 把一份文档写进全文索引。同 key 先删后插，保证「一次写入一条」。
 *
 * `scope` 为空串表示全局；项目文档传项目键。key 本身也必须带作用域前缀
 * （见 `coreKey` / `skillKey`），因为「同 key 先删后插」是按 key 匹配的 ——
 * 两个项目都叫 `core` 的话，后写的会删掉先写的。
 */
export function indexMemory(
  kind: string,
  key: string,
  title: string,
  body: string,
  scope = ''
): void {
  ensureSchema();
  db.prepare(`DELETE FROM ${FTS_TABLE} WHERE key = ?`).run(key);
  // 原文进 title / raw（给人看），切碎版进 title_grams / body（给检索）。
  db.prepare(
    `INSERT INTO ${FTS_TABLE} (kind, key, title, title_grams, body, raw, scope)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(kind, key, title, cjkGrams(title), cjkGrams(body), body, scope);
}

/** 索引键：全局保持历史写法不变，项目加 `p:<key>:` 前缀 */
function coreKey(scope: ProjectScope | null): string {
  return scope ? `p:${scope.key}:core` : 'core:MEMORY.md';
}
function userKey(): string {
  return 'user:USER.md';
}
function skillKey(name: string, scope: ProjectScope | null): string {
  return scope ? `p:${scope.key}:skill:${name}` : `skill:${name}`;
}

export function deleteMemory(key: string): number {
  ensureSchema();
  const r = db.prepare(`DELETE FROM ${FTS_TABLE} WHERE key = ?`).run(key);
  return Number(r.changes ?? 0);
}

export interface MemoryHit {
  key: string;
  kind: string;
  title: string;
  snippet: string;
  /** '' = 全局；项目键 = 某个项目的记忆。前端据此打标签 */
  scope: string;
}

/**
 * 全文检索。查询词先做 FTS5 语法转义，再按「OR」拼接 ——
 * 直接透传用户输入会让 `"` / `-` / `NEAR` 变成语法错误，
 * 检索框输入一个减号就白屏（这是 FTS5 的经典坑）。
 *
 * 传 `cwd` 时，结果 = 全局文档 + 该项目的文档；**不传则只搜全局**。
 * 这个默认值是刻意的：设置页的检索框没有「当前项目」的概念，
 * 让它把别人的项目记忆也搜出来会让人以为记忆串了。
 */
export function searchMemory(query: string, limit = 10, cwd?: string | null, includeSkills = true): MemoryHit[] {
  ensureSchema();
  const terms = String(query)
    .split(/\s+/)
    .map(t => t.replace(/[^\p{L}\p{N}_]/gu, ''))
    .filter(Boolean)
    .slice(0, 8);
  if (!terms.length) return [];
  // 查询侧同样切词，否则「周报」在索引里是 `周 周报 报` 三个 token，
  // 而查询只有一个 `周报`，匹配不上（写入与查询必须用同一套切分）。
  const match = terms
    .map(t => cjkGrams(t).split(/\s+/).filter(Boolean).map(g => `"${g}"`).join(' '))
    .filter(Boolean)
    .join(' OR ');
  // node:sqlite 把行推断成 `Record<string, SQLOutputValue>`，
  // 这里 `as unknown as` 是**必须的**双重断言（直接断言会被 TS 以
  // 「类型不充分重叠」拒绝）。snippet 的长度由 FTS5 的第 6 个参数控制。
  // snippet 取第 6 列（raw，原文），不是切碎列 ——
  // 否则摘要会是一串「…周… …报…」，人读不了。
  const scope = projectScope(cwd);
  const where = scope
    ? `${FTS_TABLE} MATCH ? AND (scope = '' OR scope = ?)`
    : `${FTS_TABLE} MATCH ? AND scope = ''`;
  const kindFilter = includeSkills ? '' : " AND kind <> 'skill'";
  const params: Array<string | number> = scope ? [match, scope.key, limit] : [match, limit];
  const rows = db
    .prepare(
      `SELECT key, kind, title, scope, snippet(${FTS_TABLE}, 5, '…', '…', '…', 14) AS snippet
       FROM ${FTS_TABLE} WHERE ${where}${kindFilter} ORDER BY rank LIMIT ?`
    )
    .all(...params) as unknown as MemoryHit[];
  return rows;
}

/** 全量重建索引（全局 + 所有项目）。启动时与保存后调用。 */
export function reindexMemory(): { core: number; user: number; skills: number; projects: number } {
  ensureDirs();
  // ⚠️ 必须先建表再全删：全新环境里 memory_fts 还不存在，
  // 而 `DELETE FROM` 不像 CREATE VIRTUAL TABLE 有 IF NOT EXISTS 兜底。
  ensureSchema();
  db.prepare(`DELETE FROM ${FTS_TABLE}`).run();

  // ── 全局层 ──
  let skills = 0;
  for (const f of readSkillsFrom(SKILLS_DIR, 'global')) {
    indexMemory('skill', skillKey(f.name, null), f.name, f.body);
    skills += 1;
  }
  indexMemory('core', coreKey(null), '核心记忆', readCoreMemory());
  indexMemory('user', userKey(), '用户画像', readUserProfile());

  // ── 项目层 ──
  // 只遍历磁盘上**真实存在**的项目目录：项目行删了但记忆文件还在的情况
  // 也会被索引到，这是对的 —— 记忆文件是事实来源，索引跟着文件走。
  let projects = 0;
  for (const scope of listProjectScopes()) {
    const body = fs.existsSync(scope.corePath) ? fs.readFileSync(scope.corePath, 'utf8') : '';
    if (body.trim()) {
      indexMemory('core', coreKey(scope), `项目记忆：${scope.key}`, body, scope.key);
      projects += 1;
    }
    for (const f of readSkillsFrom(scope.skillsDir, 'project')) {
      indexMemory('skill', skillKey(f.name, scope), f.name, f.body, scope.key);
      skills += 1;
    }
  }

  return { core: 1, user: 1, skills, projects };
}

// ── L1 / L2 / L3 读写 ─────────────────────────────────────────────────────

/**
 * 读核心记忆。传 `cwd` 读该项目的记忆，不传读全局层。
 *
 * 项目记忆**不存在时返回空串**，而不是创建一份模板 —— 见 PROJECTS_DIR
 * 的注释：读操作不该在磁盘上留下痕迹，否则每打开一个项目就多一个空文件。
 */
export function readCoreMemory(cwd?: string | null): string {
  const scope = projectScope(cwd);
  if (scope) {
    try {
      return fs.readFileSync(scope.corePath, 'utf8');
    } catch {
      return '';
    }
  }
  ensureDirs();
  const text = fs.readFileSync(CORE_MEMORY_PATH, 'utf8');
  return text.replace(/\r\n/g, '\n').trim() === LEGACY_CORE.trim() ? '' : text;
}

/** 用户画像只有全局一份：它描述「这个人」，不随仓库变。 */
export function readUserProfile(): string {
  ensureDirs();
  const text = fs.readFileSync(USER_PROFILE_PATH, 'utf8');
  return text.replace(/\r\n/g, '\n').trim() === LEGACY_USER.trim() ? '' : text;
}

interface WriteResult {
  ok: boolean;
  tokens: number;
  budget: number;
  /** 超预算时给出的事实：写入成功了，但注入时会被截断。 */
  overBudget: boolean;
}

function writeFile(target: string, text: string, budget: number): WriteResult {
  const tokens = estimateTokens(text);
  // 注意：**超预算也照样写盘**。截断只发生在「注入」那一刻 ——
  // 在保存时就砍内容，用户会在编辑框里丢失自己刚写的后半段，
  // 而这种丢失是静默的（Hermes 也是「冻结快照注入」而非保存时截断）。
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, 'utf8');
  return { ok: true, tokens, budget, overBudget: tokens > budget };
}

/**
 * 写核心记忆。传 `cwd` 写项目层（目录按需创建），不传写全局层。
 *
 * 项目层与全局层共用同一个预算常量：项目记忆是该项目的「必须知道的事」，
 * 和全局记忆是同一性质的内容，只是作用域更窄，没有理由给更大的额度。
 */
export function writeCoreMemory(text: string, cwd?: string | null, expectedRevision?: string) {
  const scope = projectScope(cwd);
  if (cwd?.trim() && !scope) throw new Error('无法识别项目目录。');
  const key = coreKey(scope);
  ensureRevisions();
  db.exec('SAVEPOINT save_core_memory');
  try {
    // Reserve a database writer before comparing. Include a digest for edits
    // made directly to MEMORY.md outside the application.
    db.prepare('INSERT OR IGNORE INTO core_revisions (scope, seq) VALUES (?, 0)').run(key);
    const current = readCoreSnapshot(cwd);
    if (expectedRevision !== undefined && expectedRevision !== current.revision && text !== current.core) {
      throw new MemoryConflict();
    }
    if (text !== current.core) {
      db.prepare('UPDATE core_revisions SET seq = seq + 1, updated_at = ? WHERE scope = ?')
        .run(new Date().toISOString(), key);
    }
    const written = persistCore(text, cwd);
    memoryContextCache.clear();
    const { revision, updatedAt } = readCoreSnapshot(cwd);
    if (scope && text !== current.core) updateMilestone(key, current, text, revision);
    db.exec('RELEASE save_core_memory');
    return { ...written, revision, updatedAt };
  } catch (err) {
    db.exec('ROLLBACK TO save_core_memory; RELEASE save_core_memory');
    throw err;
  }
}

export class MemoryConflict extends Error {
  constructor() { super('记忆已在别处更新。请先复制草稿，重新打开后核对最新版再保存。'); }
}

// Keep generations, never copies of deleted or superseded text. A to B and
// back to A must invalidate stale drafts as well.
function ensureRevisions() {
  db.exec('CREATE TABLE IF NOT EXISTS core_revisions (scope TEXT PRIMARY KEY, seq INTEGER NOT NULL, updated_at TEXT)');
  db.exec('CREATE TABLE IF NOT EXISTS core_milestones (scope TEXT PRIMARY KEY, revision TEXT NOT NULL, first_hash TEXT NOT NULL)');
}

function milestoneHash(key: string, value: string) {
  return createHash('sha256').update(key).update('\0').update(value).digest('hex');
}

// Keep only a fingerprint. Removing the milestone, changing its date or editing
// MEMORY.md outside Clab breaks the link. Never replay an earlier draft.
function updateMilestone(key: string, current: { revision: string; core: string }, text: string, revision: string) {
  const prior = db.prepare('SELECT first_hash FROM core_milestones WHERE scope=? AND revision=?').get(key, current.revision);
  const next = releaseMilestones(text);
  const previous = releaseMilestones(current.core);
  const hash = previous.first && !previous.ambiguous ? milestoneHash(key, previous.first) : prior?.first_hash;
  const first = next.first ?? [...next.headings].find(id => milestoneHash(key, id) === hash);
  if (first && !next.ambiguous) {
    db.prepare('INSERT OR REPLACE INTO core_milestones(scope,revision,first_hash) VALUES (?,?,?)')
      .run(key, revision, milestoneHash(key, first));
  } else {
    db.prepare('DELETE FROM core_milestones WHERE scope=?').run(key);
  }
}

function projectContext(cwd: string) {
  const { core, revision } = readCoreSnapshot(cwd);
  const scoped = truncateToBudget(core, CORE_MEMORY_BUDGET);
  const key = coreKey(projectScope(cwd));
  const saved = db.prepare('SELECT first_hash FROM core_milestones WHERE scope=? AND revision=?').get(key, revision);
  if (!saved || scoped.truncated) return scoped;
  const { first, headings, ambiguous } = releaseMilestones(scoped.text);
  if (first || ambiguous) return scoped;
  const milestone = [...headings].find(id => milestoneHash(key, id) === saved.first_hash);
  if (!milestone) return scoped;
  const text = scoped.text + '\n\n项目进度沿革（历史记录）：首批记录的版本为 ' + milestone + '。';
  return estimateTokens(text) <= CORE_MEMORY_BUDGET ? { text, truncated: false } : scoped;
}

export function readCoreSnapshot(cwd?: string | null) {
  ensureRevisions();
  const key = coreKey(projectScope(cwd));
  const row = db.prepare('SELECT seq, updated_at FROM core_revisions WHERE scope = ?').get(key);
  const core = readCoreMemory(cwd);
  const digest = createHash('sha256').update(key).update('\0').update(core).digest('hex');
  return { core, revision: String(row?.seq ?? 0) + '-' + digest, updatedAt: row?.updated_at ?? null };
}

function persistCore(text: string, cwd?: string | null): WriteResult {
  const scope = projectScope(cwd);
  if (scope) {
    const r = writeFile(scope.corePath, text, CORE_MEMORY_BUDGET);
    // 空内容不建索引：否则检索会命中一条「空记忆」，点开什么都没有
    if (text.trim()) {
      indexMemory('core', coreKey(scope), `项目记忆：${scope.key}`, text, scope.key);
    } else {
      deleteMemory(coreKey(scope));
    }
    return r;
  }
  ensureDirs();
  const r = writeFile(CORE_MEMORY_PATH, text, CORE_MEMORY_BUDGET);
  indexMemory('core', coreKey(null), '核心记忆', readCoreMemory());
  return r;
}

export function writeUserProfile(text: string): WriteResult {
  ensureDirs();
  const r = writeFile(USER_PROFILE_PATH, text, USER_PROFILE_BUDGET);
  indexMemory('user', userKey(), '用户画像', readUserProfile());
  return r;
}

export interface SkillFile {
  name: string;
  title: string;
  body: string;
  tokens: number;
  /** A98：技能属于全局还是某个项目。同名技能可以两层各有一份。 */
  scope?: 'global' | 'project';
}

function readSkillsFrom(dir: string, scope: 'global' | 'project'): SkillFile[] {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter(f => f.endsWith('.md'))
      .map(f => {
        const body = fs.readFileSync(path.join(dir, f), 'utf8');
        return {
          name: f.replace(/\.md$/, ''),
          title: firstHeading(body) || f,
          body,
          tokens: estimateTokens(body),
          scope,
        };
      });
  } catch {
    return [];
  }
}

/**
 * 列技能。传 `cwd` 时返回「全局 + 该项目」两份并带 `scope` 标记；
 * 不传则只有全局。同名时**项目层的排在前面** —— 用户在当前项目里
 * 看到的第一条应该是这个项目自己的约定。
 */
export function listSkills(cwd?: string | null): SkillFile[] {
  ensureDirs();
  const global = readSkillsFrom(SKILLS_DIR, 'global');
  const scope = projectScope(cwd);
  if (!scope) return global.sort((a, b) => a.name.localeCompare(b.name));
  const project = readSkillsFrom(scope.skillsDir, 'project');
  const projectNames = new Set(project.map(s => s.name));
  // 项目层优先，且全局里被项目覆盖的同名项不再重复出现
  return [...project.sort((a, b) => a.name.localeCompare(b.name)), ...global.filter(g => !projectNames.has(g.name)).sort((a, b) => a.name.localeCompare(b.name))];
}

/** 读技能：先找项目层，再找全局层（项目层覆盖全局） */
export function readSkill(name: string, cwd?: string | null): SkillFile | null {
  const safe = path.basename(String(name)).replace(/\.md$/, '') + '.md';
  const clean = path.basename(safe, '.md');
  const scope = projectScope(cwd);
  const dirs: Array<[string, 'global' | 'project']> = scope
    ? [[scope.skillsDir, 'project'], [SKILLS_DIR, 'global']]
    : [[SKILLS_DIR, 'global']];
  for (const [dir, s] of dirs) {
    const p = path.join(dir, safe);
    if (!fs.existsSync(p)) continue;
    const body = fs.readFileSync(p, 'utf8');
    return { name: clean, title: firstHeading(body), body, tokens: estimateTokens(body), scope: s };
  }
  return null;
}

/** 写技能文件。名字做 basename + 白名单过滤，挡掉 `../../etc/passwd`。 */
export function writeSkill(
  name: string,
  body: string,
  cwd?: string | null
): { ok: boolean; name: string } | { error: string } {
  const clean = String(name).trim().replace(/\.md$/, '');
  if (!/^[\p{L}\p{N}_-]{1,64}$/u.test(clean)) {
    return { error: '技能名只能用字母/数字/下划线/连字符，最多 64 字符' };
  }
  const scope = projectScope(cwd);
  const dir = scope ? scope.skillsDir : SKILLS_DIR;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${clean}.md`), body, 'utf8');
  indexMemory('skill', skillKey(clean, scope), firstHeading(body) || clean, body, scope?.key ?? '');
  return { ok: true, name: clean };
}

export function deleteSkill(name: string, cwd?: string | null): boolean {
  const clean = path.basename(String(name).replace(/\.md$/, '')) + '.md';
  const scope = projectScope(cwd);
  const p = path.join(scope ? scope.skillsDir : SKILLS_DIR, clean);
  if (!fs.existsSync(p)) return false;
  fs.unlinkSync(p);
  deleteMemory(skillKey(path.basename(clean, '.md'), scope));
  return true;
}

// ── 预算与装配 ────────────────────────────────────────────────────────────

/**
 * 粗粒度 token 估算：CJK 一字≈1 token，其余约 4 字符≈1 token。
 * 只用于「给用户一个刻度」，不用于计费。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff\uff00-\uffef\u3040-\u30ff]/g) ?? []).length;
  const rest = text.length - cjk;
  return cjk + Math.ceil(rest / 4);
}

/** 按预算截断：保留头部（越靠前优先级越高），并留一行截断提示。 */
export function truncateToBudget(text: string, budget: number): { text: string; truncated: boolean } {
  if (estimateTokens(text) <= budget) return { text, truncated: false };
  const lines = text.split('\n');
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = estimateTokens(line) + 1;
    if (used + cost > budget) break;
    out.push(line);
    used += cost;
  }
  return {
    text: out.join('\n') + `\n\n（以上为核心记忆前 ${used} token，已按预算截断；完整内容见「设置 → 记忆」）`,
    truncated: true,
  };
}

export interface MemoryStats {
  coreTokens: number;
  coreBudget: number;
  userTokens: number;
  userBudget: number;
  skillCount: number;
  skillTokens: number;
  indexedDocs: number;
}

/** 全局层的统计（保持原有字段语义不变，前端无需改动） */
export function memoryStats(): MemoryStats {
  ensureDirs();
  const skills = listSkills();
  let indexed = 0;
  try {
    indexed = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM ${FTS_TABLE}`).get() as unknown as { n: number }).n
    );
  } catch {
    indexed = 0;
  }
  return {
    coreTokens: estimateTokens(readCoreMemory()),
    coreBudget: CORE_MEMORY_BUDGET,
    userTokens: estimateTokens(readUserProfile()),
    userBudget: USER_PROFILE_BUDGET,
    skillCount: skills.length,
    skillTokens: skills.reduce((s, k) => s + k.tokens, 0),
    indexedDocs: indexed,
  };
}

/** 项目层的统计。项目记忆不存在时各项为 0，`exists` 为 false。 */
export interface ProjectMemoryStats {
  key: string;
  exists: boolean;
  coreTokens: number;
  coreBudget: number;
  skillCount: number;
  skillTokens: number;
}

export function projectMemoryStats(cwd: string | null | undefined): ProjectMemoryStats | null {
  const scope = projectScope(cwd);
  if (!scope) return null;
  const core = readCoreMemory(cwd);
  const skills = readSkillsFrom(scope.skillsDir, 'project');
  return {
    key: scope.key,
    exists: core.trim().length > 0,
    coreTokens: estimateTokens(core),
    coreBudget: CORE_MEMORY_BUDGET,
    skillCount: skills.length,
    skillTokens: skills.reduce((s, k) => s + k.tokens, 0),
  };
}

/**
 * 装配结果的内存缓存。
 *
 * 为什么需要：这段装配在**每一轮**对话里都会被调用，而且一份消息通常会调
 * 两到三次（`configKeyOf` 算指纹一次、真正拼 systemPrompt 一次、建立/复用
 * 会话时再一次）。实测每次都重读三个文件 + 两次 token 估算，合计 ≈11ms，
 * 一轮就要白付 20~35ms。缓存键是「文件 mtime + 大小」，所以编辑记忆后
 * 下一次调用立刻失效 —— 这一层不改变「改完即生效」的语义，只是省掉重复读。
 */
interface MemorySnapshot {
  stamp: string;
  text: string;
}
const memoryContextCache = new Map<string, MemorySnapshot>();
/** 缓存上限。按 cwd 分键，正常使用远达不到；超了丢最旧的一条。 */
const MEMORY_CACHE_MAX = 50;

function fileStamp(p: string): string {
  try {
    const st = fs.statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '-';
  }
}

/**
 * 装配注入上下文。**会话启动时冻结一次**：
 * 一轮对话中途改了 MEMORY.md，不影响正在跑的这轮 —— 否则同一个会话里
 * 前后两次工具调用看到的世界观不一致，比没有记忆更难排查。
 *
 * ## 顺序是有讲究的
 *
 * 全局核心记忆 → 用户画像 → 当前项目记忆。项目记忆放**最后**，因为
 * 它最具体、也最容易和全局冲突（比如全局说「用 4 空格缩进」，本项目
 * 说「用 2 空格」）。末尾位置 + 明确写出「优先级高于上面的通用记忆」，
 * 让模型倾向于服从更近的那一条。
 */
export function assembleMemoryContext(
  opts: { includeUser?: boolean; cwd?: string | null } = {}
): string {
  const includeUser = opts.includeUser !== false;
  const scope = projectScope(opts.cwd);
  const cacheKey = `${opts.cwd ?? ''}\u0000${includeUser ? 1 : 0}`;
  const stampOf = () =>
    [
      fileStamp(CORE_MEMORY_PATH),
      includeUser ? fileStamp(USER_PROFILE_PATH) : '-',
      scope ? fileStamp(scope.corePath) : '-',
    ].join('|');

  // 命中判断放在 ensureDirs 之前：Windows 上四次 existsSync/mkdirSync 实测
  // 要 3~4ms，而缓存命中时目录必然已经存在（文件被删会先让 stamp 失配）。
  const cached = memoryContextCache.get(cacheKey);
  if (cached && cached.stamp === stampOf()) return cached.text;

  ensureDirs();
  const scoped = scope ? projectContext(opts.cwd!) : null;
  const core = truncateToBudget(scopeCore(readCoreMemory(), scoped?.text ?? ''), CORE_MEMORY_BUDGET);
  const parts: string[] = [];
  if (core.text.trim()) parts.push('## 用户长期记忆（跨项目生效，只读，来自 Clab 记忆层）', '', core.text);
  if (includeUser) {
    const user = truncateToBudget(readUserProfile(), USER_PROFILE_BUDGET);
    if (user.text.trim()) parts.push('', '## 用户偏好画像（只读）', '', user.text);
  }

  // 项目层：文件不存在或内容为空时**整段不出现** —— 注入一个
  // 「本项目暂无记忆」的空标题只会浪费 token 并诱导模型去猜。
  //
  // ⚠️ 必须先判 scope 再读。`readCoreMemory(undefined)` 读到的是**全局**
  // 记忆，直接传下去会把全局内容当成项目内容再注入一遍（标题还是
  // 「当前项目记忆」）。这条是写验证脚本时抓出来的。
  if (scoped?.text.trim()) {
    parts.push('', '## 当前项目记忆（只作用于当前工作目录，优先级高于上面的通用记忆）', '', scoped.text);
  }

  const text = parts.join('\n').trimStart();
  if (memoryContextCache.size >= MEMORY_CACHE_MAX) {
    const oldest = memoryContextCache.keys().next().value;
    if (oldest !== undefined) memoryContextCache.delete(oldest);
  }
  memoryContextCache.set(cacheKey, { stamp: stampOf(), text });
  return text;
}

function firstHeading(md: string): string {
  const m = md.split('\n').find(l => /^#{1,3}\s+/.test(l));
  return m ? m.replace(/^#{1,3}\s+/, '').trim() : '';
}

/**
 * 给调用方的 systemPrompt 追加记忆上下文。
 *
 * 被 `sdk` / `http` / `qoder-sdk` 三个适配器在**拼请求体之前**调用 ——
 * 放在这里而不是塞进 `assembleMemoryContext`，是因为「原提示词为空时
 * 用默认提示词还是直接用记忆」这个决定属于适配器，不属于记忆层。
 *
 * `cwd` 传会话的工作目录：它决定「要不要带上项目记忆」。不传 = 只注入全局层。
 */
export function withMemoryContext(systemPrompt: string | undefined, cwd?: string | null | false): string {
  const base = (systemPrompt ?? '').trim();
  if (cwd === false) return base;
  const mem = assembleMemoryContext({ cwd });
  return base && mem ? `${base}\n\n${mem}` : base || mem;
}

// ── 启动时自愈 ────────────────────────────────────────────────────────────

let booted = false;
export function bootMemory(): void {
  if (booted) return;
  booted = true;
  try {
    reindexMemory();
  } catch (e) {
    // 索引失败不阻断启动：记忆文件是唯一事实来源，索引随时可重建。
    console.error('[memory] 索引重建失败（不影响启动）:', (e as Error).message);
  }
}
