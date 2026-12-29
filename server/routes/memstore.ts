/**
 * 记忆治理 API（Clab v1 Memory Store）。
 *
 * 端点：
 *   GET  /api/memstore/summary                状态/类型/作用域统计
 *   GET  /api/memstore                        列表（status/scope/type/q）
 *   GET  /api/memstore/:id/evidence           某条记忆的证据链
 *   POST /api/memstore/:id/approve            批准候选
 *   POST /api/memstore/:id/reject             拒绝候选
 *   POST /api/memstore/:id/supersede          用新断言取代旧记忆
 *   POST /api/memstore/:id/delete-preference  删除一条助理私有偏好及其修订
 *   GET  /api/memstore/conflicts              冲突队列
 *   POST /api/memstore/conflicts/:id/resolve  裁决冲突（keep=a|b|both）
 *   POST /api/memstore/reflect                触发反思（全量增量 / 单会话）
 *   GET  /api/memstore/context                预览某 intent 的注入内容
 *
 * 所有路由挂在 /api 下，继承 local token 鉴权。
 */

import type { Express } from 'express';
import { ASSISTANT_MEMORY_LIMIT } from '../../shared/assistant-session.js';
import { assistantMemoryScope, assistantPreferencePlan, deleteAssistantPreference, preferenceSubject } from '../assistant-memory.js';
import { temporaryInstruction } from '../assistant/observations.js';
import { getSession, updateSession } from '../db.js';
import { registry } from '../agents/registry.js';
import { isSessionWorkActive } from '../run-hub.js';
import { redactForStorage } from '../kb/redact.js';
import {
  approveMemory,
  getEvidence,
  getMemory,
  listConflicts,
  listMemories,
  memorySummary,
  rejectMemory,
  resolveConflict,
  supersedeMemory,
  createMemory,
  invalidateMemory,
  type MemoryScope,
  type MemoryStatus,
  type MemoryType,
} from '../memstore/store.js';
import { getPaper } from '../library/store.js';
import { reflect } from '../memstore/reflector.js';
import { runConsolidation, lastConsolidation } from '../memstore/consolidate.js';
import { buildMemoryInjection, type MemoryIntent } from '../memstore/injector.js';

// A resumed native thread can still contain the previous preference even after an edit.
function resetAssistantThread() {
  const session = getSession(assistantMemoryScope.scopeKey);
  if (!session) return;
  updateSession(session.id, { sdk_session_id: null, sdk_thread_permission: null });
  if (session.agent_id) void registry.getProvider(session.agent_id)?.resetSession?.(session.id);
}

