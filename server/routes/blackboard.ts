/**
 * S2：任务黑板查询 / 手动钉条接口。
 *
 *   GET  /api/blackboard?sessionId=...&history=1   最新黑板（可选版本历史）
 *   POST /api/blackboard/pin                       用户手动钉一条（决策/未决/备注）
 */

import type { Express } from 'express';
import { getSession, listGroupStateVersions } from '../db.js';
import { archiveBlackboardToMemory, getTaskBlackboard, pinToBlackboard, resolveTaskBlackboard } from '../blackboard.js';

export function registerBlackboardRoutes(app: Express): void {
  app.get('/api/blackboard', (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
      if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' });
      const state = getTaskBlackboard(sessionId);
      const withHistory = req.query.history === '1' || req.query.history === 'true';
      res.json({
        state,
        versions: withHistory ? listGroupStateVersions(sessionId, 10) : undefined,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/blackboard/resolve', (req, res) => {
    const { sessionId, version } = req.body ?? {};
    if (typeof sessionId !== 'string' || !Number.isSafeInteger(version) || version < 1) return res.sendStatus(400);
    if (getSession(sessionId)?.kind !== 'group') return res.sendStatus(404);
    const state = resolveTaskBlackboard(sessionId, version);
    if (!state) return res.sendStatus(409);
    res.json({ state });
  });

  app.post('/api/blackboard/archive', (req, res) => {
    try {
      const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
      if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' });
      const session = getSession(sessionId);
      if (!session) return res.status(404).json({ error: '会话不存在' });
      const result = archiveBlackboardToMemory(sessionId, session.cwd || null);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/blackboard/pin', (req, res) => {
    try {
      const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
      const kind = req.body?.kind;
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' });
      if (!text) return res.status(400).json({ error: '缺少 text' });
      if (kind !== 'decision' && kind !== 'question' && kind !== 'note') {
        return res.status(400).json({ error: 'kind 必须是 decision/question/note' });
      }
      const state = pinToBlackboard(sessionId, kind, text, 'user');
      res.json({ ok: true, state });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
