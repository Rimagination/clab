/**
 * 「我的助理」Clab 受控能力与 MCP 验证。
 *
 * 用临时数据目录 / 假扩展目录启动真实 Express app，然后以真实 stdio MCP 子进程
 * 调用 8 个工具，确认：
 *   1. 控制路由只接受回环 + 每次启动随机令牌，不依赖全局本机 token；
 *   2. 扩展同步只处理 new / updated，conflict 与 gone 留在 skipped，正文和条目不动；
 *   3. agents / sessions 查询可用，新建会话固定一对一且不能通过请求体提权；
 *   4. stdio MCP 的 initialize / ping / tools/list / tools/call 与打包入口一致；
 *   5. session_result 能等回合结束收回本轮最新回复，未运行 / 运行中如实返回；
 *   6. 非 Codex 的可用性判断、审批桥放行、池配置指纹与 CLI --mcp-config 边界正确；
 *   7. 成员会话使用按会话派生令牌与最小权限 ACL，send_session_message 排队 / 订阅与
 *      ask_caller 和 session_result 的提问会合闭环可用且不额外起回合。
 *
 * 运行：tsx scripts/verify-assistant-control.ts（需先 npm run build:electron，
 * 没有构建产物时会回退到 tsx 源码入口）。
 */
import assert from 'node:assert/strict';
import { closeTestDatabases } from './lib/close-test-databases.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  CLAB_CALLER_SESSION_ENV,
  CLAB_CALLER_SESSION_HEADER,
  CLAB_CONTROL_BASE_PATH,
  CLAB_CONTROL_TOKEN_ENV,
  CLAB_CONTROL_TOKEN_HEADER,
  CLAB_CONTROL_URL_ENV,
} from '../shared/assistant-control.ts';
import { CLAB_LOCAL_TOKEN_ENV } from '../shared/harness-protocol.ts';
import { ASSISTANT_SESSION_ID } from '../shared/assistant-session.ts';

const ROOT = process.cwd();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-assistant-control-'));
const HOME = path.join(root, 'home');
const DATA = path.join(root, 'data');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });

const LOCAL_TOKEN = 'verify-local-token';
process.env.CLAB_DATA_DIR = DATA;
process.env.CLAB_EXT_HOME = HOME;
process.env[CLAB_LOCAL_TOKEN_ENV] = LOCAL_TOKEN;
process.env.CLAB_AUTO_REFLECT = '0';

function skillText(name: string, body: string): string {
  return ['---', `name: ${name}`, `description: ${name} desc`, '---', '', body, ''].join('\n');
}

function writeSkill(agent: string, name: string, body: string): void {
  const dir = path.join(HOME, `.${agent}`, 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), skillText(name, body), 'utf8');
}

writeSkill('claude', 'alpha', '# alpha v1');
writeSkill('gemini', 'beta', '# beta v1');
writeSkill('cursor', 'gamma', '# gamma v1');

