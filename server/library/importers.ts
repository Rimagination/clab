/**
 * 统一会话库导入器。
 *
 * 三个来源：
 *   zcode   —— ~/.zcode/cli/db/db.sqlite（ZCode CLI/桌面版会话主库）
 *   own     —— 本应用 chat.db（Clab 当前数据目录）
 *   chatmem —— ChatMem 的 chatmem.db（它已索引的 Claude/Codex/Gemini 等外部历史）
 *
 * 全部只读源库；写入目标固定为 library.db。任一来源失败只影响该来源。
 */

import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { dataDirPath } from '../paths.js';
import {
  type LibraryMessage,
  type LibrarySegment,
  libraryDb,
  upsertConversation,
  isDeletedLibraryConversation,
  pruneConversations,
  setMeta,
} from './store.js';
import { openChatmemDatabase } from './chatmem-source.js';
import { LocalReceipts, receiptsCurrent } from './local-usage.js';
import { refreshUsageFiles } from './usage-files.js';
import { importAgentHistories } from './agent-history.js';


type SqliteDb = DatabaseSync;

function openReadonly(p: string): SqliteDb | null {
  try {
    if (!fs.existsSync(p)) return null;
    return new DatabaseSync(p, { readOnly: true });
  } catch {
    return null;
  }
}

function tableExists(db: SqliteDb, name: string): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
      .get(name) as { name?: string } | undefined;
    return !!row?.name;
  } catch {
    return false;
  }
}

function columnsOf(db: SqliteDb, table: string): string[] {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(r => r.name);
  } catch {
    return [];
  }
}

function parseJson(s: unknown): Record<string, unknown> {
  if (typeof s !== 'string' || !s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const NOISE_PREFIXES = [
  'Called the ',
  'Tool result',
  '<system-reminder>',
  '[Tool]',
  'Tool output',
];

function isNoise(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  for (const p of NOISE_PREFIXES) if (t.startsWith(p)) return true;
  if (t.length < 2000 && t.includes('"file_path"') && t.includes('{')) return true;
  return false;
}

/**
 * ZCode 会把系统注入（环境说明、技能清单、git status、token 余量提醒…）
 * 也存成 role=user 的 text part。它们在原始库里是上下文，不是用户发言；
 * 历史会话视图必须把它们滤掉，否则「我问了啥」会被一整屏系统提示淹没。
 *
 * 只认前缀，不做语义判断：真实用户消息几乎不会以这些串开头。
 */
const SYNTHETIC_PREFIXES = [
  '# Environment',
  'You are powered by',
  'Available agent types for the Agent tool',
  'The following skills are available',
  'As you answer the user',
  '<total_tokens>',
  "Today's date is",
  'The date has changed.',
  'This session is being continued',
  '# gitStatus',
  '<system-reminder>',
  'You are ZCode',
  "The TodoWrite tool hasn't been used recently",
  "The user hasn't heard from you in a while",
  'Called the ',
  'Note: ',
  '[Request interrupted by user]',
  '<task-notification>',
  '<task-result>',
  '<tool-result>',
];

function isSyntheticText(text: string): boolean {
  const t = text.trimStart();
  return SYNTHETIC_PREFIXES.some(p => t.startsWith(p));
}

function capText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** ZCode part.type === 'tool' → 历史视图里的工具段落 */
function zcodeToolSegment(pd: Record<string, unknown>): LibrarySegment | null {
  const name = typeof pd.tool === 'string' ? pd.tool : '';
  if (!name) return null;
  const state = (pd.state && typeof pd.state === 'object' ? pd.state : {}) as Record<string, unknown>;
  const output = typeof state.output === 'string' ? capText(state.output, 4000) : undefined;
  return {
    kind: 'tool',
    name,
    input: state.input,
    output,
    status: typeof state.status === 'string' ? state.status : undefined,
    title: typeof state.title === 'string' ? state.title : undefined,
  };
}

/** 本应用 messages.blocks（v2 块模型）→ 历史视图段落 */
function ownBlocksToSegments(raw: string | null): LibrarySegment[] | null {
  if (!raw) return null;
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return null;
    const segs: LibrarySegment[] = [];
    for (const b of arr as Array<Record<string, unknown>>) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string') {
        segs.push({ kind: 'text', text: b.text });
      } else if (b.type === 'thinking' && typeof b.text === 'string') {
        segs.push({ kind: 'reasoning', text: b.text });
      } else if (b.type === 'tool') {
        segs.push({
          kind: 'tool',
          name: typeof b.name === 'string' ? b.name : 'tool',
          input: b.input,
          output: typeof b.output === 'string' ? capText(b.output, 4000) : undefined,
          status: typeof b.status === 'string' ? b.status : undefined,
        });
      } else if (b.type === 'error' && typeof b.message === 'string') {
        segs.push({ kind: 'error', text: b.message });
      }
    }
    return segs.length ? segs : null;
  } catch {
    return null;
  }
}

