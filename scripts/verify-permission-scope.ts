/**
 * 「授权范围 + 该 Agent 永久」验证（2026-11-12 变体 A）。
 *
 * 三层：
 *   [A] shared 协议：persistAgent 的边界校验（deny 带持久化必须报错）；
 *   [B] permission-grants：真实 SQLite（临时目录）上的增删查 + 缓存失效；
 *   [C] SDK 审批桥（生产代码 createCanUseToolBridge）：
 *       有授权 → 不发 permission_request 直接放行 + 轨迹叙述；
 *       rm -rf 类载荷即使有授权仍被门禁拦（最重要的安全断言）；
 *       会话内「始终拒绝」优先于持久授权；换 agent / 缺 agentId 不命中；
 *   [D] ACP handleServerRequest（生产代码）：命中即按协议正常路径回选
 *       allow 档 + 轨迹叙述；白名单仍在授权之前；没有 allow 档可回选时
 *       照旧弹卡（诚实边界）；换 agent 不命中；
 *   [E] 投影器：note → NoteBlock；permission_request 登记落库元数据；
 *   [F] 源码契约（跨文件不变量）：查表必须排在门禁之后；落库键必须来自
 *       服务端元数据（不信前端）；设置页真的在拉授权清单。
 *
 * 为什么不起真 HTTP 服务：本项目的 e2e 惯例是「脱机打生产模块」（a131 的
 * 说明）。POST /api/permission-response 的落库路径由 [E]（元数据登记）+
 * [B]（落库与缓存）+ [F]（路由体内 addGrant(meta.agentId, …) 的契约）三面
 * 合围 —— 路由体里没有第三行可写的代码。
 *
 * 运行：npx tsx scripts/verify-permission-scope.ts
 */
// 必须先于所有 server/** import：把 CLAB_DATA_DIR 指向临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';
import { readFileSync } from 'node:fs';
import { AsyncQueue, PendingReplies } from '../server/agents/channel.js';
import { createCanUseToolBridge, SessionApprovals, type ApprovalMemory } from '../server/agents/adapters/sdkApproval.js';
import { savePermissionRules } from '../server/permission-rules.js';
import { fullAccessReply } from '../server/agents/toolPolicy.js';
import { AcpAdapter } from '../server/agents/adapters/acp.js';
import { RunProjector } from '../server/agents/projector.js';
import {
  __resetPermissionMetaForTests,
  listPendingPermissionMeta,
  peekPendingPermissionMeta,
  recordPendingPermissionMeta,
  resolvePermissionOnce,
  takePendingPermissionMeta,
} from '../server/agents/permissionMeta.js';
import { runHub } from '../server/run-hub.js';
import {
  addGrant,
  hasAgentGrant,
  listGrants,
  removeGrant,
  __resetGrantCacheForTests,
} from '../server/permission-grants.js';
import { parsePermissionBody } from '../shared/permissions.js';
import type { AgentEvent, PermissionDecision, SendContext } from '../server/agents/types.js';

const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: boolean, label: string, detail?: string) {
  checks.total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(detail ? `${label} —— ${detail}` : label);
  }
}

function eq(actual: unknown, expected: unknown, label: string) {
  checks.total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ✓ ${label}`);
  else {
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${e}`);
    failures.push(label);
  }
}

function section(title: string) {
  console.log(`\n— ${title}`);
}

const src = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');

// ============= [A] persistAgent 的协议边界 =============

section('[A] parsePermissionBody：persistAgent 只认字面 true，且只跟 allow 一起');
{
  const okCase = parsePermissionBody({ behavior: 'allow', optionId: 'allow_always', persistAgent: true });
  ok(okCase.ok, 'allow + persistAgent:true 合法');
  if (okCase.ok) {
    eq(okCase.persistAgent, true, 'persistAgent 出现在 decision 外面（适配器不感知）');
    eq(
      Object.keys(okCase.decision).sort(),
      ['behavior', 'optionId'],
      'decision 本体不含 persistAgent（三个适配器不用各删一遍）'
    );
  }
  const plain = parsePermissionBody({ behavior: 'allow', optionId: 'allow_once' });
  ok(plain.ok && !plain.persistAgent, '不带 persistAgent 时字段缺省（请求体与旧版形状一致）');
  ok(!parsePermissionBody({ behavior: 'deny', persistAgent: true }).ok, 'deny 不能携带持久化请求（400，不静默当 allow）');
  ok(!parsePermissionBody({ behavior: 'allow', persistAgent: '1' }).ok, "persistAgent:'1' 报错（truthy 别的值不静默纠正）");
  ok(!parsePermissionBody({ behavior: 'allow', persistAgent: 1 }).ok, 'persistAgent:1 报错');
  ok(!parsePermissionBody({ behavior: 'allow', persistAgent: false }).ok, 'persistAgent:false 报错（不带 = 缺省，而不是显式 false）');
}

