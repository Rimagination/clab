// Must execute before importing permission/agent modules: definitions import the
// adapter graph, which can load db.ts and open SQLite as a module side effect.
import './lib/temp-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  researchMembersToProbe,
  ensureResearchMembersProbed,
  researchProbeSkipReason,
  RESEARCH_PROBE_BUDGET_MS,
} from '../server/research-probe.js';
import { permissionSupportFor } from '../server/agents/permissions.js';

const passed: string[] = [];
function check(name: string, value: boolean) {
  assert.ok(value, name);
  passed.push(name);
}

const candidates = ['codex', 'opencode', 'antigravity', 'other', 'pi'];
const needed = researchMembersToProbe(candidates, {
  canEnforce: id => id === 'codex', hasProbedResult: () => false,
  get: id => ({ status: { onDemand: id !== 'pi' } }),
}, true);
assert.deepEqual(needed, ['opencode', 'antigravity']);
check('按需连接只预检已发现且只读能力取决于版本的成员', !needed.includes('codex'));

const routeSource = fs.readFileSync(new URL('../server/routes/chat.ts', import.meta.url), 'utf8');
check('仅研究预检接入研究专用预算',
  /if \(isResearch\) await ensureResearchMembersProbed\(eligibleToProbe, registry\.ensureProbed\.bind\(registry\)\)/.test(routeSource));
check('普通群聊仍使用注册表默认预算',
  /else await registry\.ensureProbed\(eligibleToProbe\)/.test(routeSource));

// A member that takes slightly longer than the ordinary 3s budget must finish
// preflight and remain ready for planning.
let ready = false;
const slowResult = await ensureResearchMembersProbed(['slow'], async (_ids, budgetMs) => {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('research preflight timed out')), budgetMs);
    setTimeout(() => { ready = true; clearTimeout(timer); resolve(); }, 3_250);
  });
  return { timedOut: [] };
});
check('成员略超普通 3 秒后就绪时研究预检等待完成', ready && slowResult.timedOut.length === 0);

// A stuck probe still has a hard cap and receives an explicit timeout label.
const started = Date.now();
const hungResult = await ensureResearchMembersProbed(['hung'], async (_ids, budgetMs) =>
  new Promise(resolve => setTimeout(() => resolve({ timedOut: ['hung'] }), budgetMs)));
const elapsed = Date.now() - started;
check('卡死探测在研究专用上限结束', hungResult.timedOut[0] === 'hung' && elapsed <= RESEARCH_PROBE_BUDGET_MS + 500);
check('超时成员显示检测超时', researchProbeSkipReason({ availability: 'unknown', probeState: 'timeout' }) === '检测超时');

check('需登录成员保留登录原因', researchProbeSkipReason({ availability: 'needs-auth' }) === '需重新登录');
check('未安装成员保留未安装原因', researchProbeSkipReason({ availability: 'not-installed' }) === '未安装');
check('网络不可达显示探测给出的具体原因',
  researchProbeSkipReason({ availability: 'unreachable', statusDetail: '网络不通' }) === '网络不通');
check('版本不明的 OpenCode 不因检测超时获得只读能力',
  !permissionSupportFor('opencode', undefined).enforced.includes('plan'));
check('明确不支持只读的成员继续被能力门禁拒绝',
  !permissionSupportFor('cursor', 'latest').enforced.includes('plan'));