function ms(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) {
    // 可能是秒或毫秒
    return v > 1e12 ? Math.floor(v) : Math.floor(v * 1000);
  }
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

// ─────────────────────────── ZCode ───────────────────────────

export interface ImportResult {
  source: string;
  imported: number;
  skipped: number;
  error?: string;
  reviewRequired?: number;
}

export function importZcode(usageOnly = false, initialize = false, prune = true): ImportResult {
  const dbPath = path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite');
  const src = openReadonly(dbPath);
  if (!src) return { source: 'zcode', imported: 0, skipped: 0, error: 'zcode db 不存在' };
  try {
    if (!tableExists(src, 'session') || !tableExists(src, 'message')) {
      return { source: 'zcode', imported: 0, skipped: 0, error: 'zcode db 缺 session/message 表' };
    }
    const scols = columnsOf(src, 'session');
    const has = (c: string) => scols.includes(c);
    const sessions = src
      .prepare(
        `SELECT id, title, directory, time_created, time_updated
         FROM session
         WHERE ${has('parent_id') ? 'parent_id IS NULL' : '1=1'}
         ${has('time_deleted') ? 'AND time_deleted IS NULL' : ''}
         ORDER BY time_updated DESC`
      )
      .all() as Array<{ id: string; title: string | null; directory: string | null; time_created: number | null; time_updated: number | null }>;

    let imported = 0;
    let skipped = 0;
    const indexed = libraryDb().prepare('SELECT updated_at, title, project_dir FROM conv WHERE conv_key = ?');
    /** 本次真正落库的 session id；用于清掉源库已删除/已无内容的旧副本 */
    const kept = new Set<string>();
    const msgStmt = src.prepare(
      'SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY sequence ASC, time_created ASC'
    );
    const partStmt = tableExists(src, 'part')
      ? src.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY sequence ASC, time_created ASC')
      : null;

    for (const s of sessions) {
      if (String(s.id).startsWith('sess_subagent')) {
        skipped += 1;
        continue;
      }
      const title = (s.title || '').trim().slice(0, 200) || null;
      const previous = indexed.get(`zcode:${s.id}`);
      const current = previous && (initialize || previous.updated_at === ms(s.time_updated) && previous.title === title && previous.project_dir === (s.directory || null));
      const key = 'zcode:' + s.id;
      const version = String(s.time_updated);
      if (current || usageOnly) kept.add(String(s.id));
      if ((usageOnly && !previous) || ((current || usageOnly) && receiptsCurrent(key, version))) {
        skipped += 1;
        continue;
      }
      const receipts = new LocalReceipts();
      const rows = msgStmt.all(s.id) as Array<{ id: string; data: string; time_created: number | null }>;
      const messages: LibraryMessage[] = [];
      /**
       * 把「一串 assistant 步骤」折叠成一条助手回合。
       *
       * ZCode 的 message 表是**步骤粒度**：一次回答可能拆成 900+ 条 assistant
       * 消息（每步 reasoning + tool）。历史视图要的是 ChatMem 那种「用户问一句、
       * 助手答一段」，所以这里按用户消息为界把步骤累积成一条。
       */
      let acc: { segs: LibrarySegment[]; texts: string[]; ts: number | null } | null = null;
      const flush = () => {
        if (!acc) return;
        const segs = acc.segs.slice(0, 400);
        const content = acc.texts.join('\n\n').trim().slice(0, 50000);
        if (segs.some(x => x.kind === 'text') || segs.some(x => x.kind === 'tool')) {
          messages.push({
            seq: 0,
            role: 'assistant',
            author: null,
            content,
            ts: acc.ts,
            segments: segs,
          });
        }
        acc = null;
      };

      for (const m of rows) {
        const md = parseJson(m.data);
        const role = typeof md.role === 'string' ? md.role : 'user';
        const parts = partStmt
          ? (partStmt.all(m.id) as Array<{ data: string }>).map(p => parseJson(p.data))
          : [];
        const ts = ms(m.time_created);

        if (role === 'user') {
          // ZCode stores injected instructions and context as synthetic user messages.
          if (md.synthetic === true) continue;
          const texts: string[] = [];
          for (const pd of parts) {
            if (pd.synthetic !== true && pd.type === 'text' && typeof pd.text === 'string' && !isSyntheticText(pd.text)) {
              texts.push(pd.text);
            }
          }
          // 没有 part 表（老库）时才退回 message.data.content
          if (!texts.length && !parts.some(pd => pd.synthetic === true) && typeof md.content === 'string') {
            const c = md.content.trim();
            if (c && !isSyntheticText(c) && !isNoise(c)) texts.push(md.content);
          }
          if (!texts.length) continue;
          flush();
          receipts.user(messages.length);
          const content = texts.join('\n').trim().slice(0, 50000);
          messages.push({
            seq: 0,
            role: 'user',
            author: null,
            content,
            ts,
            segments: [{ kind: 'text', text: content }],
          });
          continue;
        }

        if (role !== 'assistant') continue;
        receipts.assistant('zcode', md);
        if (!acc) acc = { segs: [], texts: [], ts };
        for (const pd of parts) {
          if (pd.type === 'text' && typeof pd.text === 'string') {
            if (isSyntheticText(pd.text) || isNoise(pd.text)) continue;
            if (!acc.texts.length) acc.ts = acc.ts ?? ts;
            if (acc.segs.length < 400) acc.segs.push({ kind: 'text', text: capText(pd.text, 20000) });
            acc.texts.push(pd.text);
          } else if (pd.type === 'reasoning' && typeof pd.text === 'string' && pd.text.trim()) {
            if (acc.segs.length >= 400) continue;
            acc.segs.push({ kind: 'reasoning', text: capText(pd.text, 8000) });
          } else if (pd.type === 'tool') {
            const seg = zcodeToolSegment(pd);
            if (seg && acc.segs.length < 400) acc.segs.push(seg);
          }
        }
        // 老库没有 part 表：assistant 的正文在 message.data.content 里
        if (!parts.length && typeof md.content === 'string' && md.content.trim() && !isSyntheticText(md.content)) {
          acc.segs.push({ kind: 'text', text: capText(md.content, 20000) });
          acc.texts.push(md.content);
        }
      }
      flush();

      if (messages.length < 2 || !messages.some(m => m.role === 'user')) {
        skipped += 1;
        continue;
      }
      messages.forEach((m, i) => {
        m.seq = i;
      });
      if (current || usageOnly) {
        receipts.save(key, messages, version);
        skipped++;
        continue;
      }
      upsertConversation(
        {
          conv_key: `zcode:${s.id}`,
          source: 'zcode',
          source_id: s.id,
          title,
          project_dir: s.directory || null,
          agent: 'zcode',
          message_count: messages.length,
          created_at: ms(s.time_created),
          updated_at: ms(s.time_updated),
        },
        messages
      );
      receipts.save(key, messages, version);
      kept.add(String(s.id));
      imported += 1;
    }
    // 派生库跟随源库：本次扫描没有保留的会话（源已删除 / 过滤后为空）从库里移除
    if (prune && !usageOnly && !initialize) pruneConversations('zcode', [...kept]);
    return { source: 'zcode', imported, skipped };
  } catch (err) {
    return { source: 'zcode', imported: 0, skipped: 0, error: (err as Error).message };
  } finally {
    try {
      src.close();
    } catch {
      /* ignore */
    }
  }
}