// ============= [B] permission-grants：落库 / 撤销 / 缓存失效 =============

section('[B] permission-grants：真实 SQLite 上的增删查与缓存');
{
  eq(listGrants().length, 0, '新库初始没有授权行');

  ok(addGrant('agent-a', 'Bash'), 'addGrant 成功');
  ok(hasAgentGrant('agent-a', 'Bash'), '查表命中');
  ok(addGrant('agent-a', 'Bash'), '重复授权（UNIQUE upsert）不炸');
  eq(listGrants().filter(g => g.agent_id === 'agent-a' && g.tool_name === 'Bash').length, 1,
    '同一 (agent, tool) 只有一行 —— 重复授权是刷新，不是第二行');

  ok(!hasAgentGrant('agent-a', 'Write'), '同 agent 换工具不命中');
  ok(!hasAgentGrant('agent-b', 'Bash'), '换 agentId 不命中（授权键是 agentId + toolName）');
  ok(!hasAgentGrant('', 'Bash'), '空 agentId 不命中（查不到键的检查等于没查）');
  ok(!hasAgentGrant('agent-a', ''), '空 toolName 不命中');
  ok(!hasAgentGrant(undefined, 'Bash'), 'undefined 不命中');

  // 缓存失效：先读一次进缓存，再写入，必须立刻可见
  ok(hasAgentGrant('agent-a', 'Write') === false, '先读一次（Write 未授权进缓存）');
  addGrant('agent-a', 'Write');
  ok(hasAgentGrant('agent-a', 'Write'), 'addGrant 之后缓存立刻失效（读旧缓存 = 撤销不生效）');
  ok(removeGrant('agent-a', 'Write'), 'removeGrant 成功');
  ok(!hasAgentGrant('agent-a', 'Write'), '撤销之后立刻不命中（弹卡回归）');
  ok(!removeGrant('agent-a', 'Write'), '重复撤销返回 false（设置页据此提示）');
  ok(!removeGrant('agent-x', 'Bash'), '撤销不存在的授权返回 false');

  // 清场，后面的桥接测试从「agent-a 只有 Bash」这个已知状态开始
  removeGrant('agent-a', 'Bash');
  addGrant('agent-a', 'Bash');
  __resetGrantCacheForTests();
}

// ============= [C] SDK 审批桥：有授权不弹卡，门禁仍在最前 =============

/** 造一套桥接依赖。queue 由测试 drain 成数组，便于断言「发了什么事件」。 */
function makeBridge(agentId: string | undefined, memory?: ApprovalMemory, mode: SendContext['permissionMode'] = 'default') {
  const queue = new AsyncQueue<AgentEvent>();
  const replies = new PendingReplies<PermissionDecision>();
  const events: AgentEvent[] = [];
  void (async () => {
    for await (const ev of queue) events.push(ev);
  })();
  const ctx = {
    sessionId: 's1',
    prompt: 'test',
    permissionMode: mode,
    cwd: process.cwd(),
  } as SendContext;
  const mem: ApprovalMemory = memory ?? { allow: new Set(), deny: new Set() };
  const bridge = createCanUseToolBridge({
    queue,
    replies,
    memory: mem,
    ctx,
    sessionId: 's1',
    ...(agentId !== undefined ? { agentId } : {}),
    options: [
      { id: 'reject_once', kind: 'reject_once', label: '拒绝' },
      { id: 'allow_once', kind: 'allow_once', label: '允许' },
      { id: 'allow_always', kind: 'allow_always', label: '本会话始终允许' },
    ],
    expiresInMs: 60_000,
  });
  return { bridge, events, replies, ctx };
}

const countOf = (events: AgentEvent[], type: string) =>
  events.filter(e => e.type === type).length;

/** 等队列 drain 跑完一轮微任务 + 宏任务 */
const flush = () => new Promise<void>(r => setTimeout(r, 0));

