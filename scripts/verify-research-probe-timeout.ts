// Must execute before importing permission/agent modules: definitions import the
// adapter graph, which can load db.ts and open SQLite as a module side effect.
import './lib/temp-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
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
check('版本不明的 Antigravity 不因检测超时获得只读能力',
  !permissionSupportFor('antigravity', undefined).enforced.includes('plan'));
check('明确不支持只读的成员继续被能力门禁拒绝',
  !permissionSupportFor('cursor', 'latest').enforced.includes('plan'));

console.log(`PASS ${passed.length} research probe timeout checks`);
for (const name of passed) console.log(`  ✓ ${name}`);
