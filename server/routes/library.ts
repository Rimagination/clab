/**
 * 会话库 / 项目记忆的 HTTP 路由。
 *
 * 端点：
 *   GET  /api/library/stats                     来源与项目统计
 *   POST /api/library/sync                      触发三源导入，返回导入摘要
 *   GET  /api/library/conversations            列表（source/project/q 过滤 + 分页）
 *   GET  /api/library/conversations/:key       单会话 + 消息（可按序号分页）
 *   GET  /api/library/search                   全文检索（FTS5 trigram，中文子串）
 *   GET  /api/memory/project                   已确认的项目记忆与待确认数量
 *   GET  /api/memory/project/references        项目文件、旧归档与交接
 *
 * 所有路由都挂在 /api 下，自动继承 local token 鉴权。
 */

import type { Express } from 'express';
import { usesOriginalThread } from '../../shared/local-continuation.js';
import { checkDesktopWriters } from '../agents/antigravity-desktop-thread.js';
import { getAllSessions } from '../db.js';
import { ContinuationError, linkedConversationKeys, localDraftId, continueSelectedHistory, previewContinuation } from '../library/continuation.js';
import {
  getConversation,
  getConversationMeta,
  getConversationPreview,
  deleteLibraryConversation,
  getMeta,
  libraryStats,
  listConversations,
  searchLibrary,
  updateLibraryConversation,
} from '../library/store.js';
import { indexConnectedHistories, loadSelectedHistory } from '../library/connected-history.js';
import { runImportAll } from '../library/importers.js';
import { waitForUsageImport } from '../library/usage-bootstrap.js';
import { resolveLibraryImage } from '../library/images.js';
import {
  getPaper,
  listPapers,
  kgStats,
  searchKgNodes,
  kgPaperNeighbors,
  kgConceptPapers,
} from '../library/store.js';
import { readAgentMemoryDocuments, readLocalProjectMemory, readLocalProjectReferences } from '../library/local-memory.js';
import { searchEvidence, verifyEvidenceClaims, evaluateEvidence } from '../library/evidence.js';
import { deleteNativeConversation, libraryNativeIdentity, NativeDeletionError, nativeDeletionOptions } from '../native-conversation-delete.js';

