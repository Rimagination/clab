/**
 * Agent 详情页状态文案 token 闸门（2026-11-25）。
 *
 * 背景：每个适配器原来把「结论 + 限制 + 文件时间」拼成一句 message，
 * 详情页原样显示 —— WorkBuddy 露出 keyblob 时间、ACP 露出「凭据未校验」，
 * 换个 Agent 又冒出新长句。改造后收成唯一出口 `src/agentStatusCopy.ts`：
 * 主行只有结论，解释性内容只在「没有真实检测结论」时作为次级提示出现。
 *
 * 覆盖：
 *   [1] 纯函数：statusSummary/statusDetail 优先；无新字段时按旧的 message 拆句，
 *       长解释不会渗进主行。
 *   [2] 真实检测通过（lastCanary.state === 'ok'）=> 探测期的未校验 / 文件时间一律收起。
 *   [3] 本机就绪可以直接发消息，后台测试消息的超时不覆盖可用状态。
 *   [4] 各适配器都填了新字段：sdk / acp / http / registry（探测超时）/ claude / codex。
 *       —— 新 Agent 只要走这套契约，详情页就不会再各拼各的。
 *   [5] 详情页：状态行读 token 层、接入方式下面不再挂 installHint 灰色散文、
 *       状态词仍在第一位（A177/A178 的判据不能丢）。
 *
 * 反向探针（硬要求）：
 *   `node --import tsx scripts/verify-agent-status-copy.ts --probe no-summary`
 *   改走旧 message 直出（即退回改造前的行为），[1]/[2] 必须变红。
 *
 * 运行：`npm run verify:agent-status-copy`（已挂 verify:ui 链尾）。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentStatusCopy } from '../src/agentStatusCopy';
import { agentEntryAction } from '../src/types';
import { toAgentInfo } from '../server/agents/types';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = process.argv.includes('--probe')
  ? process.argv[process.argv.indexOf('--probe') + 1]
  : '';

let passed = 0;
const failures: string[] = [];
function ok(cond: boolean, desc: string, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ✓ ${desc}${detail ? `（${detail}）` : ''}`);
  } else {
    failures.push(desc);
    console.log(`  ✗ ${desc}${detail ? ` —— ${detail}` : ''}`);
  }
}
function section(name: string) {
  console.log(`\n${name}`);
}

type StatusLike = Parameters<typeof agentStatusCopy>[0]['status'];

function copyOf(status: StatusLike) {
  const agent = { kind: 'acp' as const, status };
  if (PROBE === 'no-summary') {
    // 反向探针：无视 token 字段，直接按旧行为把 message 当主行。
    return { primary: status.message ?? '', detail: undefined as string | undefined };
  }
  return agentStatusCopy(agent);
}

// ============= [1] 纯函数：结论 / 说明分层 =============
section('[1] 结论与说明必须分层');
{
  const c = copyOf({
    availability: 'ready',
    installed: true,
    message: '检测到本地登录态（未校验）：catex（keyblob 最后更新 2026-11-09 10:38）',
    statusSummary: '检测到本地登录态：catex',
    statusDetail: '未校验；keyblob 文件时间 2026-11-09 10:38（仅供参考）',
  });
  ok(c.primary === '在线，检测到本地登录态：catex', '主行 = 状态词 + 结论', c.primary);
  ok(!/keyblob/.test(c.primary), '主行不许出现 keyblob 这类文件时间');
  ok(!!c.detail && /未校验/.test(c.detail), '文件时间/未校验降级到次级提示', c.detail ?? '(无)');
  ok(!!c.detail && /keyblob 文件时间/.test(c.detail), '文件时间只出现在次级提示里');

  const legacy = copyOf({
    availability: 'ready',
    installed: true,
    lastCanary: { state: 'ok', at: '2026-11-25T10:19:00.000Z' } as StatusLike['lastCanary'],
    message: '已通过环境变量配置凭据（未校验）',
  });
  ok(
    legacy.primary === '在线，已通过环境变量配置凭据',
    '没有新字段时按旧 message 拆句，结论仍干净',
    legacy.primary
  );
  ok(legacy.detail === undefined, '真实检测已通过 => 未校验提示收起', legacy.detail ?? '(已收起)');
}

// ============= [2] 真实检测通过后不再挂陈旧提示 =============
section('[2] 真实检测通过后不显示陈旧提示');
{
  const c = copyOf({
    availability: 'ready',
    installed: true,
    lastCanary: { state: 'ok', at: '2026-11-25T10:19:00.000Z' } as StatusLike['lastCanary'],
    message: 'ACP 握手成功（凭据未校验；会话创建未验证）：DeepSeek Harness v1.2.3',
    statusSummary: 'ACP 握手成功：DeepSeek Harness v1.2.3',
    statusDetail: '凭据未校验；会话创建未验证',
  });
  ok(c.primary === '在线，ACP 握手成功：DeepSeek Harness v1.2.3', '主行只留结论', c.primary);
  ok(c.detail === undefined, '检测通过后「凭据未校验」不再冒充事实', c.detail ?? '(已收起)');

  // 失败态不能被实时状态掩盖：超时/未装这类结论必须原样出现。
  const timeout = copyOf({
    availability: 'unknown',
    installed: false,
    message: '探测超时：已等待 60 秒仍未返回',
    statusSummary: '探测超时',
    statusDetail: '已等待 60 秒仍未返回',
    probeState: 'timeout',
  });
  ok(/^探测超时/.test(timeout.primary), 'A177/A178：状态词仍在第一位', timeout.primary);
  ok(timeout.detail === '已等待 60 秒仍未返回', '等待秒数降到次级提示', timeout.detail ?? '(无)');
}

section('[3] 本机已连接可以直接发消息');
{
  const c = copyOf({
    availability: 'ready',
    installed: true,
    message: '检测到本地登录态（未校验）',
    statusSummary: '检测到本地登录态',
    statusDetail: '未校验',
  });
  ok(/^在线/.test(c.primary), '本机就绪无需测试消息', c.primary);
  ok(!/真实检测/.test(c.detail ?? ''), '无须用户另外完成测试');

  const descriptor = { id: 'antigravity', name: 'Antigravity CLI', kind: 'acp', capabilities: ['chat'] } as const;
  const probedAt = '2026-11-29T01:00:00.000Z';
  const checkedAt = '2026-11-29T01:01:00.000Z';
  const connected = toAgentInfo({ ...descriptor, capabilities: ['chat'] }, {
    installed: true, availability: 'ready', probedAt,
    lastCanary: { state: 'failed', at: checkedAt, diagnostic: { source: 'canary', class: 'unknown', at: checkedAt } },
  });
  ok(connected.status.availability === 'ready' && agentEntryAction(connected) === 'chat', '测试消息超时保留可用的 CLI 和发消息入口');
  ok(agentEntryAction({ ...connected, diagnostic: undefined, status: { ...connected.status, availability: 'unknown', probeState: 'timeout' } }) === 'chat',
    '已安装但连接未确认仍能发消息');
  ok(agentEntryAction({ ...connected, diagnostic: undefined, status: { ...connected.status, availability: 'needs-auth' } }) === 'login',
    '明确需要登录时引导用户登录');
  ok(agentEntryAction({ ...connected, diagnostic: { class: 'network', at: checkedAt, source: 'runtime' },
    status: { ...connected.status, availability: 'unreachable' } }) === 'chat',
    'Antigravity 网络恢复后可直接从资料页重新发消息');

  const openCode = { ...connected, id: 'opencode', kind: 'cli' as const, diagnostic: undefined,
    status: { installed: false, availability: 'not-installed' as const, probedAt,
      desktopInstallations: [{ name: 'OpenCode 桌面版', path: 'OpenCode.exe' }] } };
  ok(agentStatusCopy(openCode).primary === '桌面已装，缺 CLI' && agentEntryAction(openCode) === 'install',
    '桌面端存在时提示缺 CLI，而不是要求重装桌面端');
  const claude = { ...connected, id: 'claude', kind: 'sdk' as const, diagnostic: undefined,
    status: { installed: false, availability: 'not-installed' as const, probedAt,
      sdkMissing: true as const, version: '2.1.284' } };
  ok(agentStatusCopy(claude).primary === 'CLI 已装，缺 SDK' && agentEntryAction(claude) === 'install',
    '显示本机 CLI，并引导安装缺失的 SDK');
}

// ============= [4] 各适配器都填 token 字段 =============
section('[4] 适配器侧统一填充 statusSummary / statusDetail');
{
  const files = [
    'server/agents/adapters/sdk.ts',
    'server/agents/adapters/acp.ts',
    'server/agents/adapters/http.ts',
    'server/agents/adapters/claude-sdk.ts',
    'server/agents/adapters/codex-sdk.ts',
    'server/agents/registry.ts',
  ];
  for (const rel of files) {
    const src = readFileSync(path.join(ROOT, rel), 'utf8');
    ok(/statusSummary:/.test(src), `${rel} 填了 statusSummary`);
  }
  // 旧的拼接长句不许再回潮到 message（WorkBuddy 的 keyblob 括号是最典型的一处）。
  const sdk = readFileSync(path.join(ROOT, 'server/agents/adapters/sdk.ts'), 'utf8');
  ok(
    !/keyblob 最后更新 \$\{/.test(sdk) || /statusDetail/.test(sdk),
    'keyblob 时间走 statusDetail，不再拼进结论'
  );
}

// ============= [5] 详情页渲染契约 =============
section('[5] 详情页按 token 层渲染');
{
  const src = readFileSync(
    path.join(ROOT, 'src/components/AgentDetailSections.tsx'),
    'utf8'
  );
  ok(/agentStatusCopy\(agent\)/.test(src), '状态行走 agentStatusCopy 单出口');
  ok(/data-agent-status-detail/.test(src), '次级提示带稳定锚点（闸门可定位）');
  ok(/\(entry === 'details' \|\| view\.key !== 'ready'\) && statusCopy\.detail/.test(src),
    '未就绪的 chat 入口也显示连接详情原因');
  ok(/data-agent-connection-check/.test(src) && /<GroupAgentCheck/.test(src),
    '未就绪的资料页提供单 Agent 连接状态与重新检测入口');
  ok(/data-agent-environment/.test(src), 'Antigravity 资料页显示环境状态');
  ok(
    !/agent\.installHint && !showInstallCard/.test(src),
    '接入方式下面不再挂 installHint 灰色散文'
  );
  const panel = readFileSync(path.join(ROOT, 'src/components/AgentDetailPanel.tsx'), 'utf8');
  ok(!/data-agent-reprobe|data-agent-canary-run/.test(`${src}\n${panel}`), '资料页不使用旧的全量手动检测按钮');
  ok(/data-start-chat/.test(panel) && /entry === 'login' && agent.login/.test(panel), '资料页显示发消息或登录入口');
}

console.log(
  `\n${failures.length === 0 ? '全部通过' : '存在失败'}：${passed} 通过 / ${failures.length} 失败`
);
if (failures.length) {
  console.log(failures.map(f => ` - ${f}`).join('\n'));
  process.exit(1);
}
