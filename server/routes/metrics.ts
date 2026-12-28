/**
 * S6：评估指标接口。
 *
 *   GET /api/metrics/overview   一次返回全部指标（只读、零模型调用）
 *
 * 前端评估面板按需拉取；数据量级都是本地 SQL 聚合，毫秒级。
 */

import type { Express } from 'express';
import { computeAgentCardStats, computeMetrics, computeWorkActivity } from '../metrics.js';
import { readAgentQuotaGroups } from '../agents/quota-registry.js';
import { loadHiddenAgentIds } from '../agents/hiddenAgents.js';
import { registry } from '../agents/registry.js';
import { readUsageDashboard } from '../usage-dashboard.js';
import { beginUsageImport, usageState } from '../library/usage-bootstrap.js';
import { USAGE_DIMENSIONS, USAGE_WINDOWS } from '../../shared/usage-dashboard.js';

export function registerMetricsRoutes(app: Express): void {
  app.get('/api/agents/:agentId/card-stats', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json(computeAgentCardStats(req.params.agentId));
    } catch {
      res.status(500).json({ error: 'stats_unavailable' });
    }
  });

  app.post('/api/metrics/usage/initialize', (_req, res) => {
    try {
      res.status(202).json({ localState: beginUsageImport(true) });
    } catch { res.status(500).json({ error: 'usage_initialization_failed' }); }
  });

  app.get('/api/metrics/usage', (req, res) => {
    const days = USAGE_WINDOWS.find(value => String(value) === req.query.days) ?? 7;
    const { model, channel, group, scope, period } = req.query;
    const dimension = USAGE_DIMENSIONS.find(value => value === req.query.dimension) ?? 'model';
    res.set('Cache-Control', 'no-store');
    try {
      const dashboard = readUsageDashboard(days, typeof model === 'string' ? model : undefined,
        typeof channel === 'string' ? channel : undefined, Date.now(), dimension,
        typeof group === 'string' ? group : undefined, scope === 'local' || scope === 'clab' ? scope : 'all',
        period === 'day' || period === 'week' || period === 'month' ? period : 'auto');
      res.json({ ...dashboard, localState: usageState() });
    } catch {
      res.sendStatus(500);
    }
  });

  app.get('/api/metrics/quotas', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const passive = req.query.passive === '1';
    const hidden = new Set(passive ? loadHiddenAgentIds() : []);
    const members = registry.list().filter(a => !passive || (a.status.availability === 'ready' && !hidden.has(a.id)));
    if (req.query.stream === '1') {
      res.set('Content-Type', 'text/event-stream; charset=utf-8');
      res.set('X-Accel-Buffering', 'no');
      res.flushHeaders();
      const send = (payload: object) => {
        if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      try {
        await readAgentQuotaGroups(members, req.query.refresh === '1', group => send({ group }), {dashboard:true,passive});
        send({ done: true });
      } catch {
        send({ error: true });
      } finally {
        if (!res.destroyed) res.end();
      }
      return;
    }
    try {
      res.json({ groups: await readAgentQuotaGroups(members, req.query.refresh === '1', undefined, {dashboard:true,passive}) });
    } catch {
      res.sendStatus(500);
    }
  });

  app.get('/api/metrics/activity', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json({ days: computeWorkActivity() });
    } catch {
      res.sendStatus(500);
    }
  });

  app.get('/api/metrics/overview', (_req, res) => {
    try {
      res.json(computeMetrics());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
}