let pass = 0;
function ok(cond: unknown, name: string, extra = ''): void {
  assert.ok(cond, extra ? `${name} [${extra}]` : name);
  pass += 1;
  console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`);
}

const store = await import('../server/extensions/store.ts');
const importer = await import('../server/extensions/import.ts');
const drift = await import('../server/extensions/drift.ts');

const baseline = importer.runImport();
assert.equal(baseline.added, 3);
writeSkill('codex', 'delta', '# delta v1');
writeSkill('cursor', 'gamma', '# gamma v2');
store.updateLocal('skill', 'alpha', { body: '# alpha local edit' });
writeSkill('claude', 'alpha', '# alpha v9');
fs.rmSync(path.join(HOME, '.gemini', 'skills', 'beta'), { recursive: true, force: true });

const seeded = drift.scanDrift();
assert.equal(seeded.counts.new, 1);
assert.equal(seeded.counts.updated, 1);
assert.equal(seeded.counts.conflict, 1);
assert.equal(seeded.counts.gone, 1);

const { app } = await import('../server/index.ts');
const control = await import('../server/assistant-control.ts');
const { registry } = await import('../server/agents/registry.ts');
const db = await import('../server/db.ts');

const originalGet = registry.get.bind(registry);
const originalEnsureProbe = registry.ensureProbedInBackground.bind(registry);
const streamCalls: Array<{ agentId: string; sessionId: string; prompt: string }> = [];
registry.get = ((agentId: string) => {
  const agent = originalGet(agentId);
  return agent && { ...agent, status: { ...agent.status, availability: 'ready', message: null } };
}) as typeof registry.get;
registry.needsProbe = () => false;
registry.ensureProbedInBackground = () => undefined;
registry.stream = (async function* (agentId: string, ctx: { sessionId: string; prompt: string }) {
  streamCalls.push({ agentId, sessionId: ctx.sessionId, prompt: ctx.prompt });
  if (ctx.prompt.includes('慢任务闭环验证')) {
    await new Promise(resolve => setTimeout(resolve, 1600));
    yield { type: 'text', content: '慢任务已完成：闭环验证通过\n' + '重复日志。\n'.repeat(900) + '更正目标为 77。' };
  } else if (ctx.prompt.includes('排队目标慢任务')) {
    await new Promise(resolve => setTimeout(resolve, 1800));
    yield { type: 'text', content: '排队目标慢任务已完成' };
  } else if (ctx.prompt.includes('提问闭环验证：请确认方案')) {
    const childToken = control.deriveCallerToken(ctx.sessionId);
    const askRes = await fetch(`${controlUrl}/questions`, {
      method: 'POST',
      headers: {
        [CLAB_CONTROL_TOKEN_HEADER]: childToken,
        [CLAB_CALLER_SESSION_HEADER]: ctx.sessionId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ question: '选A还是B？', waitSeconds: 15 }),
    });
    const askData = await askRes.json() as { answered?: boolean; answer?: string; status?: string };
    yield {
      type: 'text',
      content: askData.answered ? `收到答案：${askData.answer}` : `未收到答案：${askData.status ?? String(askRes.status)}`,
    };
  } else {
    yield { type: 'text', content: '已收到。' };
  }
  yield { type: 'done' };
}) as typeof registry.stream;

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
const port = typeof address === 'object' && address ? address.port : 0;
control.setAssistantControlHost(port, '127.0.0.1');
const base = `http://127.0.0.1:${port}`;
const controlUrl = `${base}${CLAB_CONTROL_BASE_PATH}`;

const spec = control.clabMcpServerSpec();
assert.ok(spec, 'clabMcpServerSpec 返回启动配置');
const controlToken = spec.secretEnv[CLAB_CONTROL_TOKEN_ENV];
assert.ok(controlToken && controlToken.length >= 32, '控制令牌已注入 MCP 敏感环境');
assert.equal(spec.env[CLAB_CONTROL_URL_ENV], controlUrl);
assert.ok(
  !JSON.stringify({ args: spec.args, env: spec.env }).includes(controlToken),
  '控制令牌不进入 MCP 配置或命令行参数'
);
assert.ok(spec.args.some(arg => arg.includes('clab-mcp')), `MCP 入口已解析：${spec.args.join(' ')}`);
const { codexMcpConfig } = await import('../server/agents/adapters/codex-worker.js');
const flags = codexMcpConfig(spec);
assert.ok(flags.some(flag => flag.startsWith('mcp_servers.clab.env_vars=') && flag.includes(CLAB_CONTROL_TOKEN_ENV)));
assert.ok(!flags.join(' ').includes(controlToken), 'Codex 引导连接的启动参数不含控制令牌');
const codexSource = fs.readFileSync(path.join(ROOT, 'server', 'agents', 'adapters', 'codex-sdk.ts'), 'utf8');
assert.ok(
  codexSource.includes('env_vars: Object.keys(clabSpec.secretEnv)') &&
    codexSource.includes('codexChildEnv(shared, clabSpec?.secretEnv)'),
  'Codex 适配器只通过 env_vars 转发敏感变量，令牌不进命令行'
);

const controlHeaders = {
  [CLAB_CONTROL_TOKEN_HEADER]: controlToken,
};

function rawRequest(pathname: string, headers: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, res => {
      let body = '';
      res.on('data', chunk => { body += String(chunk); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const waitUntil = async (check: () => boolean, timeout = 10000): Promise<boolean> => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return check();
};

let child: ReturnType<typeof spawn> | null = null;
let peerChild: ReturnType<typeof spawn> | null = null;

try {
  console.log('\n[1] 宿主控制路由鉴权');
  const protectedApi = await fetch(`${base}/api/sessions`);
  ok(protectedApi.status === 401, '全局 API 仍受本机 token 保护', String(protectedApi.status));
  let res = await fetch(`${controlUrl}/extensions/drift`);
  ok(res.status === 401, '缺少控制令牌被拒', String(res.status));
  res = await fetch(`${controlUrl}/extensions/drift`, {
    headers: { [CLAB_CONTROL_TOKEN_HEADER]: 'wrong-token' },
  });
  ok(res.status === 401, '错误控制令牌被拒', String(res.status));
  res = await fetch(`${controlUrl}/extensions/drift`, {
    headers: { ...controlHeaders, 'Sec-Fetch-Site': 'cross-site' },
  });
  ok(res.status === 403, '跨站请求被拒', String(res.status));
  const badHost = await rawRequest(`${CLAB_CONTROL_BASE_PATH}/extensions/drift`, {
    ...controlHeaders,
    Host: 'evil.example',
  });
  ok(badHost.status === 403, '非回环 Host 被拒', String(badHost.status));
  res = await fetch(`${controlUrl}/extensions/drift`, { headers: controlHeaders });
  const directReport = await res.json() as { counts?: { total?: number } };
  ok(
    res.status === 200 && directReport.counts?.total === 4,
    '只凭控制令牌即可访问（不依赖全局本机 token）',
    JSON.stringify(directReport.counts)
  );
  ok(res.headers.get('cache-control') === 'no-store', '响应带 Cache-Control: no-store');

  console.log('\n[2] 控制路由输入校验');
  res = await fetch(`${controlUrl}/extensions/apply`, {
    method: 'POST',
    headers: { ...controlHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries: [] }),
  });
  ok(res.status === 400, '空 entries 被 400 拒绝', String(res.status));
  res = await fetch(`${controlUrl}/sessions?limit=0`, { headers: controlHeaders });
  ok(res.status === 400, '非法 limit 被 400 拒绝', String(res.status));

  console.log('\n[3] stdio MCP 协议');
  child = spawn(spec.command, spec.args, {
    cwd: ROOT,
    env: { ...process.env, ...spec.env, ...spec.secretEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  let stdoutBuf = '';
  let nextId = 0;
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  const unmatched: any[] = [];
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    let nl = stdoutBuf.indexOf('\n');
    while (nl >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      nl = stdoutBuf.indexOf('\n');
      if (!line) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        unmatched.push({ nonJson: line });
        continue;
      }
      if (typeof message.id === 'number' && waiting.has(message.id)) {
        const waiter = waiting.get(message.id)!;
        waiting.delete(message.id);
        waiter.resolve(message);
      } else {
        unmatched.push(message);
      }
    }
  });
  child.on('exit', code => {
    for (const waiter of waiting.values()) {
      waiter.reject(new Error(`MCP 进程提前退出（code=${String(code)}）：${stderr.slice(-300)}`));
    }
    waiting.clear();
  });
  const writeLine = (payload: unknown) => {
    child!.stdin!.write(`${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n`);
  };
  const rpc = (method: string, params: Record<string, unknown> = {}, timeout = 20000): Promise<any> => {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`MCP 响应超时：${method}；stderr=${stderr.slice(-300)}`));
      }, timeout);
      waiting.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      writeLine({ jsonrpc: '2.0', id, method, params });
    });
  };
  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await rpc('tools/call', { name, arguments: args });
    assert.ok(response.result, `tools/call ${name} 无 result：${JSON.stringify(response)}`);
    return response.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  };
  const toolJson = (result: { content: Array<{ type: string; text: string }> }) =>
    JSON.parse(result.content[0]?.text ?? 'null');

  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'verify-assistant-control', version: '1.0.0' },
  });
  ok(init.result?.serverInfo?.name === 'clab' && init.result?.capabilities?.tools != null, 'initialize 返回 clab 工具服务');
  const unmatchedBefore = unmatched.length;
  writeLine({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const pong = await rpc('ping');
  ok(pong.result && Object.keys(pong.result).length === 0, 'ping 返回空对象');
  ok(unmatched.length === unmatchedBefore, 'notifications/initialized 不回包');

  const toolList = await rpc('tools/list');
  const names = (toolList.result?.tools ?? []).map((tool: any) => tool.name).sort();
  const queries = (toolList.result?.tools ?? []).filter((tool: any) => tool.annotations?.readOnlyHint);
  assert.deepEqual(queries.map((tool: any) => tool.name).sort(),
    ['agents_list', 'extensions_changes', 'session_result', 'sessions_list']);
  ok(
    names.join(',') === 'agents_list,ask_caller,extensions_apply,extensions_changes,send_session_message,session_result,sessions_create,sessions_list',
    'tools/list 暴露 8 个受控工具',
    names.join(',')
  );
  const unknownMethod = await rpc('resources/list');
  ok(unknownMethod.error?.code === -32601, '未知方法返回 JSON-RPC -32601', String(unknownMethod.error?.code));

  console.log('\n[4] 扩展差异工具');
  const changesRes = await callTool('extensions_changes');
  const changes = toolJson(changesRes) as {
    counts: { new: number; updated: number; conflict: number; gone: number; total: number };
    entries: Array<{ kind: string; name: string; state: string }>;
  };
  ok(
    changes.counts.new === 1 && changes.counts.updated === 1 && changes.counts.conflict === 1 && changes.counts.gone === 1,
    'extensions_changes 返回四态差异',
    JSON.stringify(changes.counts)
  );
  ok(
    ['delta', 'gamma', 'alpha', 'beta'].every(name => changes.entries.some(entry => entry.name === name)),
    '清单包含 new / updated / conflict / gone 四条'
  );
  const badChanges = await callTool('extensions_changes', { extra: true });
  ok(badChanges.isError === true, 'extensions_changes 拒绝未知参数');

  const applyRes = await callTool('extensions_apply', {
    entries: [
      { kind: 'skill', name: 'delta' },
      { kind: 'skill', name: 'gamma' },
      { kind: 'skill', name: 'alpha' },
      { kind: 'skill', name: 'beta' },
    ],
  });
  ok(!applyRes.isError, 'extensions_apply 正常返回');
  const applied = toolJson(applyRes) as {
    results: Array<{ kind: string; name: string; outcome: string }>;
    skipped: Array<{ kind: string; name: string; reason: string }>;
    report: { counts: { total: number } };
  };
  const outcomes = Object.fromEntries(applied.results.map(row => [row.name, row.outcome]));
  ok(outcomes.delta === 'added' && outcomes.gamma === 'updated', 'new / updated 被同步', JSON.stringify(outcomes));
  ok(
    applied.results.length === 2 && applied.skipped.length === 2,
    '只返回实际同步的安全项，决策项进入 skipped',
    `results=${applied.results.length} skipped=${applied.skipped.length}`
  );
  const skippedMap = Object.fromEntries(applied.skipped.map(row => [row.name, row.reason]));
  ok(skippedMap.alpha === 'conflict' && skippedMap.beta === 'gone', 'conflict / gone 被跳过并标明原因', JSON.stringify(skippedMap));
  ok(applied.report.counts.total === 2, '同步后报告只剩 conflict 与 gone', String(applied.report.counts.total));
  ok(store.findItem('skill', 'alpha')?.body === '# alpha local edit', '本地编辑没有被覆盖');
  ok(!!store.findItem('skill', 'beta'), '源已消失的条目没有被删除');
  ok(store.findItem('skill', 'gamma')?.body?.includes('# gamma v2') === true, 'gamma 跟上源更新');
  ok(!!store.findItem('skill', 'delta'), 'delta 已收入 Clab');

  const guardedRes = await callTool('extensions_apply', {
    entries: [
      { kind: 'skill', name: 'alpha' },
      { kind: 'skill', name: 'beta' },
    ],
  });
  const guarded = toolJson(guardedRes) as { results: unknown[]; skipped: Array<{ reason: string }> };
  ok(guarded.results.length === 0 && guarded.skipped.length === 2, '直接点名 conflict / gone 也只会被跳过');
  ok(store.findItem('skill', 'alpha')?.body === '# alpha local edit', '再次点名后本地编辑仍保留');
  ok(!!store.findItem('skill', 'beta'), '再次点名后 gone 条目仍保留');

  const badApply = await callTool('extensions_apply', { entries: [] });
  ok(badApply.isError === true, 'extensions_apply 拒绝空 entries');

  console.log('\n[5] Agent / 会话工具');
  const agentsRes = await callTool('agents_list');
  const agents = toolJson(agentsRes) as { agents: Array<{ id: string; name: string; availability: string }> };
  ok(Array.isArray(agents.agents) && agents.agents.some(agent => agent.id === 'codex'), 'agents_list 返回可对话 Agent');
  ok(agents.agents.every(agent => typeof agent.id === 'string' && typeof agent.availability === 'string'), 'Agent 项带 id 与可用状态');

  const listRes = await callTool('sessions_list', { limit: 5 });
  const listed = toolJson(listRes) as { sessions: Array<{ id: string }> };
  ok(Array.isArray(listed.sessions) && listed.sessions.length <= 5, 'sessions_list 按 limit 返回');
  const badLimit = await callTool('sessions_list', { limit: 0 });
  ok(badLimit.isError === true, 'sessions_list 拒绝越界 limit');

  const createdRes = await callTool('sessions_create', { agentId: 'codex', title: '助理新建会话' });
  const created = toolJson(createdRes) as { session: { id: string; kind: string; agentId: string }; started: boolean };
  ok(created.started === false && created.session.kind === 'direct' && created.session.agentId === 'codex', '不带消息时只建一对一会话');
  const createdRow = db.getSession(created.session.id);
  ok(!!createdRow && createdRow.permission_mode === null, '新会话沿用默认权限档（null）');

  const permissionAttempt = await callTool('sessions_create', {
    agentId: 'codex',
    message: '尝试提权',
    permissionMode: 'danger-full-access',
  });
  ok(permissionAttempt.isError === true, 'MCP 工具拒绝未知的 permissionMode 参数');

  res = await fetch(`${controlUrl}/sessions`, {
    method: 'POST',
    headers: { ...controlHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agentId: 'codex',
      title: '直接调用尝试提权',
      message: '检查默认权限',
      permissionMode: 'danger-full-access',
    }),
  });
  const directCreated = await res.json() as {
    session?: { id: string };
    started?: boolean;
    error?: string;
  };
  ok(res.status === 200 && directCreated.started === true, '控制路由可直接创建并启动后台首条消息', JSON.stringify({ started: directCreated.started, error: directCreated.error }));
  ok(!!directCreated.session && db.getSession(directCreated.session.id)?.permission_mode === null, '请求体里的 permissionMode 被忽略（保持默认）');
  const startedSessionId = directCreated.session?.id ?? '';
  const gotStream = await waitUntil(() => streamCalls.some(call => call.sessionId === startedSessionId), 15000);
  ok(gotStream, '后台首条消息经 /api/chat 真正进入执行链', `calls=${streamCalls.length}`);
  ok(
    streamCalls.some(call => call.sessionId === startedSessionId && call.prompt.includes('检查默认权限')),
    '后台回合带着原始消息交给 Agent'
  );

  const startedViaMcp = await callTool('sessions_create', {
    agentId: 'codex',
    title: '派发一条任务',
    message: '请总结当前工作',
    cwd: ROOT,
  });
  const mcpStarted = toolJson(startedViaMcp) as {
    session: { id: string; kind: string; cwd?: string | null };
    started: boolean;
    error?: string;
  };
  ok(!startedViaMcp.isError && mcpStarted.started === true, 'sessions_create 带消息时启动后台回合', JSON.stringify({ started: mcpStarted.started, error: mcpStarted.error }));
  ok(mcpStarted.session.kind === 'direct' && db.getSession(mcpStarted.session.id)?.permission_mode === null, '工具发起的会话同样是一对一默认权限');
  const gotMcpStream = await waitUntil(
    () => streamCalls.some(call => call.sessionId === mcpStarted.session.id && call.prompt.includes('请总结当前工作')),
    15000
  );
  ok(gotMcpStream, '工具派发的消息进入执行链');
  const receipts = db.sessionChanges.actions(mcpStarted.session.id);
  ok(receipts.length === 2 && receipts.every(row => row.source === 'Clab MCP') &&
    receipts[0].action === 'create' && receipts[1].message_id === db.getMessagesBySession(mcpStarted.session.id)[0]?.id,
    'MCP 新建和首条消息都关联当前会话');

  const afterList = await callTool('sessions_list', { limit: 20 });
  const afterSessions = toolJson(afterList) as { sessions: Array<{ id: string; running?: boolean; messageCount?: number }> };
  ok(
    afterSessions.sessions.some(session => session.id === startedSessionId) &&
      afterSessions.sessions.some(session => session.id === mcpStarted.session.id),
    '新会话出现在 sessions_list'
  );
  ok(
    afterSessions.sessions.every(session => typeof session.running === 'boolean' && typeof session.messageCount === 'number'),
    '会话项带 running 与 messageCount'
  );

  const badCwd = await callTool('sessions_create', { agentId: 'codex', cwd: path.join(root, 'missing-dir'), message: 'hello' });
  ok(badCwd.isError === true && badCwd.content[0].text.includes('工作目录'), '不存在的 cwd 被拒绝');
  const badAgent = await callTool('sessions_create', { agentId: 'no-such-agent', message: 'hello' });
  ok(badAgent.isError === true, '未知 Agent 被拒绝');

  console.log('\n[5.5] session_result 收结果闭环');
  const missingResult = await callTool('session_result', { sessionId: 'no-such-session' });
  ok(missingResult.isError === true && missingResult.content[0].text.includes('会话不存在'), 'session_result 对不存在会话报错', missingResult.content[0].text);
  ok((await callTool('session_result', { sessionId: created.session.id, waitSeconds: 21 })).isError === true, 'session_result 拒绝超过 20 秒的 waitSeconds');
  ok((await callTool('session_result', { sessionId: created.session.id, maxChars: 100 })).isError === true, 'session_result 拒绝越界 maxChars');
  ok((await callTool('session_result', { sessionId: created.session.id, extra: 1 })).isError === true, 'session_result 拒绝未知参数');
  ok((await fetch(`${controlUrl}/sessions/${encodeURIComponent(created.session.id)}/result?waitSeconds=99`, { headers: controlHeaders })).status === 400, 'HTTP result 路由同样拒绝非法 waitSeconds');

  const emptyRes = toolJson(await callTool('session_result', { sessionId: created.session.id })) as {
    running: boolean; lastRunStatus: string | null; reply: unknown;
  };
  ok(!emptyRes.running && emptyRes.lastRunStatus === null && emptyRes.reply === null, '从未运行的会话返回 running=false / lastRunStatus=null / reply=null', JSON.stringify(emptyRes));

  const slowCreate = toolJson(await callTool('sessions_create', {
    agentId: 'codex',
    title: '慢任务闭环验证',
    message: '慢任务闭环验证：请完成后汇报',
  })) as { session: { id: string }; started: boolean };
  ok(slowCreate.started === true, '慢任务已通过 sessions_create 派发');
  let runningSnapshot: {
    running?: boolean;
    reply?: { afterLastUser?: boolean } | null;
  } = {};
  const runningDeadline = Date.now() + 8000;
  while (Date.now() < runningDeadline) {
    const r = await fetch(`${controlUrl}/sessions/${encodeURIComponent(slowCreate.session.id)}/result`, { headers: controlHeaders });
    runningSnapshot = await r.json();
    if (runningSnapshot.running === true) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  ok(runningSnapshot.running === true, '回合执行期间 result 端点如实返回 running=true');
  ok(!runningSnapshot.reply || runningSnapshot.reply.afterLastUser !== true, '回合未完成时 afterLastUser 不为 true', JSON.stringify(runningSnapshot.reply));

  const doneRes = toolJson(await callTool('session_result', { sessionId: slowCreate.session.id, waitSeconds: 10 })) as {
    running: boolean;
    lastRunStatus: string | null;
    reply: { id: string; afterLastUser: boolean; text: string; truncated: boolean } | null;
  };
  ok(
    doneRes.running === false && doneRes.lastRunStatus === 'finished' && doneRes.reply?.afterLastUser === true && doneRes.reply.text.includes('慢任务已完成'),
    'waitSeconds 等待回合结束并收回本轮最新回复',
    JSON.stringify(doneRes)
  );

  const readBack = { sessionId: slowCreate.session.id, replyId: doneRes.reply?.id };
  ok(!!doneRes.reply?.truncated && doneRes.reply.text.includes('更正目标为 77'), '委派回传保留长结果末尾更正');
  const same = toolJson(await callTool('session_result',readBack));
  ok(same.reply.unchanged && !same.reply.text, '按已读编号轮询时不重发正文');
  const segment = toolJson(await callTool('session_result',{...readBack,offset:200,maxChars:300}));
  ok(segment.reply.text.length === 300 && segment.reply.nextOffset === 500,'按当前回复编号分页取回原文');
  ok((await callTool('session_result',{...readBack,replyId:'expired',offset:200})).isError===true,'拒绝失效回复的页码');
  console.log('\n[5.6] 跨会话消息、成员最小权限与 ask_caller 闭环');
  const peerHeaders = (sid: string): Record<string, string> => ({
    [CLAB_CONTROL_TOKEN_HEADER]: control.deriveCallerToken(sid),
    [CLAB_CALLER_SESSION_HEADER]: sid,
    'Content-Type': 'application/json',
  });
  const createIdle = async (title: string) => toolJson(await callTool('sessions_create', { agentId: 'codex', title })) as { session: { id: string } };

  const peerA = (await createIdle('成员会话A')).session.id;
  const peerB = (await createIdle('成员会话B')).session.id;

  ok((await fetch(`${controlUrl}/sessions`, { headers: { [CLAB_CONTROL_TOKEN_HEADER]: control.deriveCallerToken(peerA) } })).status === 401, '派生令牌缺少会话请求头被拒（401）');
  ok(
    (await fetch(`${controlUrl}/sessions`, {
      headers: { [CLAB_CONTROL_TOKEN_HEADER]: control.deriveCallerToken(peerA), [CLAB_CALLER_SESSION_HEADER]: peerB },
    })).status === 401,
    '派生令牌与所声明会话 ID 不一致被拒（401）'
  );
  ok((await fetch(`${controlUrl}/extensions/drift`, { headers: peerHeaders(peerA) })).status === 403, '成员会话读取扩展差异被拒（403）');
  ok(
    (await fetch(`${controlUrl}/extensions/apply`, {
      method: 'POST',
      headers: peerHeaders(peerA),
      body: JSON.stringify({ entries: [{ kind: 'skill', name: 'delta' }] }),
    })).status === 403,
    '成员会话执行扩展同步被拒（403）'
  );
  ok((await fetch(`${controlUrl}/sessions/${encodeURIComponent(peerB)}/result`, { headers: peerHeaders(peerA) })).status === 403, '成员会话不能读取兄弟会话结果（403）');
  ok(
    (await fetch(`${controlUrl}/sessions/${encodeURIComponent(peerB)}/messages`, {
      method: 'POST',
      headers: peerHeaders(peerA),
      body: JSON.stringify({ message: '越权兄弟消息' }),
    })).status === 403,
    '成员会话不能给非上下级兄弟会话发消息（403）'
  );
  res = await fetch(`${controlUrl}/sessions?limit=100`, { headers: peerHeaders(peerA) });
  const peerList = await res.json() as { sessions: Array<{ id: string }> };
  const peerListIds = peerList.sessions.map(s => s.id);
  ok(
    res.status === 200 && peerListIds.includes(peerA) && !peerListIds.includes(peerB) && peerListIds.every(id => id === peerA || id === ASSISTANT_SESSION_ID),
    '成员会话 sessions_list 只返回自身、上级与直接下级',
    peerListIds.join(',')
  );

  // 成员 A 通过控制路由创建自己的下级会话 childC，建立 parent=peerA 的委派边
  res = await fetch(`${controlUrl}/sessions`, {
    method: 'POST',
    headers: peerHeaders(peerA),
    body: JSON.stringify({ agentId: 'codex', title: '成员A的下级会话' }),
  });
  const childCBody = await res.json() as { session?: { id: string }; parentSessionId?: string; started?: boolean };
  ok(res.status === 200 && !!childCBody.session?.id && childCBody.parentSessionId === peerA && childCBody.started === false, '成员会话可创建下级会话并记录上级关系');
  const childC = childCBody.session!.id;
  ok(db.getSession(childC)?.permission_mode === null, '成员创建的子会话仍是默认权限档（null）');
  ok((await fetch(`${controlUrl}/sessions/${encodeURIComponent(childC)}/result`, { headers: peerHeaders(peerA) })).status === 200, '上级成员可读取直接下级会话结果');

  // 成员 A 的 stdio MCP 只暴露 5 个成员工具，绕过列表直调扩展工具仍被宿主拒绝
  const peerSpec = control.clabMcpServerSpec(peerA)!;
  ok(
    peerSpec.secretEnv[CLAB_CALLER_SESSION_ENV] === peerA &&
      peerSpec.secretEnv[CLAB_CONTROL_TOKEN_ENV] !== controlToken &&
      !JSON.stringify({ args: peerSpec.args, env: peerSpec.env }).includes(peerSpec.secretEnv[CLAB_CONTROL_TOKEN_ENV]),
    '成员 MCP 使用会话派生令牌且令牌不进 argv 与非敏感 env'
  );
  peerChild = spawn(peerSpec.command, peerSpec.args, {
    cwd: ROOT,
    env: { ...process.env, ...peerSpec.env, ...peerSpec.secretEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let peerBuf = '';
  let peerErr = '';
  let peerNextId = 0;
  const peerWaiting = new Map<number, { resolve: (v: any) => void }>();
  peerChild.stderr?.on('data', c => { peerErr += String(c); });
  peerChild.stdout?.setEncoding('utf8');
  peerChild.stdout?.on('data', (chunk: string) => {
    peerBuf += chunk;
    let nl = peerBuf.indexOf('\n');
    while (nl >= 0) {
      const line = peerBuf.slice(0, nl).trim();
      peerBuf = peerBuf.slice(nl + 1);
      nl = peerBuf.indexOf('\n');
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number' && peerWaiting.has(msg.id)) {
          const w = peerWaiting.get(msg.id)!;
          peerWaiting.delete(msg.id);
          w.resolve(msg);
        }
      } catch { /* ignore */ }
    }
  });
  const peerRpc = (method: string, params: Record<string, unknown> = {}): Promise<any> => {
    const id = ++peerNextId;
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({ timeout: true, stderr: peerErr.slice(-300) }), 15000);
      peerWaiting.set(id, { resolve: v => { clearTimeout(timer); resolve(v); } });
      peerChild!.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };
  await peerRpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-peer', version: '1' } });
  peerChild.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const peerTools = await peerRpc('tools/list');
  const peerNames = (peerTools.result?.tools ?? []).map((t: any) => t.name).sort();
  ok(peerNames.join(',') === 'ask_caller,send_session_message,session_result,sessions_create,sessions_list', '成员 MCP tools/list 只暴露 5 个成员工具', peerNames.join(','));
  const bypassApply = await peerRpc('tools/call', { name: 'extensions_apply', arguments: { entries: [{ kind: 'skill', name: 'delta' }] } });
  ok(bypassApply.result?.isError === true && bypassApply.result?.content?.[0]?.text?.includes('扩展变化管理只对主控助理开放'), '成员绕过 tools/list 直调扩展工具仍被宿主 403 拒绝');
  peerChild.stdin!.end();
  const peerExit = await Promise.race([
    once(peerChild, 'exit').then(([code]) => code),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 8000)),
  ]);
  ok(peerExit === 0, '成员 MCP 进程优雅退出（code=0）', String(peerExit));
  peerChild = null;

  // 目标运行中消息进入队列并在当前回合结束后自动投递
  const queueStart = await fetch(`${controlUrl}/sessions/${encodeURIComponent(peerB)}/messages`, {
    method: 'POST',
    headers: { ...controlHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '排队目标慢任务：先执行' }),
  });
  const queueStartBody = await queueStart.json() as { delivery?: string; started?: boolean };
  ok(queueStart.status === 200 && queueStartBody.delivery === 'started' && queueStartBody.started === true, '目标空闲时 send_session_message 立即启动（started）', JSON.stringify({ status: queueStart.status, body: queueStartBody }));
  const queueBusyUntil = Date.now() + 8000;
  while (Date.now() < queueBusyUntil) {
    if (streamCalls.some(call => call.sessionId === peerB && call.prompt.includes('排队目标慢任务'))) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const queueSecond = await fetch(`${controlUrl}/sessions/${encodeURIComponent(peerB)}/messages`, {
    method: 'POST',
    headers: { ...controlHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '排队第二条消息' }),
  });
  const queueSecondBody = await queueSecond.json() as { delivery?: string; queued?: boolean; started?: boolean };
  ok(queueSecond.status === 200 && queueSecondBody.delivery === 'queued' && queueSecondBody.queued === true && queueSecondBody.started === false, '目标运行中消息如实返回 queued=true', JSON.stringify(queueSecondBody));
  const drained = await waitUntil(
    () => streamCalls.some(call => call.sessionId === peerB && call.prompt.includes('排队第二条消息')),
    15000
  );
  const peerBOrder = streamCalls.filter(call => call.sessionId === peerB).map(call => call.prompt);
  const firstIdx = peerBOrder.findIndex(p => p.includes('排队目标慢任务'));
  const secondIdx = peerBOrder.findIndex(p => p.includes('排队第二条消息'));
  ok(drained && firstIdx >= 0 && secondIdx > firstIdx, '排队的消息在慢任务结束后自动按序投递');
  const queuedPrompt = db.getMessagesBySession(peerB).find(row => row.role === 'user' && row.content.includes('排队第二条消息'));
  ok(queuedPrompt && db.sessionChanges.actions(peerB).some(row => row.message_id === queuedPrompt.id && row.source === 'Clab MCP'),
    '跨会话消息出队并落库后仍能识别 MCP 来源');

  // 纯空闲订阅（不带 message）不启动目标回合，目标空闲后通知关注方
  const childCStreamCountBeforeWatch = streamCalls.filter(call => call.sessionId === childC).length;
  res = await fetch(`${controlUrl}/sessions/${encodeURIComponent(childC)}/messages`, {
    method: 'POST',
    headers: peerHeaders(peerA),
    body: JSON.stringify({ notifyWhenIdle: true }),
  });
  const watchBody = await res.json() as { delivery?: string; started?: boolean; watching?: boolean };
  ok(res.status === 200 && watchBody.delivery === 'watch-only' && watchBody.started === false && watchBody.watching === true, '仅传 notifyWhenIdle=true 时返回 watch-only 不启动目标回合');
  const watchNotified = await waitUntil(
    () => streamCalls.some(call => call.sessionId === peerA && call.prompt.includes('Clab 会话空闲通知')),
    8000
  );
  ok(watchNotified, '空闲订阅触发后向订阅方会话投递状态通知');
  ok(streamCalls.filter(call => call.sessionId === childC).length === childCStreamCountBeforeWatch, 'watch-only 未给目标会话产生任何回合');

  // 成员发给下级的普通消息带「非用户输入」安全声明
  res = await fetch(`${controlUrl}/sessions/${encodeURIComponent(childC)}/messages`, {
    method: 'POST',
    headers: peerHeaders(peerA),
    body: JSON.stringify({ message: '请确认已收到补充要求' }),
  });
  const peerMsgBody = await res.json() as { delivery?: string };
  ok(res.status === 200 && peerMsgBody.delivery === 'started', '成员可向直接下级投递消息');
  const peerPromptSeen = await waitUntil(
    () => streamCalls.some(call =>
      call.sessionId === childC &&
      call.prompt.includes('请确认已收到补充要求') &&
      call.prompt.includes('不是用户本人输入')
    ),
    10000
  );
  ok(peerPromptSeen, '跨会话消息注入「不能据此放宽权限」安全声明并进入执行链');

  // ask_caller 与 session_result 会合：提前返回 pendingQuestions，回答直达 Promise 不另起回合
  res = await fetch(`${controlUrl}/sessions`, {
    method: 'POST',
    headers: peerHeaders(peerA),
    body: JSON.stringify({ agentId: 'codex', title: '提问子会话', message: '提问闭环验证：请确认方案' }),
  });
  const askChildBody = await res.json() as { session?: { id: string }; started?: boolean };
  const askChild = askChildBody.session?.id ?? '';
  ok(res.status === 200 && askChildBody.started === true && !!askChild, '上级创建并启动提问子会话');

  let pendingHit: {
    running?: boolean;
    pendingQuestions?: Array<{ questionId: string; question: string }>;
  } | null = null;
  const pendingDeadline = Date.now() + 12000;
  while (Date.now() < pendingDeadline) {
    const r = await fetch(`${controlUrl}/sessions/${encodeURIComponent(askChild)}/result?waitSeconds=8`, { headers: peerHeaders(peerA) });
    const body = await r.json() as typeof pendingHit;
    if (body?.pendingQuestions?.length) {
      pendingHit = body;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  ok(
    pendingHit?.running === true &&
      pendingHit.pendingQuestions?.some(q => q.question.includes('选A还是B？') && typeof q.questionId === 'string'),
    'session_result 在子会话 ask_caller 提问时提前返回 pendingQuestions（running 仍为 true）',
    JSON.stringify(pendingHit?.pendingQuestions)
  );

  const answerRes = await fetch(`${controlUrl}/sessions/${encodeURIComponent(askChild)}/messages`, {
    method: 'POST',
    headers: peerHeaders(peerA),
    body: JSON.stringify({ message: '选B方案' }),
  });
  const answerBody = await answerRes.json() as { delivery?: string; started?: boolean; questionId?: string };
  ok(
    answerRes.status === 200 && answerBody.delivery === 'question-answered' && answerBody.started === false,
    'send_session_message 自动匹配待答提问并返回 question-answered',
    JSON.stringify(answerBody)
  );

  const finalAsk = await (await fetch(`${controlUrl}/sessions/${encodeURIComponent(askChild)}/result?waitSeconds=10`, { headers: peerHeaders(peerA) })).json() as {
    running: boolean;
    lastRunStatus: string | null;
    pendingQuestions: unknown[];
    reply: { afterLastUser: boolean; text: string } | null;
  };
  ok(
    finalAsk.running === false &&
      finalAsk.lastRunStatus === 'finished' &&
      finalAsk.reply?.afterLastUser === true &&
      finalAsk.reply.text.includes('收到答案：选B方案') &&
      finalAsk.pendingQuestions.length === 0,
    '答案直达 ask_caller 后子会话完成本轮并产出最终回复',
    JSON.stringify({ status: finalAsk.lastRunStatus, text: finalAsk.reply?.text })
  );
  ok(streamCalls.filter(call => call.sessionId === askChild).length === 1, '提问答复没有另起子会话回合（stream 仅调用 1 次）');
  ok(
    (await callTool('send_session_message', { toSessionId: '', message: 'x' })).isError === true &&
      (await callTool('send_session_message', { toSessionId: childC, message: 'x', extra: 1 })).isError === true &&
      (await callTool('ask_caller', { question: 'x', waitSeconds: 21 })).isError === true,
    '新 MCP 工具参数边界校验生效'
  );

  const malformedBefore = unmatched.length;
  writeLine('{not json');
  const gotParseError = await waitUntil(
    () => unmatched.slice(malformedBefore).some(message => message?.error?.code === -32700),
    5000
  );
  ok(gotParseError, '坏 JSON 返回 -32700');
  ok(!unmatched.some(message => message.nonJson), 'stdout 只有协议帧，没有杂散日志');

  console.log('\n[6] 优雅退出');
  child.stdin!.end();
  const exitCode = await Promise.race([
    once(child, 'exit').then(([code]) => code),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 10000)),
  ]);
  ok(exitCode === 0, 'stdin 关闭后 MCP 进程以 0 退出', String(exitCode));
  child = null;

  console.log('\n[7] 非 Codex 工具面与审批边界');
  const { assistantClabToolsAvailable } = await import('../server/assistant/availability.ts');
  ok(
    ['codex', 'claude', 'workbuddy', 'antigravity'].every(id => assistantClabToolsAvailable(id)),
    'Codex / Claude / WorkBuddy / 可续接 ACP(Antigravity) 判定为支持'
  );
  ok(!assistantClabToolsAvailable('no-such-agent') && !assistantClabToolsAvailable('qoder'), '未接入的 Agent 不虚报工具可用');

  const { createCanUseToolBridge } = await import('../server/agents/adapters/sdkApproval.ts');
  const { AsyncQueue, PendingReplies } = await import('../server/agents/channel.ts');
  const mkBridge = (clabTools: boolean) => createCanUseToolBridge({
    queue: new AsyncQueue(),
    replies: new PendingReplies(),
    memory: { allow: new Set(), deny: new Set() },
    ctx: { sessionId: 'unit-s', prompt: 'hi', permissionMode: 'plan', allowedTools: [], clabTools } as never,
    sessionId: 'unit-s',
    options: [],
    expiresInMs: 1000,
  });
  ok((await mkBridge(true)('mcp__clab__session_result', { sessionId: 'x' })).behavior === 'allow', 'plan 权限档下本轮已接入的 mcp__clab__* 直接放行');
  ok((await mkBridge(false)('mcp__clab__session_result', { sessionId: 'x' })).behavior === 'deny', '本轮未接入 clabTools 时 mcp__clab__* 一律拒绝');

  const { configKeyOf, configDiff } = await import('../server/agents/adapters/sdk.ts');
  const baseCfg = { sessionId: 's-cfg', cwd: ROOT, permissionMode: 'plan' } as const;
  const kBase = configKeyOf(baseCfg as never);
  const kClab = configKeyOf({ ...baseCfg, clabTools: true } as never);
  const kHist = configKeyOf({ ...baseCfg, historySearchTool: true } as never);
  const kBoth = configKeyOf({ ...baseCfg, historySearchTool: true, clabTools: true } as never);
  ok(
    configDiff(kBase, kClab) === 'structural' && configDiff(kHist, kBoth) === 'structural' && configDiff(kClab, kHist) === 'structural',
    'SDK 会话池在 clabTools 变化（含叠加 history 时）判为 structural 重建'
  );

  const { findDef } = await import('../server/agents/definitions.ts');
  const claudeArgs = findDef('claude')?.cli?.buildArgs('hi', { sessionId: 's-cli', clabTools: true, permissionMode: 'default', inputFormat: 'stream-json' } as never) ?? [];
  ok(claudeArgs.includes('--mcp-config'), 'Claude CLI buildArgs 挂载 --mcp-config');
  const mcpFileText = fs.readFileSync(claudeArgs[claudeArgs.indexOf('--mcp-config') + 1], 'utf8');
  ok(mcpFileText.includes('"clab"') && !mcpFileText.includes(controlToken), 'Claude --mcp-config 文件含 clab 且不含令牌');
} finally {
  if (child && child.exitCode == null) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  }
  if (peerChild && peerChild.exitCode == null) {
    spawn('taskkill', ['/pid', String(peerChild.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  }
  registry.get = originalGet as typeof registry.get;
  registry.ensureProbedInBackground = originalEnsureProbe;
  await new Promise<void>(resolve => server.close(() => resolve()));
  await closeTestDatabases(DATA);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}

console.log(`\nAssistant control 结果：${pass} 通过 / 0 失败`);