{
  const sessions = new SessionApprovals();
  const old = sessions.forTurn('s1');
  old.allow.add('Bash');
  ok(sessions.forTurn('s1', 'default').allow.has('Bash'), '同一档权限保留会话授权');
  const edit = sessions.forTurn('s1', 'acceptEdits');
  old.allow.add('Edit');
  ok(!edit.allow.size && !sessions.forTurn('s1', 'default').allow.size, '切换权限后旧授权和迟到的答复不进入新回合');
  const { bridge, events } = makeBridge(undefined, edit, 'acceptEdits');
  eq((await bridge('Edit', { file_path: 'fixture.txt' })).behavior, 'allow', '自动编辑允许文件编辑');
  eq(countOf(events, 'permission_request'), 0, '自动编辑不弹文件编辑审批');
  const full = makeBridge(undefined, undefined, 'bypassPermissions');
  eq((await full.bridge('Bash', { command: 'echo fixture' })).behavior, 'allow', '完全访问自动处理普通命令');
  eq(countOf(full.events, 'permission_request'), 0, '完全访问没有普通审批卡');

  const live = makeBridge(undefined);
  const change: { mode?: SendContext['permissionMode'] } = {};
  live.ctx.liveApproval = change;
  const pending = live.bridge('Bash', { command: 'ls' });
  await flush();
  change.mode = 'bypassPermissions';
  eq((await live.bridge('Bash', { command: 'ls' })).behavior, 'allow', 'SDK 同一轮切到完全访问，下一条命令自动允许');
  live.ctx.allowedTools = [];
  eq((await live.bridge('Bash', { command: 'ls' })).behavior, 'deny', 'SDK 动态切换也遵守场景限制');
  live.ctx.allowedTools = undefined;
  change.mode = 'default';
  const later = live.bridge('Bash', { command: 'ls' });
  await flush();
  const requests = live.events.filter(e => e.type === 'permission_request');
  eq(requests.map(e => e.permissionMode), ['default', 'default'], 'SDK 切回默认恢复审批，保留旧请求的权限');
  for (const request of requests) live.replies.settle(request.requestId, { behavior: 'deny', optionId: 'reject_once' });
  eq((await Promise.all([pending, later])).map(r => r.behavior), ['deny', 'deny'], 'SDK 切换前的请求仍由用户决定');
}

section('[C] SDK 审批桥（生产代码）：授权命中不弹卡，门禁仍然最前');
{
  // C1 无授权：正常弹卡，allow_once 答复放行（回归基线）。
  // agent-none 从没被授权过 —— agent-a 在 [B] 结尾被留了 Bash 授权，别用错。
  {
    const { bridge, events, replies } = makeBridge('agent-none');
    const pending = bridge('Bash', { command: 'npm test' });
    await flush();
    ok(countOf(events, 'permission_request') === 1, '无授权 → 照常发出 permission_request');
    const req = events.find(e => e.type === 'permission_request');
    ok(!!req, '弹卡事件在队列里');
    replies.settle((req as { requestId: string }).requestId, { behavior: 'allow', optionId: 'allow_once' });
    const result = await pending;
    eq(result.behavior, 'allow', 'allow_once 答复 → 工具放行');
  }

  // C2 有授权：不弹卡直接放行 + 轨迹审计叙述。
  // 用超时护栏包住：查表被删（反向探针 P1）时这里会挂起等一个不会来的答复，
  // 不护栏的话整条闸门以「未决顶层 await」崩溃，红是红了但说不清红在哪。
  // 护栏定时器**不 unref**（否则事件循环空了它自己也不会响），成功路径 clearTimeout。
  {
    const { bridge, events } = makeBridge('agent-a');
    let guard: NodeJS.Timeout | null = null;
    let result: { behavior: string } | null = null;
    try {
      result = await Promise.race([
        bridge('Bash', { command: 'npm test' }),
        new Promise<never>((_, reject) => {
          guard = setTimeout(() => reject(new Error('auto-allow hung')), 2000);
        }),
      ]);
    } catch {
      ok(false, '有持久授权 → 直接放行（挂起等答复 = 查表没生效）');
      process.exit(1); // 立即退出：挂起的 replies.register 定时器不让进程自然收尾
    } finally {
      if (guard) clearTimeout(guard);
    }
    eq((result as { behavior: string }).behavior, 'allow', '有持久授权 → 直接放行');
    eq(countOf(events, 'permission_request'), 0, '不再向客户端发 permission_request（这就是「省掉问用户」）');
    const note = events.find(e => e.type === 'note') as { text?: string } | undefined;
    ok(!!note, '轨迹里有审计叙述（note 事件）');
    ok(
      !!note?.text?.includes('已授权范围自动放行') && !!note?.text?.includes('agent-a：Bash'),
      `叙述写明 agent 与工具：${note?.text ?? '(无)'}`
    );
  }

  // C3 高危门禁前置（最重要的安全断言）：授权不能把 rm -rf 放出去
  {
    const { bridge, events } = makeBridge('agent-a');
    const result = await bridge('Bash', { command: 'rm -rf /' });
    eq(result.behavior, 'deny', 'rm -rf 载荷即使有持久授权仍被门禁拒绝');
    ok(
      countOf(events, 'permission_request') === 0 && countOf(events, 'note') === 0,
      '门禁拦截发生在弹卡与审计之前（不弹卡、不留放行叙述）'
    );
    ok(
      /不是工具故障|策略/.test((result as { message?: string }).message ?? ''),
      '拒绝文案是两段式（策略限制，不是工具故障）'
    );
  }

  // C4 会话内「始终拒绝」优先于持久授权（最近、最明确的表态赢）
  {
    const denyMemory: ApprovalMemory = { allow: new Set(), deny: new Set(['Bash']) };
    const { bridge, events } = makeBridge('agent-a', denyMemory);
    const result = await bridge('Bash', { command: 'npm test' });
    eq(result.behavior, 'deny', '会话内 deny 记忆优先于持久授权（授权翻不了案）');
    ok(countOf(events, 'note') === 0, '被会话拒绝时不留放行叙述');
  }

  // C5 换 agent：同一工具、没授权的 Agent 照常弹卡
  {
    const { bridge, events, replies } = makeBridge('agent-b');
    const pending = bridge('Bash', { command: 'npm test' });
    await flush();
    ok(countOf(events, 'permission_request') === 1, '换 agentId → 不命中授权，照常弹卡');
    const req = events.find(e => e.type === 'permission_request') as { requestId: string };
    replies.settle(req.requestId, { behavior: 'deny', reasonCode: 'user_rejected' });
    const result = await pending;
    eq(result.behavior, 'deny', '拒绝正常回传');
  }

  // C6 agentId 缺省（适配器没报）：跳过查表，照常弹卡 —— 诚实边界
  {
    const { bridge, events, replies } = makeBridge(undefined);
    const pending = bridge('Bash', { command: 'npm test' });
    await flush();
    ok(countOf(events, 'permission_request') === 1, 'agentId 缺省 → 不做乐观放行，照常弹卡');
    const req = events.find(e => e.type === 'permission_request') as { requestId: string };
    replies.settle(req.requestId, { behavior: 'deny', reasonCode: 'user_rejected' });
    await pending;
  }
}