export function registerMemstoreRoutes(app: Express): void {
  app.get('/api/memstore/summary', (_req, res) => {
    try {
      res.json({ ...memorySummary(), lastConsolidation: lastConsolidation() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/memstore', (req, res) => {
    try {
      const status = typeof req.query.status === 'string' ? (req.query.status as MemoryStatus | 'all') : 'all';
      const scope = typeof req.query.scope === 'string' ? (req.query.scope as MemoryScope) : undefined;
      const type = typeof req.query.type === 'string' ? (req.query.type as MemoryType) : undefined;
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const scopeKey = typeof req.query.scopeKey === 'string' ? req.query.scopeKey : undefined;
      const limit = Number(req.query.limit) || 100;
      res.json({ memories: listMemories({ status, scope, scopeKey, type, q, limit }) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/memstore/conflicts', (_req, res) => {
    try {
      res.json({ conflicts: listConflicts(true) });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/memstore/context', (req, res) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      const intent = (typeof req.query.intent === 'string' ? req.query.intent : 'startup') as MemoryIntent;
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const injection = buildMemoryInjection({ cwd, intent, query: q });
      res.json({ injection });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Keep the draft out of URLs, saved messages and context manifests.
  app.post('/api/memstore/assistant/preview', (req, res) => {
    const query = req.body?.request;
    if (typeof query !== 'string' || query.length > 1500) return res.status(400).json({ error: '预览提问请控制在 1500 字内。' });
    try {
      res.set('Cache-Control', 'no-store').json({ memories: assistantPreferencePlan(query.trim()).preview() });
    } catch {
      res.status(500).json({ error: '暂时无法预览，请稍后重试。' });
    }
  });

  /**
   * 论文句子不是记忆。
   *
   * 证据句子属于 library（知识/证据层），memory 只存「关于用户/项目/偏好/
   * 决策」的稳定陈述。把一句话一键晋升为记忆会同时污染两边：记忆里混进
   * 论文原文，而论文证据也失去了可追溯的出处。记忆需要引用论文证据时，走
   * evidence_link 的 paper_id/span_id（由会话反思或人工创建记忆时附带），
   * 而不是反过来从论文生成记忆。
   */

  /** 手动添加一条记忆（候选态，需审批后才生效）。 */
  app.post('/api/memstore', (req, res) => {
    try {
      const b = req.body ?? {};
      const type = typeof b.type === 'string' ? (b.type as MemoryType) : 'fact';
      const scope = typeof b.scope === 'string' ? (b.scope as MemoryScope) : 'project';
      const claim = typeof b.claim === 'string' ? b.claim.trim() : '';
      const convKey = typeof b.convKey === 'string' ? b.convKey : '';
      if (!claim) return res.status(400).json({ error: '缺少 claim' });
      if (!convKey) return res.status(400).json({ error: '缺少证据来源 convKey（记忆必须有证据）' });
      const mem = createMemory({
        type,
        scope,
        scopeKey: typeof b.scopeKey === 'string' ? b.scopeKey : null,
        claim,
        confidence: 0.8,
        author: 'user',
        volatility: 'slow',
        evidence: [{ convKey, quote: typeof b.evidence === 'string' ? b.evidence : claim }],
        tags: ['manual'],
      });
      if (!mem) return res.status(400).json({ error: '创建失败（重复或缺少必填）' });
      res.json({ ok: true, memory: mem });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/memstore/:id/evidence', (req, res) => {
    try {
      const m = getMemory(req.params.id ?? '');
      if (!m) return res.status(404).json({ error: '记忆不存在' });
      const evidence = getEvidence(m.id).map(e => ({
        ...e,
        paper_title: e.paper_id ? (getPaper(e.paper_id).paper?.title ?? null) : null,
      }));
      res.json({ memory: m, evidence });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/memstore/:id/approve', (req, res) => {
    try {
      const by = typeof req.body?.by === 'string' ? req.body.by : 'user';
      const m = approveMemory(req.params.id ?? '', by);
      if (m?.status === 'conflicted') return res.status(409).json({ error: '请先处理记忆冲突。', code: 'MEMORY_CONFLICT' });
      if (!m) return res.status(400).json({ error: '无法批准（不存在或缺少证据）' });
      res.json({ ok: true, memory: m });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/memstore/:id/invalidate', (req, res) => {
    try {
      const row = getMemory(req.params.id ?? '');
      const assistant = row?.scope === assistantMemoryScope.scope && row.scope_key === assistantMemoryScope.scopeKey;
      if (assistant && isSessionWorkActive(assistantMemoryScope.scopeKey, true)) return res.status(409).json({ error: '请等助理完成本轮回复再修改记忆。' });
      const by = typeof req.body?.by === 'string' ? req.body.by : 'user';
      const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
      const m = invalidateMemory(req.params.id ?? '', by, note);
      if (!m) return res.status(404).json({ error: '记忆不存在' });
      if (assistant) resetAssistantThread();
      res.json({ ok: true, memory: m });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/memstore/:id/delete-preference', (req, res) => {
    try {
      if (isSessionWorkActive(assistantMemoryScope.scopeKey, true)) return res.status(409).json({ error: '请等助理完成本轮回复再删除记忆。' });
      if (!deleteAssistantPreference(req.params.id)) return res.status(409).json({ error: '此偏好已更新或不可删除，请刷新后再试。' });
      resetAssistantThread();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/memstore/consolidate', (_req, res) => {
    try {
      res.json({ ok: true, summary: runConsolidation() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/memstore/:id/reject', (req, res) => {
    try {
      const by = typeof req.body?.by === 'string' ? req.body.by : 'user';
      const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
      const m = rejectMemory(req.params.id ?? '', by, note);
      if (!m) return res.status(404).json({ error: '记忆不存在' });
      res.json({ ok: true, memory: m });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/memstore/:id/supersede', (req, res) => {
    try {
      const claim = typeof req.body?.claim === 'string' ? req.body.claim.trim() : '';
      const evidenceText = typeof req.body?.evidence === 'string' ? req.body.evidence : '';
      const convKey = typeof req.body?.convKey === 'string' ? req.body.convKey : '';
      if (!claim) return res.status(400).json({ error: '请输入修改后的记忆。' });
      const old = getMemory(req.params.id ?? '');
      if (!old) return res.status(404).json({ error: '记忆不存在' });
      const assistantEdit = old.scope === assistantMemoryScope.scope && old.scope_key === assistantMemoryScope.scopeKey;
      if (!convKey && !assistantEdit) return res.status(400).json({ error: '缺少证据来源 convKey' });
      if (assistantEdit) {
        if (isSessionWorkActive(assistantMemoryScope.scopeKey, true)) return res.status(409).json({ error: '请等助理完成本轮回复再修改记忆。' });
        if (old.status !== 'active') return res.status(409).json({ error: '这条记忆已更新或停用，请刷新后再试。' });
        if (temporaryInstruction(claim)) return res.status(400).json({ error: '临时要求请直接写在提问中。原偏好已保留。' });
        if (claim.length > ASSISTANT_MEMORY_LIMIT) return res.status(400).json({ error: `一条记忆最多 ${ASSISTANT_MEMORY_LIMIT} 个字。` });
        if (redactForStorage(claim).redactedCount) return res.status(400).json({ error: '请去掉凭据信息再保存。' });
        if (old.claim === claim) return res.json({ ok: true, old, created: old });
      }
      const evidence = assistantEdit ? [
        ...getEvidence(old.id).filter(item => !item.conv_key.startsWith('manual:')).map(item => ({
          convKey: item.conv_key, msgSeq: item.msg_seq, quote: item.quote, paperId: item.paper_id, spanId: item.span_id,
        })),
        { convKey: 'manual:assistant-memory-edit', quote: claim },
      ] : [{ convKey, quote: evidenceText || claim }];
      const r = supersedeMemory(
        old.id,
        {
          type: old.type,
          scope: old.scope,
          scopeKey: old.scope_key,
          subject: assistantEdit ? preferenceSubject(claim, old.subject) : old.subject,
          claim,
          confidence: assistantEdit ? 1 : 0.7,
          author: 'user',
          volatility: (old.volatility as 'stable' | 'slow' | 'fast') ?? 'slow',
          evidence,
          status: assistantEdit ? 'active' : 'candidate',
        },
        'user'
      );
      if (assistantEdit && !r.created) return res.status(409).json({ error: '已有相同的记忆，原条目仍在使用。' });
      if (assistantEdit) resetAssistantThread();
      res.json({ ok: !!r.created, old: r.old, created: r.created });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/memstore/conflicts/:id/resolve', (req, res) => {
    try {
      const keep = req.body?.keep === 'a' || req.body?.keep === 'b' || req.body?.keep === 'both' ? req.body.keep : null;
      if (!keep) return res.status(400).json({ error: 'keep 必须是 a/b/both' });
      const ok = resolveConflict(req.params.id ?? '', keep, 'user');
      if (!ok) return res.status(400).json({ error: '冲突不存在或已解决' });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/memstore/reflect', (req, res) => {
    try {
      const convKey = typeof req.body?.convKey === 'string' ? req.body.convKey : undefined;
      const project = typeof req.body?.project === 'string' ? req.body.project : undefined;
      const summary = reflect({ convKey, project });
      res.json({ ok: true, summary });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
