/**
 * S6：评估指标聚合（只读）。
 *
 * 数据全部来自已有的本地库，不发起任何模型调用：
 *   - chat.db：sessions / messages / runs / agent_messages / group_state / run_checkpoints
 *   - memory.db：memory / evidence_link / conflict / context_manifest
 *
 * 指标定义（与设计文档对齐）：
 *   - 任务成功率：runs.status = finished / 全部 runs
 *   - 升级率：有 escalate 信封的会话 / 群聊会话
 *   - 每任务成本：group 会话的 messages.tokens 之和均值（有数据才算）
 *   - 重复解释率（北极星近似）：用户消息规范化后出现在≥2 个会话中的占比
 *   - 记忆证据覆盖率 / 审批通过率 / 冲突未决率 / 过期率
 *   - 注入成本：context_manifest 的 tokens 均值（按 intent）
 */

import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { localHistory, repetitionCounts } from './library/history-metrics.js';
import { dataDirPath } from './paths.js';
import type { WorkActivityDay } from '../shared/work-activity.js';

function openRo(p: string): DatabaseSync | null {
  try {
    if (!fs.existsSync(p)) return null;
    return new DatabaseSync(p, { readOnly: true });
  } catch {
    return null;
  }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(name) as
      | { name?: string }
      | undefined;
    return !!row?.name;
  } catch {
    return false;
  }
}

export function computeWorkActivity(): WorkActivityDay[] {
  const chat = openRo(path.join(dataDirPath, 'chat.db'));
  if (!chat) throw new Error('Work activity database is unavailable');
  try {
    const calendar = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
    const cursor = new Date();
    cursor.setDate(cursor.getDate() - 83);
    cursor.setHours(0, 0, 0, 0);
    const since = cursor.getTime() / 1000;
    const days = new Map<string, { userMessages: number; completedRuns: number; sessions: Set<string> }>();
    for (let i = 0; i < 84; i++) {
      days.set(calendar.format(cursor), { userMessages: 0, completedRuns: 0, sessions: new Set() });
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
    }

    // Group days in Node's local time zone, which also honors IANA TZ values on Windows.
    const events = chat.prepare(`
      WITH activity(at, sessionId, completed) AS (
        SELECT unixepoch(created_at), session_id, 0 FROM messages WHERE role = 'user'
        UNION ALL
        SELECT unixepoch(finished_at), session_id, 1 FROM runs WHERE status = 'finished'
      )
      SELECT at, sessionId, completed FROM activity WHERE at >= ? AND at < ?
    `).iterate(since, cursor.getTime() / 1000) as unknown as Iterable<{
      at: number; sessionId: string | null; completed: 0 | 1;
    }>;
    for (const event of events) {
      const day = days.get(calendar.format(event.at * 1000));
      if (!day) continue;
      day.completedRuns += event.completed;
      day.userMessages += 1 - event.completed;
      if (event.sessionId) day.sessions.add(event.sessionId);
    }
    const local = localHistory(chat);
    for (const event of [...local.users, ...local.turns]) {
      if (event.at === null || event.at < since * 1000 || event.at >= cursor.getTime()) continue;
      const day = days.get(calendar.format(event.at));
      if (!day) continue;
      if ('agent' in event) day.completedRuns++;
      else day.userMessages++;
      day.sessions.add(event.session);
    }
    return [...days].map(([date, { userMessages, completedRuns, sessions }]) => ({
      date, userMessages, completedRuns, activeSessions: sessions.size,
    }));
  } finally {
    chat.close();
  }
}

export interface AgentCardStats {
  turns: number;
  avgMs: number | null;
  sampleN: number;
  week: number;
}

/** 合并已完成运行与本机已回复轮次，耗时只使用有计时的样本。 */
export function computeAgentCardStats(agentId: string): AgentCardStats {
  const empty: AgentCardStats = { turns: 0, avgMs: null, sampleN: 0, week: 0 };
  if (!agentId || !agentId.trim()) return empty;
  const chat = openRo(path.join(dataDirPath, 'chat.db'));
  if (!chat) return empty;
  try {
    if (!tableExists(chat, 'runs')) return empty;
    const id = agentId.trim();
    const total = chat
      .prepare("SELECT COUNT(*) n FROM runs WHERE agent_id = ? AND status = 'finished'")
      .get(id) as { n?: number } | undefined;
    const monday = new Date();
    monday.setHours(0, 0, 0, 0);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    const weekRow = chat
      .prepare("SELECT COUNT(*) n FROM runs WHERE agent_id = ? AND status = 'finished' AND unixepoch(finished_at) >= ?")
      .get(id, monday.getTime() / 1000) as { n?: number } | undefined;
    const recent = chat
      .prepare(`SELECT unixepoch(finished_at)*1000 AS at, (julianday(finished_at) - julianday(started_at)) * 86400000 AS ms
        FROM runs WHERE agent_id = ? AND status = 'finished' AND finished_at IS NOT NULL AND julianday(finished_at)>=julianday(started_at)
        ORDER BY finished_at DESC LIMIT 20`)
      .all(id) as unknown as Array<{ ms: number; at: number }>;
    const local = localHistory(chat).turns.filter(t => t.agent === id);
    for (const row of local) {
      if (row.durationMs != null && row.at != null) recent.push({ ms: row.durationMs, at: row.at });
    }
    const samples = recent.sort((a, b) => b.at - a.at).slice(0, 20).map(r => r.ms);
    return {
      turns: num(total?.n) + local.length,
      avgMs: samples.length ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length) : null,
      sampleN: samples.length,
      week: num(weekRow?.n) + local.filter(t => t.at != null && t.at >= monday.getTime() && t.at <= Date.now()).length,
    };
  } catch {
    return empty;
  } finally {
    chat.close();
  }
}