// ============= [D] ACP handleServerRequest：命中即回选 allow 档 =============

section('[D] ACP（生产代码）：命中授权按协议正常路径回选，白名单仍在前面');
{
  const def = {
    descriptor: { id: 'acp-agent', name: 'ACP Fixture', kind: 'acp', command: 'acp-fixture' },
  } as never;
  const adapter = new AcpAdapter(def);
  const responses: Array<{ id: unknown; result: unknown }> = [];
  const queue = new AsyncQueue<AgentEvent>();
  const events: AgentEvent[] = [];
  void (async () => {
    for await (const ev of queue) events.push(ev);
  })();
  // 测试注入（TS private 只是编译期）：假 rpc + 已连接的会话队列
  (adapter as unknown as { rpc: unknown }).rpc = {
    noteActivity: () => 0,
    respond: (id: unknown, result: unknown) => responses.push({ id, result }),
    respondError: () => {},
  };
  const internal = adapter as unknown as {
    streams: Map<string, AsyncQueue<AgentEvent>>;
    turnPermissions: Map<string, Pick<SendContext, 'permissionMode' | 'liveApproval'> & { allowedTools?: string[]; clabTools: boolean }>;
    handleServerRequest: (msg: Record<string, unknown>) => void;
  };
  internal.streams.set('acp-s', queue);
  const manual = { permissionMode: 'default' as const, clabTools: false };
  internal.turnPermissions.set('acp-s', manual);

  const ask = (id: number, toolTitle: string, options: unknown, command = 'ls') =>
    internal.handleServerRequest({
      method: 'session/request_permission',
      id,
      params: {
        sessionId: 'acp-s',
        toolCall: { toolCallId: `t${id}`, kind: 'execute', title: toolTitle, rawInput: { command } },
        options,
      },
    });

  const ACP_OPTIONS = [
    { optionId: 'o1', kind: 'allow_once', name: '允许' },
    { optionId: 'o2', kind: 'allow_always', name: '始终允许' },
    { optionId: 'o3', kind: 'reject_once', name: '拒绝' },
  ];

  // D1 无授权：走弹卡路径（permission_request 进队列，不回 RPC）
  ask(1, '执行命令', ACP_OPTIONS);
  await Promise.resolve();
  ok(countOf(events, 'permission_request') === 1, '无授权 → 向客户端发 permission_request');
  eq(responses.length, 0, '不直接回 RPC（等前端答复）');

  // D2 有授权：按正常 allow 应答路径回选，不弹卡 + 轨迹叙述
  addGrant('acp-agent', '执行命令');
  ask(2, '执行命令', ACP_OPTIONS);
  await Promise.resolve();
  eq(countOf(events, 'permission_request'), 1, '有授权 → 不再发 permission_request（计数不变）');
  eq(responses.length, 1, '命中即回 RPC');
  const sel = (responses[0]?.result as { outcome?: { outcome?: string; optionId?: string } })?.outcome;
  eq(sel?.outcome, 'selected', 'outcome 是 selected（协议的正常 allow 应答路径，不是 cancelled）');
  eq(sel?.optionId, 'o1', '持久授权也只回选原生单次许可');
  const note = events.find(e => e.type === 'note') as { text?: string } | undefined;
  ok(!!note?.text?.includes('acp-agent：执行命令'), `轨迹叙述写明 agent 与工具：${note?.text ?? '(无)'}`);

  // D3 白名单仍在授权之前：空场景白名单拦下一切，授权翻不了
  internal.turnPermissions.set('acp-s', { ...manual, allowedTools: [] });
  ask(3, '执行命令', ACP_OPTIONS);
  await Promise.resolve();
  const blocked = (responses[responses.length - 1]?.result as { outcome?: { optionId?: string } })?.outcome;
  eq(blocked?.optionId, 'o3', '场景白名单拦截优先于持久授权（回选的是 reject 档）');
  eq(countOf(events, 'note'), 1, '被白名单拦截时不留放行叙述');
  internal.turnPermissions.set('acp-s', manual);

  // D4 诚实边界：授权命中但目录里没有 allow 档可回选 → 照旧弹卡
  addGrant('acp-agent', '只读工具');
  ask(4, '只读工具', [{ optionId: 'o3', kind: 'reject_once', name: '拒绝' }]);
  await Promise.resolve();
  ok(countOf(events, 'permission_request') === 2, '没有 allow 档可回选 → 照旧弹卡（不假装放行）');

  // D5 换 agent 不命中：acp-agent 只有「执行命令」的授权，「网络请求」没有
  addGrant('other-agent', '网络请求');
  ask(5, '网络请求', ACP_OPTIONS);
  await flush();
  ok(countOf(events, 'permission_request') === 3, '没授权的工具（即便别的 agent 有）→ 照常弹卡');

  internal.turnPermissions.set('acp-s', { ...manual, permissionMode: 'bypassPermissions' });
  ask(6, '临时工具', ACP_OPTIONS.filter(o => o.kind !== 'allow_once'));
  await flush();
  eq(countOf(events, 'permission_request'), 3, '全放行没有单次允许选项时不能选择永久授权');
  ask(7, '未知协议', [{ optionId: 'other', name: 'Allow for workspace' }]);
  await flush();
  eq(countOf(events, 'permission_request'), 3, '无法确认单次授权语义时不根据按钮文字自动同意');
  eq(responses.length, 4, '无可用选项时自动拒绝或取消');
  eq((responses[2].result as any).outcome.optionId,'o3','只有永久允许时明确拒绝本次');
  eq((responses[3].result as any).outcome.outcome,'cancelled','没有单次拒绝时取消');
  savePermissionRules([{tool:'Bash', decision:'allow'}, {tool:'Bash',match:'private',decision:'deny'}]);
  try {
    ask(8, '执行命令', ACP_OPTIONS, 'ls private');
    ask(9, '执行命令', ACP_OPTIONS, 'rm -rf /');
    internal.turnPermissions.set('acp-s', manual);
    ask(10, '浏览目录', ACP_OPTIONS);
    await flush();
    eq(responses.slice(4).map(r => (r.result as any).outcome.optionId).join(','), 'o3,o3,o1',
      'ACP 完全访问遵守用户禁止与高危拦截，默认模式按命令允许规则批准一次');
  } finally {
    savePermissionRules([]);
  }

  const liveApproval: { mode?: SendContext['permissionMode'] } = {};
  internal.turnPermissions.set('acp-s', { ...manual, liveApproval });
  const prior = countOf(events, 'permission_request');
  const n = responses.length;
  ask(11, '动态命令', ACP_OPTIONS);
  await flush();
  liveApproval.mode = 'bypassPermissions';
  ask(12, '动态命令', ACP_OPTIONS);
  ask(13, '动态命令', ACP_OPTIONS);
  ask(14, '动态命令', ACP_OPTIONS, 'rm -rf /');
  liveApproval.mode = 'default';
  ask(15, '动态命令', ACP_OPTIONS);
  await flush();
  eq(countOf(events, 'permission_request'), prior + 2, 'ACP 同一轮仅切换前和恢复默认后的请求弹卡');
  eq(responses.slice(n).map(r => [r.id, (r.result as any).outcome.optionId]),
    [[12, 'o1'], [13, 'o1'], [14, 'o3']], 'ACP 不追认旧请求，连续单次批准新请求并拒绝高危命令');
  liveApproval.mode = 'bypassPermissions';
  ask(16, '不明确的工具请求', [...ACP_OPTIONS, { ...ACP_OPTIONS[0], optionId: 'other' }]);
  eq((responses.at(-1)?.result as any).outcome.optionId, 'o3', 'ACP 不猜测多个单次授权选项的含义');
}