// ─────────────────────────── 本应用 ───────────────────────────

export function importOwn(sessionId?: string): ImportResult {
  const candidates = [path.join(dataDirPath, 'chat.db')].filter(
    p => p && fs.existsSync(p)
  );

  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];
  for (const dbPath of candidates) {
    const src = openReadonly(dbPath);
    if (!src) continue;
    try {
      if (!tableExists(src, 'sessions') || !tableExists(src, 'messages')) {
        src.close();
        continue;
      }
      const sessions = src
        .prepare(
          `SELECT id, title, model, agent_id, kind, agent_ids, cwd, created_at, updated_at
           FROM sessions ${sessionId ? 'WHERE id = ?' : ''} ORDER BY updated_at DESC`
        )
        .all(...(sessionId ? [sessionId] : [])) as Array<{
        id: string;
        title: string;
        model: string;
        agent_id: string | null;
        kind: string;
        agent_ids: string | null;
        cwd: string | null;
        created_at: string;
        updated_at: string;
      }>;
      const msgStmt = src.prepare(
        'SELECT role, content, author_agent_id, created_at, blocks FROM messages WHERE session_id = ? ORDER BY created_at ASC'
      );
      for (const s of sessions) {
        const rows = msgStmt.all(s.id) as Array<{
          role: string;
          content: string;
          author_agent_id: string | null;
          created_at: string;
          blocks: string | null;
        }>;
        const messages: LibraryMessage[] = rows
          .map((r, i): LibraryMessage | null => {
            const segments = ownBlocksToSegments(r.blocks);
            const content = (r.content || '').slice(0, 50000);
            if (!content.trim() && !segments) return null;
            if (content.trim() && isNoise(content)) return null;
            return {
              seq: i,
              role: r.role === 'assistant' ? 'assistant' : 'user',
              author: r.author_agent_id,
              content,
              ts: ms(r.created_at),
              segments,
            };
          })
          .filter((m): m is LibraryMessage => m !== null);
        if (messages.length === 0) {
          skipped += 1;
          continue;
        }
        messages.forEach((m, i) => {
          m.seq = i;
        });
        let agent = s.agent_id;
        try {
          const ids = s.agent_ids ? (JSON.parse(s.agent_ids) as string[]) : [];
          if (!agent && ids.length) agent = ids.join(',');
        } catch {
          /* ignore */
        }
        upsertConversation(
          {
            conv_key: `own:${s.id}`,
            source: 'own',
            source_id: s.id,
            title: s.title || null,
            project_dir: s.cwd || null,
            agent,
            message_count: messages.length,
            created_at: ms(s.created_at),
            updated_at: ms(s.updated_at),
          },
          messages
        );
        imported += 1;
      }
    } catch (err) {
      errors.push(`${dbPath}: ${(err as Error).message}`);
    } finally {
      try {
        src.close();
      } catch {
        /* ignore */
      }
    }
  }
  return { source: 'own', imported, skipped, error: errors.length ? errors.join(' | ') : undefined };
}