// Cold start through the real route: no status has been probed yet, so the version is unknown.
// Only the probe itself and the model call are replaced.
process.env.CLAB_AUTO_REFLECT = '0';
process.env.CLAB_LOCAL_TOKEN = 'research-cold-start';
const { once } = await import('node:events');
const { app } = await import('../server/index.js');
const db = await import('../server/db.js');
const { registry } = await import('../server/agents/registry.js');
const inner = registry as unknown as {
  statuses: Map<string, Record<string, unknown>>; probedAt: Map<string, number>;
  probeOne: (id: string) => Promise<unknown>; prewarm: () => void; probeAll: () => Promise<unknown>;
};
inner.prewarm = () => {};
inner.probeAll = async () => [];
type Probe = { version?: string; hang?: boolean };
let probes: Record<string, Probe> = {};
let probed: string[] = [];
inner.probeOne = async id => {
  probed.push(id);
  const result = probes[id] ?? {};
  if (result.hang) return new Promise(() => {});
  await new Promise(resolve => setTimeout(resolve, 60));
  inner.statuses.set(id, { availability: 'ready', installed: true, version: result.version, probedAt: new Date().toISOString() });
  inner.probedAt.set(id, Date.now());
};
let streamed: { id: string; mode?: string }[] = [];
registry.stream = async function* (id: string, ctx: { prompt: string; permissionMode?: string }) {
  streamed.push({ id, mode: ctx.permissionMode });
  const content = ctx.prompt.includes('<report-data>') ? '{"issues":[]}'
    : ctx.prompt.includes('只输出 JSON {"assessment"') ? '{"assessment":"已核对。","followUp":"","reason":""}'
    : ctx.prompt.includes('依据下列带编号的原文摘录写一份') ? '【报告正文】\n站点数据可用 [[S1]]。'
    : JSON.stringify({ sources: [{ url: 'https://example.org/' + id, title: 'fixture', excerpt: 'Daily measurements.', finding: 'Available.', locator: 'Table 1' }] });
  yield { type: 'text', content };
  yield { type: 'done' };
} as unknown as typeof registry.stream;
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address() as { port: number };
async function research(name: string, next: Record<string, Probe>) {
  inner.statuses.clear();
  inner.probedAt.clear();
  probes = next; probed = []; streamed = [];
  const now = new Date().toISOString();
  db.createSession({ id: name, title: name, agent_id: null, model: '', sdk_session_id: null, kind: 'group',
    agent_ids: '["opencode","codex"]', permission_mode: 'plan', orchestration: 'research', created_at: now, updated_at: now } as never);
  const start = Date.now();
  const response = await fetch(`http://127.0.0.1:${address.port}/api/group-chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-clab-token': process.env.CLAB_LOCAL_TOKEN! },
    body: JSON.stringify({ sessionId: name, message: '研究站点气象观测在低温预警中的应用。',
      agentIds: ['opencode', 'codex'], permissionMode: 'plan', orchestration: 'research' }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return { text, elapsed: Date.now() - start, calls: streamed.filter(call => call.id === 'opencode') };
}

const cold = await research('cold', { codex: { version: '1.0.0' }, opencode: { version: '2.6.7' } });
check('刚启动、尚未检测过的 OpenCode 先检测', probed.includes('opencode'));
check('检测到支持只读的版本后参与研究，且全程只读',
  cold.calls.length > 0 && cold.calls.every(call => call.mode === 'plan') && !/OpenCode[^"]*（/.test(cold.text));

const old = await research('old', { codex: { version: '1.0.0' }, opencode: { version: '2.6.6' } });
check('检测后版本不支持只读的成员仍被跳过', probed.includes('opencode') && !old.calls.length && /OpenCode[^"]*（无法保证只读）/.test(old.text));

const unclear = await research('unclear', { codex: { version: '1.0.0' }, opencode: {} });
check('检测后版本仍不明确的成员仍被跳过', probed.includes('opencode') && !unclear.calls.length && /OpenCode[^"]*（无法保证只读）/.test(unclear.text));

const hung = await research('hung', { codex: { version: '1.0.0' }, opencode: { hang: true } });
check('检测卡住时按 8 秒上限结束，写明检测超时且不放行',
  !hung.calls.length && hung.elapsed >= 7_500 && hung.elapsed < 12_000 && /OpenCode[^"]*（检测超时）/.test(hung.text));
server.close();
server.closeAllConnections();

console.log(`PASS ${passed.length} research probe timeout checks`);
for (const name of passed) console.log(`  ✓ ${name}`);
process.exit(0);