{
  const { ctx } = makeBridge(undefined, undefined, 'bypassPermissions');
  const request = {
    type: 'permission_request', requestId: 'fresh', toolName: 'Bash', input: { command: 'echo fixture' },
    options: [{ id: 'yes', kind: 'allow_once', label: '允许' }],
  } satisfies Extract<AgentEvent, { type: 'permission_request' }>;
  eq(fullAccessReply(ctx, request, [])?.optionId, 'yes', '主控仅使用明确的单次选项');
  eq(fullAccessReply(ctx, { ...request, permissionMode: 'default' }, []), undefined, '保留此前已经发出的手动审批');
  eq(fullAccessReply({ ...ctx, allowedTools: ['file'] }, request, [])?.behavior, 'deny', '主控受场景工具范围限制');
  eq(fullAccessReply(ctx, request, [{ tool: 'Bash', decision: 'deny' }])?.behavior, 'deny', '用户禁止的命令不能自动批准');
  eq(fullAccessReply(ctx, { ...request, expiresAt: Date.now() - 1 }, [])?.reasonCode, 'timeout', '过期请求不放行');
  eq(fullAccessReply(ctx, { ...request, toolName: 'mcp__clab__sessions_create' }, [])?.behavior, 'deny', '受控工具保留独立授权');
  eq(fullAccessReply(ctx, { ...request, options: [...request.options, {
    id: 'yes', kind: 'allow_always', label: '始终允许',
  }] }, [])?.behavior, 'deny', '重复选项 ID 不能转为永久许可');
}

