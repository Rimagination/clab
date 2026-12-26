/**
 * A224：定时派活（HTTP 面）。
 *
 * F0-02②：从 server/index.ts 原样迁出，行为零改动。
 * /api/schedules 前缀与 /api/sessions 互不吞并，注册位置只求可读性。
 * 调度器本体（startScheduler/stopScheduler 的启动接线）仍在 index.ts。
 */

import type { Express } from 'express';
import { pipeline } from 'node:stream/promises';
import * as db from '../db.js';
import type { ScheduleOptions } from '../../shared/schedule.js';
import {
  artifactsForScheduleRun,
  createSchedule,
  deleteSchedule,
  listSchedules,
  resumeScheduleRun,
  runScheduleNow,
  scheduleAttention,
  scheduleView,
  updateSchedule,
} from '../scheduler.js';
import { readScheduleArtifact } from '../turn-files.js';
import { nextScheduleAt, readScheduleTiming } from '../schedule-time.js';

export function registerScheduleRoutes(app: Express): void {
  app.get('/api/schedules/targets', (_req, res) => {
    res.json({ sessions: db.getAllSessions().filter(session => !session.archived_at && session.cwd &&
      session.scenario_id !== 'image' && (session.kind === 'group' || session.agent_id)).map(session => ({
      id: session.id, title: session.title, cwd: session.cwd, kind: session.kind,
    })) });
  });
  app.get('/api/schedules/attention', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ items: scheduleAttention() });
  });
  app.get('/api/schedules/:id/runs/:runId/artifacts/:artifactId', async (req, res) => {
    const task = listSchedules().find(entry => entry.id === req.params.id);
    const run = task?.runs?.find(entry => entry.id === req.params.runId);
    if (!task || !run || !artifactsForScheduleRun(task, run).some(file => file.id === req.params.artifactId)) return res.sendStatus(404);
    const file = await readScheduleArtifact(run.sessionId ?? task.sessionId, req.params.artifactId);
    if (!file) return res.status(409).json({ error: '文件已移动、变更，或超过 64 MB。请到远程工作区查看。' });
    res.attachment(file.path.split('/').at(-1)).set({ 'Content-Type': 'application/octet-stream',
      'Content-Length': String(file.size), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    await pipeline(file.stream, res).catch(() => {});
  });
  app.get("/api/schedules", (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
      const tasks = listSchedules(sessionId).map(scheduleView);
      res.json({ tasks, supportsScheduleModes: true, timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone });
    } catch (error: any) {
      console.error("[Scheduler] List error:", error);
      res.status(500).json({ error: error?.message || "获取定时任务失败" });
    }
  });

  // 预览未来几次触发：表单里选完表达式立即看到「下一次是几点」，用户不必心算 cron
  app.post("/api/schedules/preview", (req, res) => {
    try {
      const timing = readScheduleTiming(req.body?.timing, req.body?.cron);
      const anchor = Date.now();
      let cursor = anchor;
      const runs: string[] = [];
      for (let i = 0; i < 3; i++) {
        const next = nextScheduleAt(timing, cursor, anchor);
        if (!next) break;
        runs.push(new Date(next).toISOString());
        cursor = next;
      }
      res.json({ runs, nextRunAt: runs[0] ?? null, ...(runs.length ? {} : { error: '请选择未来的运行时间，或检查 Cron 日期组合' }) });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message, runs: [] });
    }
  });

  app.post("/api/schedules", (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sessionId = String(body.sessionId ?? '');
      if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' });
      const session = db.getSession(sessionId);
      if (!session) return res.status(404).json({ error: '会话不存在' });
      const result = createSchedule(
        {
          sessionId,
          ...readOptions(body),
          prompt: String(body.prompt ?? ''),
          steps: body.steps,
          cron: typeof body.cron === 'string' ? body.cron : undefined,
          timing: body.timing,
          enabled: body.enabled !== false,
          catchUp: body.catchUp === true,
          agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
        },
        session
      );
      if ('error' in result) return res.status(400).json({ error: result.error });
      res.json({ task: scheduleView(result) });
    } catch (error: any) {
      console.error("[Scheduler] Create error:", error);
      res.status(500).json({ error: error?.message || "创建定时任务失败" });
    }
  });

  app.patch("/api/schedules/:id", (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const task = updateSchedule(req.params.id, {
        ...readOptions(body),
        ...(body.prompt !== undefined ? { prompt: String(body.prompt) } : {}),
        steps: body.steps,
        ...(body.cron !== undefined ? { cron: String(body.cron) } : {}),
        timing: body.timing,
        ...(body.enabled !== undefined ? { enabled: body.enabled === true } : {}),
        ...(body.catchUp !== undefined ? { catchUp: body.catchUp === true } : {}),
      });
      if (!task) return res.status(404).json({ error: '定时任务不存在或参数非法' });
      if ('error' in task) return res.status(400).json(task);
      res.json({ task: scheduleView(task) });
    } catch (error: any) {
      console.error("[Scheduler] Patch error:", error);
      res.status(500).json({ error: error?.message || "修改定时任务失败" });
    }
  });

  app.post("/api/schedules/:id/run", (req, res) => {
    const result = runScheduleNow(req.params.id);
    if ('error' in result) return res.status(result.status).json({ error: result.error });
    res.status(202).json(result);
  });

  app.post('/api/schedules/:id/runs/:runId/resume', (req, res) => {
    const result = resumeScheduleRun(req.params.id, req.params.runId);
    if ('error' in result) return res.status(result.status).json({ error: result.error });
    res.status(202).json(result);
  });

  app.delete("/api/schedules/:id", (req, res) => {
    try {
      const removed = deleteSchedule(req.params.id);
      if (!removed) return res.status(404).json({ error: '定时任务不存在' });
      res.json({ ok: true });
    } catch (error: any) {
      console.error("[Scheduler] Delete error:", error);
      res.status(500).json({ error: error?.message || "删除定时任务失败" });
    }
  });
}

// Only these settings may cross the API. Validation lives in the scheduler.
function readOptions(body: Record<string, unknown>): ScheduleOptions {
  const { name, mode, notifyOnFailureOnly } = body;
  return { name, mode, notifyOnFailureOnly } as ScheduleOptions;
}