export interface MetricsOverview {
  generatedAt: string;
  imported: { sessions: number; userMessages: number; turns: number; withTokens: number };
  sessions: { total: number; direct: number; group: number };
  tasks: {
    runsTotal: number;
    runsFinished: number;
    successRate: number;
    escalateSessions: number;
    escalateRate: number;
    avgTurnsPerGroup: number;
  };
  cost: {
    totalMessageTokens: number;
    avgTokensPerGroupSession: number;
    sessionsWithUsage: number;
  };
  memory: {
    total: number;
    byStatus: Record<string, number>;
    evidenceCoverage: number;
    approvalRate: number;
    conflictOpen: number;
    conflictTotal: number;
    expiredRate: number;
    injectAvgTokens: Record<string, number>;
  };
  collaboration: {
    envelopes: number;
    byIntent: Record<string, number>;
    checkpoints: number;
    blackboardSessions: number;
    stalledSessions: number;
  };
  repetition: {
    userMessages: number;
    repeatedAcrossSessions: number;
    rate: number;
  };
}

export function computeMetrics(): MetricsOverview {
  const chat = openRo(path.join(dataDirPath, 'chat.db'));
  const mem = openRo(path.join(dataDirPath, 'memory.db'));
  const out: MetricsOverview = {
    generatedAt: new Date().toISOString(),
    imported: { sessions: 0, userMessages: 0, turns: 0, withTokens: 0 },
    sessions: { total: 0, direct: 0, group: 0 },
    tasks: { runsTotal: 0, runsFinished: 0, successRate: 0, escalateSessions: 0, escalateRate: 0, avgTurnsPerGroup: 0 },
    cost: { totalMessageTokens: 0, avgTokensPerGroupSession: 0, sessionsWithUsage: 0 },
    memory: {
      total: 0,
      byStatus: {},
      evidenceCoverage: 0,
      approvalRate: 0,
      conflictOpen: 0,
      conflictTotal: 0,
      expiredRate: 0,
      injectAvgTokens: {},
    },
    collaboration: { envelopes: 0, byIntent: {}, checkpoints: 0, blackboardSessions: 0, stalledSessions: 0 },
    repetition: { userMessages: 0, repeatedAcrossSessions: 0, rate: 0 },
  };

  try {
    if (chat) {
      const local = localHistory(chat);
      const metered = local.turns.filter(t => t.tokens != null);
      out.imported = { sessions: local.sessions.size, userMessages: local.users.length, turns: local.turns.length, withTokens: metered.length };
      // 会话
      if (tableExists(chat, 'sessions')) {
        const r = chat
          .prepare("SELECT COUNT(*) n, SUM(CASE WHEN kind='group' THEN 1 ELSE 0 END) g FROM sessions")
          .get() as { n?: number; g?: number };
        out.sessions.total = num(r?.n) + local.sessions.size;
        out.sessions.group = num(r?.g);
        out.sessions.direct = out.sessions.total - out.sessions.group;
      }
      // runs 成功率
      if (tableExists(chat, 'runs')) {
        const r = chat
          .prepare(
            "SELECT COUNT(*) n, SUM(CASE WHEN status='finished' THEN 1 ELSE 0 END) f FROM runs"
          )
          .get() as { n?: number; f?: number };
        out.tasks.runsTotal = num(r?.n);
        out.tasks.runsFinished = num(r?.f);
        out.tasks.successRate = out.tasks.runsTotal ? out.tasks.runsFinished / out.tasks.runsTotal : 0;
      }
      // 信封
      if (tableExists(chat, 'agent_messages')) {
        const rows = chat.prepare('SELECT intent, COUNT(*) n FROM agent_messages GROUP BY intent').all() as Array<{
          intent: string;
          n: number;
        }>;
        for (const row of rows) {
          out.collaboration.byIntent[row.intent] = num(row.n);
          out.collaboration.envelopes += num(row.n);
        }
        // 升级率（会话维度）
        if (out.sessions.group > 0) {
          const r = chat
            .prepare(
              `SELECT COUNT(DISTINCT session_id) n FROM agent_messages WHERE intent='escalate'`
            )
            .get() as { n?: number };
          out.tasks.escalateSessions = num(r?.n);
          out.tasks.escalateRate = out.tasks.escalateSessions / out.sessions.group;
        }
        // 群聊平均回合数（dispatch 信封数/群会话）
        if (out.sessions.group > 0) {
          const r = chat
            .prepare(
              `SELECT COUNT(*) n FROM agent_messages WHERE intent IN ('dispatch','handoff')`
            )
            .get() as { n?: number };
          out.tasks.avgTurnsPerGroup = num(r?.n) / out.sessions.group;
        }
      }
      // 成本
      if (tableExists(chat, 'messages')) {
        const r = chat.prepare('SELECT SUM(tokens) t, COUNT(DISTINCT session_id) s FROM messages WHERE tokens IS NOT NULL').get() as {
          t?: number;
          s?: number;
        };
        out.cost.totalMessageTokens = num(r?.t) + metered.reduce((sum, t) => sum + t.tokens!, 0);
        const covered = new Set(chat.prepare('SELECT DISTINCT session_id FROM messages WHERE tokens IS NOT NULL AND session_id IS NOT NULL')
          .all().map(r => String(r.session_id)));
        for (const t of metered) covered.add(t.session);
        out.cost.sessionsWithUsage = covered.size;
        // 群会话平均
        const g = chat
          .prepare(
            `SELECT AVG(t) a FROM (
               SELECT m.session_id, SUM(m.tokens) t
               FROM messages m JOIN sessions s ON s.id = m.session_id
               WHERE s.kind='group' AND m.tokens IS NOT NULL
               GROUP BY m.session_id
             )`
          )
          .get() as { a?: number };
        out.cost.avgTokensPerGroupSession = num(g?.a);
      }
      // 检查点 / 黑板
      if (tableExists(chat, 'run_checkpoints')) {
        out.collaboration.checkpoints = num(
          (chat.prepare('SELECT COUNT(*) n FROM run_checkpoints').get() as { n?: number })?.n
        );
      }
      if (tableExists(chat, 'group_state')) {
        const r = chat
          .prepare('SELECT COUNT(DISTINCT session_id) n, SUM(CASE WHEN stall_count>=2 THEN 1 ELSE 0 END) st FROM group_state')
          .get() as { n?: number; st?: number };
        out.collaboration.blackboardSessions = num(r?.n);
        out.collaboration.stalledSessions = num(r?.st);
      }
      // 重复解释率（用户消息跨会话重复的近似）
      if (tableExists(chat, 'messages')) {
        out.repetition = repetitionCounts(chat, local);
      }
    }
  } catch {
    /* 单项失败保留默认 */
  } finally {
    try {
      chat?.close();
    } catch {
      /* ignore */
    }
  }

  try {
    if (mem) {
      if (tableExists(mem, 'memory')) {
        const rows = mem.prepare('SELECT status, COUNT(*) n FROM memory GROUP BY status').all() as Array<{
          status: string;
          n: number;
        }>;
        for (const row of rows) {
          out.memory.byStatus[row.status] = num(row.n);
          out.memory.total += num(row.n);
        }
        const total = out.memory.total;
        const withEvidence = num(
          (
            mem
              .prepare(
                'SELECT COUNT(DISTINCT memory_id) n FROM evidence_link'
              )
              .get() as { n?: number }
          )?.n
        );
        // 覆盖率按「有证据的记忆数 / 记忆总数」；严格口径是看每条是否有，
        // 这里用 distinct evidence 的 memory_id 与总数（近似足够）。
        out.memory.evidenceCoverage = total ? Math.min(withEvidence / total, 1) : 0;
        const approved = num(out.memory.byStatus['active']);
        const rejected = num(out.memory.byStatus['rejected']);
        out.memory.approvalRate = approved + rejected ? approved / (approved + rejected) : 0;
        const expired = num(out.memory.byStatus['expired']);
        out.memory.expiredRate = total ? expired / total : 0;
      }
      if (tableExists(mem, 'conflict')) {
        const r = mem
          .prepare("SELECT COUNT(*) n, SUM(CASE WHEN status='open' THEN 1 ELSE 0 END) o FROM conflict")
          .get() as { n?: number; o?: number };
        out.memory.conflictTotal = num(r?.n);
        out.memory.conflictOpen = num(r?.o);
      }
      if (tableExists(mem, 'context_manifest')) {
        const rows = mem
          .prepare('SELECT intent, AVG(tokens) a FROM context_manifest GROUP BY intent')
          .all() as Array<{ intent: string; a: number }>;
        for (const row of rows) out.memory.injectAvgTokens[row.intent] = Math.round(num(row.a));
      }
    }
  } catch {
    /* 单项失败保留默认 */
  } finally {
    try {
      mem?.close();
    } catch {
      /* ignore */
    }
  }

  return out;
}
