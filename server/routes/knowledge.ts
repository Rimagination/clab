/**
 * 统一知识查询网关（只读）。
 *
 * POST /api/knowledge/query
 *   body: { query, sessionId?, scope?: 'all'|'paper'|'session'|'memory', limit?, kbScope? }
 *
 * 管理面（import / approve / rebuild / policy）不在这里；Agent 只接这个只读入口。
 */

import type { Express, Response } from 'express';
import { queryKnowledge, type KnowledgeScope } from '../knowledge/gateway.js';
import { getPaperRevision, libraryStats } from '../library/store.js';
import { knowledgeBaseStatus } from '../kb/indexer.js';
import { listRevisionSnapshots } from '../knowledge/revisions.js';
import { memorySummary } from '../memstore/store.js';
import type { KbScope } from '../kb/search.js';
import { searchNativeSources } from '../knowledge/native-sources.js';
import { openCitationPdf, openKnowledgeOriginal, savedKnowledgeCitation } from '../knowledge/citation-file.js';
import { pipeline } from 'node:stream/promises';
import { issueKnowledgePick, knowledgePick } from '../knowledge/picks.js';
import { nativeCitationOf } from '../knowledge/request-context.js';
import {
  addKnowledgeSource, indexKnowledgeSource, listKnowledgeSources, pauseKnowledgeSource, removeKnowledgeSource, SourceInputError,
} from '../knowledge/source-index.js';

const SCOPES = new Set<KnowledgeScope>(['all', 'paper', 'session', 'memory']);
const KB_SCOPES = new Set<KbScope>(['session', 'workspace', 'project', 'all']);

async function sendOriginalPdf(res: Response, { handle, size, page }: Awaited<ReturnType<typeof openCitationPdf>>) {
  res.set({ 'Content-Type':'application/pdf', 'Content-Length':String(size), 'Cache-Control':'no-store',
    'X-Clab-Pdf-Page':String(page), 'X-Content-Type-Options':'nosniff', 'Content-Disposition':'attachment',
    'Content-Security-Policy':"sandbox; default-src 'none'; frame-ancestors 'none'" });
  await pipeline(handle.createReadStream({ start: 0 }), res);
}

function sendOriginalError(res: Response, err: unknown) {
  if (res.headersSent || res.destroyed) return;
  res.status(err instanceof SourceInputError ? err.status : 404).json({
    error: err instanceof SourceInputError ? err.message : '原文件暂时无法读取，仍可核对已保存的片段。',
  });
}

async function sendOriginal(res: Response, ref: Parameters<typeof openKnowledgeOriginal>[0]) {
  const original = await openKnowledgeOriginal(ref);
  if (original.kind === 'pdf') await sendOriginalPdf(res, original);
  else res.set('Cache-Control', 'no-store').json(original);
}