// ─────────────────────────── ChatMem ───────────────────────────

export function importChatmem(initialize = false): ImportResult {
  const src = openChatmemDatabase();
  if (!src) return { source: 'chatmem', imported: 0, skipped: 0 };
  try {
    if (!tableExists(src, 'conversations') || !tableExists(src, 'messages')) {
      return { source: 'chatmem', imported: 0, skipped: 0, error: 'ChatMem 库缺 conversations/messages 表' };
    }
    const hasLinks = tableExists(src, 'conversation_repo_links') && tableExists(src, 'repos');
    const hasRepo = tableExists(src, 'repos') && columnsOf(src, 'conversations').includes('repo_id');
    const linkedRoot = hasLinks ? '(SELECT r.repo_root FROM conversation_repo_links l JOIN repos r ON r.repo_id = l.repo_id WHERE l.conversation_id = c.conversation_id LIMIT 1)' : 'NULL';
    const ownRoot = hasRepo ? '(SELECT repo_root FROM repos WHERE repo_id = c.repo_id)' : 'NULL';
    const convs = src
      .prepare(
        `SELECT c.conversation_id, c.source_agent, c.summary, c.started_at, c.updated_at
                , coalesce(${linkedRoot}, ${ownRoot}) AS repo_root
         FROM conversations c
         ORDER BY c.updated_at DESC`
      )
      .all() as Array<{
      conversation_id: string;
      source_agent: string;
      summary: string | null;
      started_at: string | null;
      updated_at: string | null;
      repo_root: string | null;
    }>;
    const msgStmt = src.prepare(
      'SELECT role, content, timestamp FROM messages WHERE conversation_id = ? ORDER BY timestamp ASC'
    );
    const target = libraryDb();
    const indexed = target.prepare('SELECT updated_at, title, project_dir FROM conv WHERE conv_key = ?');
    const updateProject = target.prepare('UPDATE conv SET project_dir = ? WHERE conv_key = ?');
    const directlyImported = target.prepare('SELECT 1 FROM conv WHERE conv_key = ?');
    const rawId = columnsOf(src, 'conversations').includes('source_conversation_id')
      ? src.prepare('SELECT source_conversation_id FROM conversations WHERE conversation_id = ?') : null;
    let imported = 0;
    let skipped = 0;
    for (const c of convs) {
      const key = `chatmem:${c.conversation_id}`;
      const sourceId = rawId?.get(c.conversation_id)?.source_conversation_id;
      const nativeKey = sourceId ? `${c.source_agent}:${sourceId}` : null;
      if (isDeletedLibraryConversation(key) || nativeKey && (directlyImported.get(nativeKey) || isDeletedLibraryConversation(nativeKey))) {
        skipped += 1;
        continue;
      }
      const previous = indexed.get(key);
      if (initialize && previous) { skipped++; continue; }
      const updatedAt = ms(c.updated_at);
      if (previous && typeof previous.updated_at === 'number' && (updatedAt === null || previous.updated_at > updatedAt)) {
        skipped += 1;
        continue;
      }
      if (previous && previous.updated_at === updatedAt && previous.title === (c.summary || null)) {
        if (c.repo_root && previous.project_dir !== c.repo_root) {
          updateProject.run(c.repo_root, key);
          imported += 1;
        } else {
          skipped += 1;
        }
        continue;
      }
      const rows = msgStmt.all(c.conversation_id) as Array<{
        role: string;
        content: string;
        timestamp: string | null;
      }>;
      const messages: LibraryMessage[] = rows
        .filter(r => r.content && r.content.trim())
        .map((r, i) => ({
          seq: i,
          role: r.role === 'assistant' ? 'assistant' : 'user',
          author: null,
          content: r.content.slice(0, 50000),
          ts: ms(r.timestamp),
        }));
      if (messages.length === 0) {
        skipped += 1;
        continue;
      }
      upsertConversation(
        {
          conv_key: key,
          source: 'chatmem',
          source_id: c.conversation_id,
          title: c.summary || null,
          project_dir: c.repo_root || null,
          agent: c.source_agent,
          message_count: messages.length,
          created_at: ms(c.started_at),
          updated_at: updatedAt,
        },
        messages
      );
      imported += 1;
    }
    return { source: 'chatmem', imported, skipped };
  } catch (err) {
    return { source: 'chatmem', imported: 0, skipped: 0, error: (err as Error).message };
  } finally {
    try {
      src.close();
    } catch {
      /* ignore */
    }
  }
}