// ============= [E] 投影器：note 块 + 落库元数据 =============

section('[E] 投影器：note 落成 NoteBlock，permission_request 登记落库元数据');
{
  __resetPermissionMetaForTests();
  const projector = new RunProjector({
    runId: 'run-1',
    permissionMode: 'default',
    sessionId: 's1',
    messageId: 'm1',
    agentId: 'agent-x',
  });

  const noteEvents = projector.push({ type: 'note', text: '权限：已授权范围自动放行（agent-x：Bash）' });
  eq(noteEvents.length, 1, 'note 产出一条 v2 事件');
  const opened = noteEvents[0] as { block?: { type: string; text: string; level: string } };
  eq(opened.block?.type, 'note', '块型是 note（与群聊编排叙述同一渲染路）');
  eq(opened.block?.level, 'info', '级别 info');
  ok(projector.blockList.some(b => b.type === 'note' && b.text.includes('agent-x：Bash')),
    '块序列里真的有这条叙述（会随消息落库，刷新后仍可查）');

  eq(projector.push({ type: 'note', text: '  ' }).length, 0, '空叙述不产出事件');

  const reqEvents = projector.push({
    type: 'permission_request',
    requestId: 'pr-1',
    toolName: 'Bash',
    input: { command: 'ls' },
  });
  eq(reqEvents.length, 1, 'permission_request 照常透传');
  ok(reqEvents[0].type === 'permission_request' && reqEvents[0].permissionMode === 'default',
    '审批卡收到发起请求时的权限模式');
  const meta = peekPendingPermissionMeta('pr-1');
  ok(!!meta, '落库元数据已登记');
  runHub.create('run-1');
  runHub.publish(reqEvents[0]);
  // The prior note was already received. A cursor before that note takes the snapshot path.
  const beforeApproval = reqEvents[0].seq - 1;
  eq(runHub.replay('run-1', beforeApproval), reqEvents, '重连保留尚未答复的审批');
  recordPendingPermissionMeta({ ...meta!, toolName: 'Other' });
  eq(meta?.agentId, 'agent-x', 'agentId 来自投影器 meta（事件流本身，不是前端回传）');
  eq(meta?.toolName, 'Bash', 'toolName 来自事件');
  eq(takePendingPermissionMeta('pr-1')?.toolName, 'Bash', 'take 取走（至多消费一次）');
  eq(runHub.replay('run-1', beforeApproval), [], '重连不再弹出已答复的审批');
  eq(takePendingPermissionMeta('pr-1'), undefined, '再取为空（防重复落库）');
  let deliveries = 0;
  const deliver = () => { deliveries++; return 'agent-x'; };
  const pending = { requestId: 'pr-2', agentId: 'agent-x', toolName: 'Bash', sessionId: 'session-x', at: Date.now() };
  recordPendingPermissionMeta(pending);
  eq(resolvePermissionOnce('pr-2', deliver), 'agent-x', '原始请求送达');
  recordPendingPermissionMeta(pending);
  eq(peekPendingPermissionMeta('pr-2'), undefined, '事件重放不会重新挂起已处理的审批');
  eq(resolvePermissionOnce(' pr-2 ', deliver), null, '其他设备的迟到答复不能再次生效');
  recordPendingPermissionMeta({ ...pending, requestId: 'pr-3', expiresAt: Date.now() - 1 });
  eq(resolvePermissionOnce('pr-3', deliver), null, '超时的请求不再转交 Agent');
  eq(deliveries, 1, '重复和过期请求均未触发底层应答');
  const at = Date.now() - 745_000;
  recordPendingPermissionMeta({ ...pending, requestId: 'legacy', at });
  recordPendingPermissionMeta({ ...pending, requestId: 'acp-live', at, runId: 'run-1' });
  recordPendingPermissionMeta({ ...pending, requestId: 'sdk-expired', at, runId: 'run-1', expiresAt: at + 300_000 });
  eq(listPendingPermissionMeta().map(meta => meta.requestId), ['acp-live'], '等待超过 5 分钟时，仅保留无独立超时的本轮审批');
  eq(resolvePermissionOnce('acp-live', deliver), 'agent-x', '仍等待的 ACP 请求可正常答复');
  eq(resolvePermissionOnce('sdk-expired', deliver), null, '本轮有明确期限的审批仍按时过期');
  projector.push({ type: 'permission_request', requestId: 'stopped', toolName: 'Bash', input: {} });
  recordPendingPermissionMeta({ ...pending, requestId: 'other', at, runId: 'run-2' });
  projector.finish('aborted');
  eq(resolvePermissionOnce('stopped', deliver), null, '停止本轮后不再向客户端转发旧审批');
  eq(resolvePermissionOnce('other', deliver), 'agent-x', '其他回合的审批独立生效');
  eq(deliveries, 3, '有效请求各送达一次');
}