export function registerKnowledgeRoutes(app: Express): void {
  app.get('/api/knowledge/onenote/sections', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { oneNoteSections } = await import('../knowledge/source-notes.js');
      res.json({ sections: await oneNoteSections() });
    } catch { res.status(503).json({ error: '请打开 Windows 桌面版 OneNote，确认笔记本已同步并解锁。' }); }
  });
  app.get('/api/knowledge/feishu/status', async (_req, res) => {
    const { feishuStatus } = await import('../knowledge/source-notes.js');
    res.set('Cache-Control', 'no-store').json(await feishuStatus());
  });
  app.get('/api/knowledge/citations/:sessionId/:messageId/:citationId/pdf', async (req, res) => {
    try {
      const { sessionId, messageId, citationId } = req.params;
      await sendOriginalPdf(res, await openCitationPdf(sessionId, messageId, citationId));
    } catch (err) { sendOriginalError(res, err); }
  });
  app.get('/api/knowledge/citations/:sessionId/:messageId/:citationId/original', async (req, res) => {
    try {
      const { sessionId, messageId, citationId } = req.params;
      await sendOriginal(res, savedKnowledgeCitation(sessionId, messageId, citationId));
    } catch (err) { sendOriginalError(res, err); }
  });
  app.post('/api/knowledge/preview', async (req, res) => {
    const { sessionId = '', token } = req.body ?? {};
    const pick = typeof sessionId === 'string' && typeof token === 'string' && knowledgePick(sessionId, token);
    if (!pick || pick.ref.sourceType !== 'native') {
      return res.status(404).json({ error: '搜索结果已失效，请重新检索。' });
    }
    try { await sendOriginal(res, pick.ref); }
    catch (err) { sendOriginalError(res, err); }
  });
  app.get('/api/knowledge/sources', (_req, res) => {
    try { res.json({ sources: listKnowledgeSources() }); }
    catch { res.status(500).json({ error: '资料来源清单无法读取' }); }
  });
  app.post('/api/knowledge/sources', (req, res) => {
    const { kind, path, label } = req.body ?? {};
    if (typeof kind !== 'string' || typeof path !== 'string' || (label !== undefined && typeof label !== 'string')) {
      return res.status(400).json({ error: '请指定来源类型和路径' });
    }
    try { return res.json({ source: addKnowledgeSource(kind,path,label) }); }
    catch (err) { return res.status(err instanceof SourceInputError ? err.status : 500).json({ error: (err as Error).message }); }
  });
  app.patch('/api/knowledge/sources/:id', (req, res) => {
    if (typeof req.body?.paused !== 'boolean') return res.status(400).json({ error: '请指定是否暂停检索' });
    try { return res.json({ source: pauseKnowledgeSource(req.params.id, req.body.paused) }); }
    catch (err) { return res.status(err instanceof SourceInputError ? err.status : 500).json({ error: (err as Error).message }); }
  });
  app.post('/api/knowledge/sources/:id/index', async (req, res) => {
    try { return res.json({ source: await indexKnowledgeSource(req.params.id) }); }
    catch (err) { return res.status(err instanceof SourceInputError ? err.status : 500).json({ error: (err as Error).message }); }
  });
  app.delete('/api/knowledge/sources/:id', (req, res) => {
    try { removeKnowledgeSource(req.params.id); return res.json({ ok: true }); }
    catch (err) { return res.status(err instanceof SourceInputError ? err.status : 500).json({ error: (err as Error).message }); }
  });
  app.post('/api/knowledge/native-search', async (req, res) => {
    const { query, sourceIds, limit = 6 } = req.body ?? {};
    const rawSources = req.body?.sources;
    // Accept selectors sent by earlier local clients at this boundary.
    const sources = Array.isArray(rawSources) ? rawSources.map(s =>
      s === 'onefind' ? 'materials' : s === 'scansci' ? 'papers' : s) : rawSources;
    if (typeof query !== 'string' || !query.trim() || query.trim().length > 2000) {
      return res.status(400).json({ error: '请输入 1 至 2000 字的检索内容' });
    }
    const validGroups = Array.isArray(sources) && sources.length > 0 && sources.length <= 2 &&
      sources.every(s => s === 'materials' || s === 'papers');
    const validIds = Array.isArray(sourceIds) && sourceIds.length > 0 && sourceIds.length <= 256 &&
      sourceIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 100);
    if ((sourceIds !== undefined && !validIds) || (sources !== undefined && !validGroups) || (!validIds && !validGroups)) {
      return res.status(400).json({ error: '请选择已绑定的资料来源' });
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      return res.status(400).json({ error: 'limit 应为 1 至 20 的整数' });
    }
    try {
      const result = await searchNativeSources({ query, sources, sourceIds, limit });
      const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
      const { forComposer, forPreview } = req.body;
      if (forPreview !== true && !(forComposer === true && sessionId)) return res.json(result);
      return res.json({ ...result, hits: result.hits.map(hit => ({
        ...hit, pickToken: issueKnowledgePick(sessionId, nativeCitationOf(hit)),
      })) });
    } catch {
      return res.status(500).json({ error: '本地知识库检索失败' });
    }
  });

  app.post('/api/knowledge/query', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      if (!query) return res.status(400).json({ error: '缺少 query' });
      const rawScope = typeof body.scope === 'string' ? body.scope : 'all';
      if (!SCOPES.has(rawScope as KnowledgeScope)) {
        return res.status(400).json({ error: 'scope 只允许 all / paper / session / memory' });
      }
      const rawKbScope = typeof body.kbScope === 'string' ? body.kbScope : 'workspace';
      if (!KB_SCOPES.has(rawKbScope as KbScope)) {
        return res.status(400).json({ error: 'kbScope 只允许 session / workspace / project / all' });
      }
      const sessionId =
        typeof body.sessionId === 'string' && body.sessionId.trim()
          ? body.sessionId.trim()
          : null;
      const limit = Number(body.limit) || 8;
      const revision = Number(body.revision) || undefined;
      const result = await queryKnowledge({
        query,
        sessionId,
        scope: rawScope as KnowledgeScope,
        limit,
        kbScope: rawKbScope as KbScope,
        revision,
        includeArchive: body.includeArchive === true,
        agent: typeof body.agent === 'string' ? body.agent : undefined,
        project: typeof body.project === 'string' ? body.project : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /** 历史 revision 快照列表（最新在前）。 */
  app.get('/api/knowledge/revisions', (_req, res) => {
    try {
      res.json({ revisions: listRevisionSnapshots() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /** 管理台/诊断用：当前发布 revision 与各来源规模。 */
  app.get('/api/knowledge/status', (_req, res) => {
    try {
      const stats = libraryStats();
      const mem = memorySummary();
      let kb: unknown = null;
      try {
        const status = knowledgeBaseStatus();
        kb = {
          chunkCount: status.chunkCount,
          sessionCount: status.sessionCount,
          vectorCount: status.vectorCount,
          scopePolicy: status.scopePolicy,
        };
      } catch {
        kb = null;
      }
      res.json({
        revision: getPaperRevision(),
        papers: stats.papers,
        spans: stats.spans,
        memories: mem,
        kb,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