export interface SyncSummary {
  startedAt: string;
  elapsedMs: number;
  results: ImportResult[];
}

let activeSync: Promise<SyncSummary> | undefined;
export const syncInProgress = () => !!activeSync;

// This path deliberately excludes Clab chats, memory migration, pruning
// and paper imports. Missing optional providers are normal on a new device.
export async function runUsageImport(initialize: boolean, review = false, receipts = false): Promise<boolean> {
  const results: ImportResult[] = [];
  if (fs.existsSync(path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite'))) {
    results.push(importZcode(!initialize && !review, initialize, !review));
  }
  if (initialize || review) results.push(importChatmem(initialize));
  results.push(...await importAgentHistories(!initialize && !review, initialize, review));
  if (receipts && !await refreshUsageFiles()) return false;
  return !results.some(row => row.error);
}

export function runImportAll(conversationsOnly = false): Promise<SyncSummary> {
  activeSync ??= syncLibrary(conversationsOnly).finally(() => { activeSync = undefined; });
  return activeSync;
}

async function syncLibrary(conversationsOnly: boolean): Promise<SyncSummary> {
  const t0 = Date.now();
  const results: ImportResult[] = [];
  const papers = conversationsOnly ? [] : [(await import('./scansci.js')).importScansciPapers];
  for (const fn of [importZcode, importOwn, importChatmem, ...papers]) {
    try {
      results.push(fn());
    } catch (err) {
      results.push({ source: fn.name, imported: 0, skipped: 0, error: (err as Error).message });
    }
  }
  results.push(...await importAgentHistories());
  results.push((await import('./migrate-memory.js')).migrateLegacyMemories());
  const summary: SyncSummary = {
    startedAt: new Date(t0).toISOString(),
    elapsedMs: Date.now() - t0,
    results,
  };
  try {
    setMeta('lastImport', JSON.stringify(summary));
  } catch {
    /* ignore */
  }
  return summary;
}