export function registerLibraryRoutes(app: Express): void {
  const archivedOf = (value: unknown) => value === '1' ? true : value === '0' ? false : undefined;

  app.get('/api/library/stats', (req, res) => {
    try {
      const stats = libraryStats(archivedOf(req.query.archived), req.query.localHistory === '1');
      let lastImport: unknown = null;
      try {
        const raw = getMeta('lastImport');
        lastImport = raw ? JSON.parse(raw) : null;
      } catch {
        lastImport = null;
      }
      res.json({ ...stats, lastImport });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/library/sync', async (req, res) => {
    try {
      await waitForUsageImport();
      const summary = await runImportAll(req.query.conversations === '1');
      const connected = await indexConnectedHistories(typeof req.query.project === 'string' ? req.query.project : undefined);
      res.json({ ok: true, summary: { ...summary, results: [...summary.results, ...connected] }, stats: libraryStats() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/conversations', (req, res) => {
    try {
      const source = typeof req.query.source === 'string' ? req.query.source : undefined;
      const agent = typeof req.query.agent === 'string' ? req.query.agent : undefined;
      const project = typeof req.query.project === 'string' ? req.query.project : undefined;
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const limit = Number(req.query.limit) || 50;
      const offset = Number(req.query.offset) || 0;
      const sessions = req.query.archive === '1' ? getAllSessions() : undefined;
      const liveSessionIds = sessions?.map(session => session.id);
      const archived = archivedOf(req.query.archived);
      const localHistory = req.query.localHistory === '1';
      const includePreview = req.query.includePreview === '1';
      if (includePreview) res.set('Cache-Control', 'no-store');
      res.json({ conversations: listConversations({
        source, agent, external: req.query.external === '1', liveSessionIds, archived, project, q, limit, offset, includePreview,
        localHistory,
        linkedKeys: sessions && archived !== undefined && !localHistory ? linkedConversationKeys(sessions) : undefined,
        searchMessages: req.query.searchMessages === '1',
      }) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/conversations/:key/figure', (req, res) => {
    const { seq, source } = req.query;
    if (typeof seq !== 'string' || !/^\d+$/.test(seq) || !Number.isSafeInteger(Number(seq)) ||
      typeof source !== 'string' || !source || source.length > 4096) return res.sendStatus(400);
    const index = Number(seq);
    const { conv, messages: [message] } = getConversation(req.params.key, { limit: 1, from: index });
    if (!conv || message?.seq !== index) return res.sendStatus(404);
    const figure = resolveLibraryImage(conv, message, source);
    if (!figure) return res.sendStatus(404);
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    });
    res.type(figure.mime!).sendFile(figure.abs);
  });

  app.get('/api/library/conversations/:key/preview', (req, res) => {
    res.set('Cache-Control', 'no-store').json(getConversationPreview(req.params.key) ?? { text: '' });
  });

  app.get('/api/library/conversations/:key', async (req, res) => {
    try {
      const count = req.query.limit;
      const before = req.query.before;
      const from = req.query.from;
      const limit = count === undefined ? undefined : Number(count);
      const hasValidCursor = (value: unknown) =>
        value === undefined || (typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)));
      if (
        (limit !== undefined && (typeof count !== 'string' || !/^\d+$/.test(count) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100))
        || !hasValidCursor(before) || !hasValidCursor(from)
        || (before !== undefined && from !== undefined)
        || (limit === undefined && (before !== undefined || from !== undefined))
      ) {
        return res.status(400).json({ error: '无效的消息分页参数' });
      }
      await loadSelectedHistory(req.params.key);
      const { conv, messages, page } = getConversation(req.params.key ?? '', limit === undefined ? undefined : {
        limit,
        before: before === undefined ? undefined : Number(before),
        from: from === undefined ? undefined : Number(from),
        includeTurns: before === undefined && from === undefined,
      });
      if (!conv) return res.status(404).json({ error: '会话不存在' });
      res.json({ conversation: conv, messages, page });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  function continuationError(res: import('express').Response, err: unknown) {
    if (err instanceof ContinuationError) return res.status(err.status).json({ error: err.message });
    return res.status(500).json({ error: '无法打开本机会话，请重新尝试。' });
  }

  app.get('/api/library/conversations/:key/continue', async (req, res) => {
    try {
      await loadSelectedHistory(req.params.key);
      res.set('Cache-Control', 'no-store').json(previewContinuation(req.params.key));
    }
    catch (err) { continuationError(res, err); }
  });

  app.post('/api/library/conversations/:key/continue', async (req, res) => {
    try {
      const body = req.body ?? {};
      await loadSelectedHistory(req.params.key);
      if (req.params.key.startsWith('antigravity:')) {
        // Don't create a local chat or consume the draft if the desktop is already open.
        // The send path rechecks under the lock, and prepare revalidates the revision.
        const plan = previewContinuation(req.params.key);
        if (!plan.sessionId && plan.antigravityDesktop && usesOriginalThread(plan, body.agentId, body.cwd, body.permissionMode)) {
          try { await checkDesktopWriters(); }
          catch (err) { throw new ContinuationError((err as Error).message); }
        }
      }
      res.json(await continueSelectedHistory(req.params.key, body));
    }
    catch (err) { continuationError(res, err); }
  });

  app.patch('/api/library/conversations/:key', (req, res) => {
    try {
      const { title, archived, pinned } = req.body ?? {};
      if ((title !== undefined && (typeof title !== 'string' || !title.trim() || title.trim().length > 120))
        || (archived !== undefined && typeof archived !== 'boolean')
        || (pinned !== undefined && typeof pinned !== 'boolean')
        || (title === undefined && archived === undefined && pinned === undefined)) {
        return res.status(400).json({ error: '无效的会话设置' });
      }
      const conversation = updateLibraryConversation(req.params.key, { title: title?.trim(), archived, pinned });
      if (!conversation) return res.status(404).json({ error: '本机会话不存在' });
      res.json({ conversation });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/conversations/:key/native', async (req, res) => {
    if (!getConversationMeta(req.params.key)) return res.status(404).json({ error: '本机会话不存在' });
    res.set('Cache-Control', 'no-store').json(await nativeDeletionOptions(libraryNativeIdentity(req.params.key)));
  });

  app.delete(['/api/library/conversations/:key', '/api/library/conversations/:key/native'], async (req, res) => {
    try {
      const key = req.params.key;
      if (req.path.split('/').filter(Boolean).length === 5) {
        if (!getConversationMeta(key)) return res.status(404).json({ error: '本机会话不存在' });
        const deletedLibraryKeys = await deleteNativeConversation(libraryNativeIdentity(key), req.header('x-clab-native-session'), () => libraryNativeIdentity(key));
        if (!deletedLibraryKeys.includes(key)) {
          deleteLibraryConversation(key, true);
          deletedLibraryKeys.push(key);
        }
        return res.json({ success: true, deletedLibraryKeys, removedDrafts: deletedLibraryKeys.map(localDraftId) });
      }
      if (!deleteLibraryConversation(key)) return res.status(404).json({ error: '本机会话不存在' });
      res.json({ success: true, removedDrafts: [localDraftId(key)] });
    } catch (err) {
      if (err instanceof NativeDeletionError) return res.status(err.status).json({ error: err.message });
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // S7：论文库（ScanSci 证据库）
  app.get('/api/library/papers', (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const limit = Number(req.query.limit) || 50;
      const offset = Number(req.query.offset) || 0;
      res.json({ papers: listPapers({ q, limit, offset }) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/papers/:id', (req, res) => {
    try {
      const { paper, spans, references, citations } = getPaper(req.params.id ?? '');
      if (!paper) return res.status(404).json({ error: '论文不存在' });
      res.json({ paper, spans, references, citations });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /**
   * 句子级证据检索：查询路由 + 精确查找 + BM25/向量混合召回 + 特征重排。
   * body: { q, limit?, paperId? }
   */
  app.post('/api/library/evidence/search', async (req, res) => {
    try {
      const q = typeof req.body?.q === 'string' ? req.body.q.trim() : '';
      if (!q) return res.status(400).json({ error: '缺少查询 q' });
      const limit = Number(req.body?.limit) || 12;
      const paperId = typeof req.body?.paperId === 'string' ? req.body.paperId : null;
      res.json(await searchEvidence(q, { limit, paperId }));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /**
   * 引用核验：引文存在性 + 主张/证据字符覆盖。
   * body: { claims: [{ claim, quote?, spanIds? }] }
   */
  app.post('/api/library/evidence/verify', async (req, res) => {
    try {
      const claims = Array.isArray(req.body?.claims) ? req.body.claims : [];
      if (claims.length === 0) return res.status(400).json({ error: '缺少 claims 数组' });
      res.json({ results: await verifyEvidenceClaims(claims) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /**
   * 黄金集评测：body { cases: [{ query, relevantSpanIds }], k? }
   * 返回 Recall@k、MRR 与逐条明细。
   */
  app.post('/api/library/evidence/eval', async (req, res) => {
    try {
      const cases = Array.isArray(req.body?.cases) ? req.body.cases : [];
      if (cases.length === 0) return res.status(400).json({ error: '缺少 cases 数组' });
      const k = Number(req.body?.k) || 5;
      res.json(await evaluateEvidence(cases, k));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // S8：知识图谱
  app.get('/api/library/kg/stats', (_req, res) => {
    try {
      res.json(kgStats());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/kg/search', (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const limit = Number(req.query.limit) || 30;
      res.json({ nodes: searchKgNodes(q, limit) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/kg/paper/:id', (req, res) => {
    try {
      res.json(kgPaperNeighbors(req.params.id ?? ''));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/kg/concept/:id/papers', (req, res) => {
    try {
      const limit = Number(req.query.limit) || 20;
      res.json({ papers: kgConceptPapers(req.params.id ?? '', limit) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/library/search', (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const limit = Number(req.query.limit) || 30;
      const project = typeof req.query.project === 'string' ? req.query.project : undefined;
      const agent = typeof req.query.agent === 'string' ? req.query.agent : undefined;
      const filters = { project, agent, external: req.query.external === '1' };
      const byTitle = q.trim() ? listConversations({ ...filters, q, limit }).map(row => ({ ...row, snippet: '' })) : [];
      const byContent = searchLibrary(q, limit, filters);
      const hits = new Map(byContent.map(row => [row.conv_key, row]));
      for (const row of byTitle) if (!hits.has(row.conv_key)) hits.set(row.conv_key, row);
      res.json({ hits: [...hits.values()].slice(0, Math.min(Math.max(limit, 1), 100)) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/memory/local-agents', (_req, res) => {
    res.json({ documents: readAgentMemoryDocuments() });
  });

  app.get(['/api/memory/project', '/api/memory/chatmem'], (req, res) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      if (!cwd) return res.status(400).json({ error: '缺少 cwd 参数' });
      const local = readLocalProjectMemory(cwd);
      const available = local.approved_memories.length || local.pending_count;
      res.json({ available: !!available, payload: available ? local : null });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/memory/project/references', (req, res) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      if (!cwd) return res.status(400).json({ error: '缺少 cwd 参数' });
      res.json(readLocalProjectReferences(cwd));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