// ============= [F] 源码契约（跨文件不变量） =============

section('[F] 源码契约：查表顺序、落库键来源、选择器条件渲染');
{
  // F1 SDK 桥：白名单门禁 → deny 记忆 → 持久授权 → memory.allow → 挂起等待。
  // 顺序即安全：持久授权只能省「问用户」，省不掉它前面的每一道闸。
  const bridgeSrc = src('../server/agents/adapters/sdkApproval.ts');
  const iGate = bridgeSrc.indexOf('evaluateToolCall(');
  const iDeny = bridgeSrc.indexOf('memory.deny.has(toolName)');
  const iGrant = bridgeSrc.indexOf('hasAgentGrant(agentId, toolName)');
  const iAllow = bridgeSrc.indexOf('memory.allow.has(toolName)');
  const iRegister = bridgeSrc.indexOf('replies.register(');
  ok(iGate > -1 && iDeny > -1 && iGrant > -1 && iAllow > -1 && iRegister > -1,
    '桥接的五个判定点都在（白名单门禁 / deny 记忆 / 持久授权 / allow 记忆 / 挂起等待）');
  ok(iGrant > iGate, '持久授权查表在白名单门禁之后（门禁前置不可挪动）');
  ok(iGrant > iDeny, '持久授权查表在会话 deny 记忆之后（最近表态优先）');
  ok(iGrant < iAllow, '持久授权查表在 memory.allow 之前（表命中的放行路径生效）');
  ok(iGrant < iRegister, '查表发生在挂起等待之前（命中就永远不弹卡）');
  ok(/type: 'note'/.test(bridgeSrc) && /已授权范围自动放行/.test(bridgeSrc),
    '自动放行留下轨迹叙述（审计可见）');

  // F2 ACP：白名单 → 持久授权 → 弹卡。
  const acpSrc = src('../server/agents/adapters/acp.ts');
  const aWhitelist = acpSrc.indexOf('decideAcpToolAccess(');
  const aGrant = acpSrc.indexOf('hasAgentGrant(this.descriptor.id, title)');
  // 文件范围审批先于持久授权弹出，这里核对的是其后的工具级审批。
  const aPush = acpSrc.indexOf("type: 'permission_request'", aGrant);
  ok(acpSrc.indexOf('fileApproval(permissions') > aWhitelist && acpSrc.indexOf('fileApproval(permissions') < aGrant,
    'ACP 的文件范围审批在场景白名单之后、持久授权之前');
  ok(aWhitelist > -1 && aGrant > -1 && aPush > -1, 'ACP 的三个判定点都在');
  ok(aGrant > aWhitelist, 'ACP 查表在场景白名单之后');
  ok(aGrant < aPush, 'ACP 命中时永远不会走到弹卡（查表在 push 之前）');
  ok(acpSrc.includes("once('allow_once')") && acpSrc.includes('reply(allow)'), '自动放行只走单次授权应答路径');

  // F3 CLI：门禁 → 持久授权 → 弹卡（公共路径上的同一把尺子）。
  const cliSrc = src('../server/agents/adapters/cli.ts');
  const cGate = cliSrc.indexOf('evaluateToolCall(');
  const cGrant = cliSrc.indexOf('hasAgentGrant(this.descriptor.id, ask.toolName)');
  const cPush = cliSrc.indexOf("type: 'permission_request'");
  ok(cGate > -1 && cGrant > -1 && cPush > -1, 'CLI 的三个判定点都在');
  ok(cGrant > cGate && cGrant < cPush, 'CLI 查表在门禁之后、弹卡之前');

  // F4 落库表与缓存失效。
  const grantsSrc = src('../server/permission-grants.ts');
  ok(/CREATE TABLE IF NOT EXISTS permission_grants/.test(grantsSrc), '建表是 CREATE TABLE IF NOT EXISTS 的增量');
  ok(/UNIQUE\(agent_id, tool_name\)/.test(grantsSrc), '唯一约束落在 (agent_id, tool_name)');
  ok(/export function addGrant[\s\S]*?invalidateGrantCache\(\)/.test(grantsSrc),
    'addGrant 失效缓存（撤销后读到旧缓存 = 撤销不生效）');
  ok(/export function removeGrant[\s\S]*?invalidateGrantCache\(\)/.test(grantsSrc),
    'removeGrant 失效缓存');

  // F5 路由：落库键必须来自服务端元数据 —— **不信前端**。
  // F0-02③：权限应答与授权清单路由已随聊天区迁 routes/chat.ts，判据跟着搬。
  const indexSrc = src('../server/routes/chat.ts');
  ok(/app\.get\("\/api\/permission-grants"/.test(indexSrc), 'GET /api/permission-grants 路由在');
  ok(/app\.delete\("\/api\/permission-grants"/.test(indexSrc), 'DELETE /api/permission-grants 路由在');
  ok(/const key = requestId\.trim\(\)[\s\S]*?peekPendingPermissionMeta\(key\)[\s\S]*?const hit = resolvePermissionOnce\(key,[\s\S]*?parsed\.persistAgent && meta\?\.agentId === hit/.test(indexSrc),
    '持久授权先认领同一请求，且服务端记录的 Agent 必须实际收到答复');
  ok(/addGrant\(meta\.agentId, meta\.toolName\)/.test(indexSrc),
    '落库键取自服务端元数据（requestId → agentId + toolName，事件流是唯一来源）');
  ok(!/addGrant\(\s*req\.body/.test(indexSrc) && !/addGrant\(\s*b\.agentId/.test(indexSrc),
    '路由绝不拿请求体里的 agentId/toolName 落库（前端传的不算数）');

  // F6 投影器：note 块 + 元数据登记收口在唯一经过点。
  const projSrc = src('../server/agents/projector.ts');
  ok(/case 'note'/.test(projSrc), '投影器处理 note 事件');
  ok(/recordPendingPermissionMeta\(/.test(projSrc) && /agentId: this\.meta\.agentId/.test(projSrc),
    'permission_request 经过投影器时登记落库元数据（单聊/群聊/工作流的唯一收口）');

  // F7 前端：一次点击的动作按钮 + 锚点 + 答复链路（2026-11-18 一次点击改造，
  // ui-review P-2；原三段选择器 + 确认按钮的两步决策退役）。
  const cardSrc = src('../src/components/PermissionCard.tsx');
  ok(/allowOnce && allowAlways/.test(cardSrc),
    '三个 allow 动作只在双 allow 档都有真档位时渲染（CLI 两档 / ACP 单 always 档不画假档位）');
  ok(/data-permission-action="once"/.test(cardSrc)
    && /data-permission-action="session"/.test(cardSrc)
    && /data-permission-action="agent"/.test(cardSrc),
    '三个动作按钮挂 data-permission-action 锚点（闸门定位用）');
  ok(/data-permission-option=\{allowAlways\.id\}/.test(cardSrc),
    '动作按钮仍锚定服务端选项 id（适配器据此精确回选）');
  ok(/persistAgent: true/.test(cardSrc),
    '「永久允许」= allow_always + persistAgent:true（服务端在答复里一并落库，不新增第四种 kind）');
  ok(/permission\.action\.once/.test(cardSrc)
    && /permission\.action\.session/.test(cardSrc)
    && /permission\.action\.agent/.test(cardSrc),
    '动作文案三档三个 key（i18n 单源）');
  ok(!/role="radiogroup"/.test(cardSrc) && !/aria-checked/.test(cardSrc),
    '无默认选中的预选态（radiogroup / aria-checked 不再出现在审批卡里）');
  ok(/permission\.scope\.agentHint/.test(cardSrc),
    '「永久允许」的持久化边界说明挂在按钮 title（可撤销 + 门禁仍在）');

  const storeSrc = src('../src/permissions/permissionStore.ts');
  ok(/opts\?\.persistAgent \? \{ persistAgent: true \}/.test(storeSrc),
    'store.answer 只在请求持久化时才把 persistAgent 放进请求体');

  const settingsSrc = src('../src/components/SettingsPage.tsx');
  // 改尺子（2026-11-17）：F0-02② API 薄层把裸 fetch 收进 api.ts（1373dcd），
  // 设置页取数/撤销从 `fetch(...)`/`method:'DELETE'` 变成 `api.get(...)`/`api.delete(...)`。
  ok(/api\.get\('\/api\/permission-grants'\)/.test(settingsSrc), '设置页真的在拉授权清单');
  ok(/api\.delete\('\/api\/permission-grants'/.test(settingsSrc) && /data-permission-revoke=/.test(settingsSrc),
    '设置页真的在撤销（不是摆一颗没接线的按钮）');
}

// ── 汇总 ──
console.log('');
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log(`  ✗ ${f}`);
  console.log(`\n结果：${checks.total - failures.length}/${checks.total} 通过`);
  process.exit(1);
}
console.log(`结果：${checks.total}/${checks.total} 通过`);
