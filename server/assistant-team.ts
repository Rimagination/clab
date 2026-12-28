import { createHash, randomUUID } from 'node:crypto';
import { ASSISTANT_SESSION_ID, ASSISTANT_SESSION_TITLE } from '../shared/assistant-session.js';
import type { AssistantTeamChoice, AssistantTeamPreview } from '../shared/assistant-team.js';
import { groupReplyOwnerOf } from '../shared/group-reply-owner.js';
import { parseOrchestrationMode, usesGroupModelDefaults } from '../shared/orchestration.js';
import { isPermissionMode } from '../shared/scenarios.js';
import { registry } from './agents/registry.js';
import { getAllSessions, getSession, type DbSession } from './db.js';
import { activeBlueprint, groupModelSettings } from './team-blueprints.js';
import { TeamBudget, teamLimitView } from './team-budget.js';
import { inspectTeamRepository } from './team-checks.js';

function teamOf(session: DbSession) {
  const orchestration = parseOrchestrationMode(session.orchestration);
  if (session.kind !== 'group' || session.archived_at || !orchestration || !usesGroupModelDefaults(orchestration)) return;
  try {
    const list = JSON.parse(session.agent_ids || '[]');
    if (!Array.isArray(list) || !list.every(id => typeof id === 'string' && id)) return;
    const ids = [...new Set<string>(list)];
    if (ids.length > 1) return { ids, orchestration };
  } catch { /* An invalid roster cannot be used to start a task. */ }
}

export function assistantTeamChoices(): AssistantTeamChoice[] {
  return getAllSessions().filter(teamOf).map(({ id, title }) => ({ id, title }));
}

// Read volatile settings after Git returns. The send path recomputes the same
// preview and acquires the normal group lock without awaiting another request.
export async function assistantTeamPreview(id: string, busy: (id: string) => boolean): Promise<AssistantTeamPreview> {
  const original = getSession(id);
  if (!original || !teamOf(original)) throw Error('请选择至少有两名成员的普通群聊。');
  const cwd = original.cwd || undefined;
  const repo = cwd && original.permission_mode !== 'plan' ? await inspectTeamRepository(cwd) : undefined;
  const session = getSession(id);
  const team = session && teamOf(session);
  if (!session || !team || session.cwd !== original.cwd || session.permission_mode !== original.permission_mode)
    throw Error('群设置已变化，请重新检查。');
  const { ids, orchestration } = team;
  const template = activeBlueprint(id);
  const review = orchestration === 'supervisor' || session.group_auto_review === 1 || !!template?.spec.review;
  const { limits, maxCalls, scheduler, forecast } = teamLimitView(id);
  const calls = Math.min(maxCalls, limits.calls ?? Infinity, template?.spec.calls ?? Infinity);
  const minimum = (template?.spec.roles.length ?? 2) + Number(review);
  // Never give an unbound group write access to the server's working directory.
  const permission = !cwd ? 'plan' : isPermissionMode(session.permission_mode) ? session.permission_mode : 'default';
  const owner = groupReplyOwnerOf(session.group_reply_owner, ids)!;
  const assistant = owner === ASSISTANT_SESSION_ID ? getSession(owner) : undefined;
  const lead = assistant?.agent_id || owner;
  const coordinator = assistant?.title || (owner === ASSISTANT_SESSION_ID ? ASSISTANT_SESSION_TITLE : registry.get(lead)?.name ?? lead);
  const members = ids.map(agentId => {
    const agent = registry.get(agentId);
    const availability = agent?.status.availability;
    const warning = !agent ? '成员不存在' : availability === 'needs-auth' ? '需重新登录' :
      availability === 'not-installed' ? '未安装' : registry.modeError(agentId, permission) || undefined;
    return { id: agentId, name: agent?.name ?? agentId, warning };
  });
  const workers = members.filter(m => !m.warning);
  const ownerError = members.find(m => m.id === lead)?.warning || registry.modeError(lead, permission);
  // Reuse the real admission calculation on a fresh, in-memory round. Planning
  // can still cost more once the prompt and task split are known.
  const admission = !template && (limits.usd !== null || limits.tokens !== null)
    ? new TeamBudget(id, randomUUID(), () => {}).reserve(lead, 'route', '') : undefined;
  const reviewer = [...new Set([...ids, lead])].some(agent =>
    (registry.supportsIsolatedReview(agent) || (agent !== lead && registry.canEnforce(agent, 'plan'))) &&
    workers.some(m => m.id !== agent));
  const blocked = busy(id) ? '群内已有任务运行，请稍后重新检查。' : repo?.blocked ||
    (session.permission_mode && !isPermissionMode(session.permission_mode) ? '请在群设置中核对权限。' :
    ownerError ? coordinator + ' 无法协调本轮任务，' + ownerError :
    !workers.length ? '暂无可用执行成员，请检查登录状态和权限。' :
    review && !reviewer ? '缺少独立只读验收成员，请在群设置中调整分工。' :
    calls < minimum ? '本轮至少需要 ' + minimum + ' 次调用，请在群设置中调整预算。' :
    admission && 'error' in admission ? admission.error : undefined);
  const scope = { id, title: session.title, members, coordinator, orchestration, review, template: template?.spec.name,
    permission, cwd, head: repo?.head, tests: repo?.tests.length ?? 0, calls, concurrency: Math.min(scheduler.effective, limits.concurrency), limits };
  const revision = createHash('sha256').update(JSON.stringify([scope, template, lead, session.permission_mode,
    session.project_id, session.scenario_id, session.model, session.reasoning_effort, groupModelSettings(id, ids)])).digest('hex');
  return { ...scope, revision, blocked, forecast };
}
