/**
 * 权限模式强制能力验证（P4-5）。
 *
 * 这个脚本存在的核心目的：**防止「声称支持」与「实现真的做了」脱节**。
 *
 * 背景：`permissionMode` 一直是声明式参数，但并非每个适配器都会把它翻译成
 * CLI 的实际开关。实测（2026-10-17 逐个查 `--help`）发现 5 个可用 Agent 里
 * 有 3 个落不了地 —— 于是「问答 = 只读」在它们身上是空承诺。
 *
 * 本次的修法不是「统一加白名单」（各 CLI 根本没这个开关），而是：
 *   1. 能落地的真的落地（codex 接上 `-s/--sandbox`）；
 *   2. 落不了的，把能力边界如实暴露给 UI。
 *
 * 因此本脚本断言两类东西：
 *   - **映射正确**：权限模式 → CLI 参数，逐条对照 `--help` 实测的取值；
 *   - **声称一致**：矩阵里声称支持某模式，就必须能证明实现真的产出了对应参数
 *     （CLI 看 buildArgs，SDK 看源码）。这条是本脚本的主线。
 *
 * 全离线、不碰数据库、不需要任何 Agent 在线。
 * 运行：npx tsx scripts/verify-permission.ts
 */
// 必须先于所有 server/** import：把 CLAB_DATA_DIR 指向临时目录，绝不触碰真实 data/
import './lib/temp-data-dir.js';
import { readFileSync } from 'node:fs';
import { AGENT_DEFS, findDef } from '../server/agents/definitions.js';
import {
  codexSandboxFor,
  permissionSupportFor,
  canEnforce,
  modeUnavailable,
  describeEnforcementGap,
} from '../server/agents/permissions.js';
import { SCENARIOS, enforcementGap, restrictsDangerousTools, isModeGap, supportLimitation, PERMISSION_MODE_LABEL } from '../src/scenarios.js';
import {
  categorizeTool,
  decideToolAccess,
  decideAcpToolAccess,
  knownToolNames,
} from '../server/agents/toolPolicy.js';
import type { PermissionMode } from '../server/agents/types.js';
import type { ScenarioTool } from '../shared/scenarios.js';

const failures: string[] = [];
const checks = { total: 0 };

function ok(cond: boolean, label: string, detail?: string) {
  checks.total++;
  if (!cond) failures.push(detail ? `${label} —— ${detail}` : label);
}

function eq(actual: unknown, expected: unknown, label: string) {
  checks.total++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      实际: ${a}\n      期望: ${e}`);
}

function section(title: string) {
  console.log(`\n— ${title}`);
}

const MODES: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];

// ── 静态判据的公共工具 ────────────────────────────────────────────────
// 旧版 10 条断言钉死「某个文件里的某一行字面量」，实现搬家/i18n 化/新增工具后
// 一起假红。现在统一改成「不变量 + 反向探针」：判据抽成纯函数，改坏实现必须变红。

/** 只认代码不认注释：注释里写了 `decideToolAccess()` 不算接线（§30 纪律）。 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    // `[^:]` 守卫 `http://` 这类字符串里的双斜杠。
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** 从 i18n 字典读一个 key 的字面值：只认「独占一行的 'key': 'value'」。 */
function i18nValue(src: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^\\s*'${escaped}':\\s*'([^']*)'`, 'm').exec(src);
  return m ? m[1] : null;
}

/** 审批桥文件由 sdk.ts 的 import 路径决定，不把文件名写死在断言里。 */
function readSdkApproval(sdkSrc: string): string {
  const m = /import\s*\{[^}]*createCanUseToolBridge[^}]*\}\s*from\s*['"]\.\/([\w.-]+)\.js['"]/.exec(sdkSrc);
  if (!m) return '';
  try {
    return readFileSync(new URL(`../server/agents/adapters/${m[1]}.ts`, import.meta.url), 'utf8');
  } catch {
    return '';
  }
}

/** KB MCP 放行名单读自权威常量，不把两个工具名抄进期望值。 */
function kbAllowedIds(): string[] {
  const src = readFileSync(new URL('../server/kb/tool.ts', import.meta.url), 'utf8');
  const m = /export const KB_MCP_ALLOWED_TOOL_IDS\s*=\s*\[([^\]]*)\]/.exec(src);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]) : [];
}

/**
 * 「声称支持 permissionMode」的跨文件契约。
 * 只认三件事，不认实现住在哪个文件、函数叫什么：
 *   ① SDK 适配器把本轮 ctx 接进审批桥（否则 allowedTools / permissionMode 没人读）；
 *   ② 审批桥里白名单 gate 真的存在、被拒时真的 deny，且位于 bypass 之前；
 *   ③ 桥里确有 bypassPermissions 分支。
 */
function sdkApprovalContract(sdkSrc: string, approvalSrc: string): boolean {
  const sdk = stripComments(sdkSrc);
  const bridge = stripComments(approvalSrc);
  const imported = /import\s*\{[^}]*createCanUseToolBridge[^}]*\}\s*from\s*['"][^'"]+['"]/.test(sdk);
  const wired = /createCanUseToolBridge\s*\(\s*\{[\s\S]*?^\s*ctx\s*,/m.test(sdk);
  const gateAt = bridge.search(/decideToolAccess\s*\(\s*ctx\.allowedTools\s*,/);
  const denied = /if\s*\(\s*!gate\.allowed\s*\)[\s\S]{0,260}?behavior:\s*['"]deny['"]/.test(bridge);
  const bypassAt = bridge.search(/\bmode\s*===\s*['"]bypassPermissions['"]/);
  const modeAt = bridge.indexOf('const mode = toolApprovalMode(ctx)');
  return imported && wired && gateAt >= 0 && denied && gateAt < modeAt && modeAt < bypassAt;
}

/** CLI 双向通道必须遵守同一条顺序（两家适配器分叉 = 换个 Agent 就能绕过白名单）。 */
function cliApprovalContract(cliSrc: string): boolean {
  const code = stripComments(cliSrc).split('const gate = decideToolAccess(ctx.allowedTools, ask.toolName);');
  if (code.length !== 2) return false;
  const denied = code[1].indexOf('!gate.allowed');
  const modeAt = code[1].indexOf('const mode = toolApprovalMode(ctx)');
  return denied >= 0 && denied < modeAt && modeAt < code[1].indexOf("mode === 'bypassPermissions'");
}

/**
 * ACP 通道契约：每轮权限（白名单 / fullAccess / clabTools）按会话存进 turnPermissions，
 * `session/request_permission` 读回同一个 map 交给 decideAcpToolAccess，被拒时回 deny；
 * fullAccess 自动放行也必须走这份每轮状态。
 */
function acpPermissionContract(acpSrc: string): boolean {
  const code = stripComments(acpSrc);
  const stored = code.includes('this.turnPermissions.set(acpSessionId, {') &&
    code.includes('allowedTools: ctx.conversationOnly ? [] : ctx.allowedTools,') &&
    code.includes("permissionMode: ctx.conversationOnly ? 'default' : ctx.permissionMode,") &&
    code.includes('liveApproval: ctx.conversationOnly ? undefined : ctx.liveApproval,');
  const readBack = /const\s+permissions\s*=\s*this\.turnPermissions\.get\s*\(\s*acpSessionId\s*\)/.test(code);
  const gate = code.includes('decideAcpToolAccess(') && /decideAcpToolAccess\(\s*permissions\?\.allowedTools,/.test(code);
  const denied = /if \(!allowed\) \{[\s\S]{0,250}reply\(once\('reject_once'\)\)/.test(code);
  const modeAt = code.indexOf('toolApprovalMode(permissions)');
  const fullAccessAllow = code.includes("const allow = once('allow_once')") &&
    code.indexOf('if (!allowed)') < modeAt && modeAt < code.indexOf("if (mode === 'bypassPermissions' ||");
  return stored && readBack && gate && denied && fullAccessAllow;
}

/**
 * claude `--allowedTools` 名单不变量。
 * 类别口径来自 toolPolicy 的分类表（独立判据），不从 CLAUDE_TOOL_NAMES 读 ——
 * 后者是实现本身，拿它验证自己等于放水。
 */
function claudeWhitelistContract(
  names: readonly string[],
  kbIds: readonly string[],
  expected: readonly string[]
): boolean {
  const scene = names.filter(n => !kbIds.includes(n));
  if (scene.length === 0) return false;
  if (!scene.every(n => expected.includes(categorizeTool(n) ?? ''))) return false;
  if (scene.some(n => ['escalation', 'meta'].includes(categorizeTool(n) ?? ''))) return false;
  if (!expected.every(c => scene.some(n => categorizeTool(n) === c))) return false;
  const kb = names.filter(n => kbIds.includes(n));
  return kb.length === kbIds.length && kb.every(n => kbIds.includes(n));
}

/** 权限选择器与提示文案必须同词；选择器走 i18n key，不许回退硬编码中文。 */
function permissionLabelContract(
  chatInputSrc: string,
  zhSrc: string,
  labels: Record<PermissionMode, string>
): boolean {
  const code = stripComments(chatInputSrc);
  const block = /const PERMISSION_MODE_CONFIG[^=]*=\s*\{([\s\S]*?)\n\};/.exec(code)?.[1] ?? '';
  if (!block) return false;
  if (!/t\(config\.shortKey\)/.test(code)) return false;
  for (const m of MODES) {
    const entry = new RegExp(`'${m}'\\s*:\\s*\\{([\\s\\S]*?)\\n\\s*\\},`).exec(block)?.[1] ?? '';
    const key = /shortKey:\s*'([^']+)'/.exec(entry)?.[1] ?? '';
    if (!key || i18nValue(zhSrc, key) !== labels[m]) return false;
  }
  return true;
}

// 三份源码只读一次，D / I-4 / J-7 共用
const SDK_SRC = readFileSync(new URL('../server/agents/adapters/sdk.ts', import.meta.url), 'utf8');
const APPROVAL_SRC = readSdkApproval(SDK_SRC);
const CLI_SRC = readFileSync(new URL('../server/agents/adapters/cli.ts', import.meta.url), 'utf8');
const CHAT_INPUT_SRC = readFileSync(new URL('../src/components/ChatInput.tsx', import.meta.url), 'utf8');
const ZH_SRC = readFileSync(new URL('../src/i18n/zh.ts', import.meta.url), 'utf8');
const KB_IDS = kbAllowedIds();

/** 取某个 CLI Agent 的 buildArgs 结果 */
import { advertisesAutoApproval, openCodeMode } from '../server/agents/native-modes.js';
function argsOf(agentId: string, mode: PermissionMode | undefined, extra: Record<string, unknown> = {}) {
  const def = findDef(agentId);
  if (!def?.cli) throw new Error(`找不到 ${agentId} 的 cli 定义`);
  return def.cli.buildArgs('PROMPT', {
    sessionId: 's',
    prompt: 'PROMPT',
    permissionMode: mode,
    ...extra,
  } as Parameters<typeof def.cli.buildArgs>[1]);
}

// ============= A. codex 沙箱映射 =============
section('A. codex 权限模式 → 沙箱策略');

eq(codexSandboxFor('plan'), 'read-only', 'plan 映射为只读沙箱');
eq(codexSandboxFor('acceptEdits'), 'workspace-write', 'acceptEdits 映射为可写工作区');
eq(codexSandboxFor('bypassPermissions'), 'danger-full-access', 'bypassPermissions 映射为全放行');
eq(codexSandboxFor('default'), null, 'default 不指定沙箱（交给 codex 自身默认策略）');
eq(codexSandboxFor(undefined), null, '未传权限模式时不指定沙箱');

// 取值必须落在 `codex exec --help` 实测的枚举里，防止拼错一个不存在的值
const CODEX_SANDBOX_VALUES = ['read-only', 'workspace-write', 'danger-full-access'];
for (const mode of MODES) {
  const v = codexSandboxFor(mode);
  if (v) ok(CODEX_SANDBOX_VALUES.includes(v), `codex 沙箱取值合法：${mode} → ${v}`);
}

// ============= B. codex buildArgs 真的带上了参数 =============
section('B. codex 命令行参数');

const codexPlan = argsOf('codex', 'plan');
ok(
  codexPlan.includes('-s') && codexPlan.includes('read-only'),
  'plan 模式下真的产出 -s read-only',
  codexPlan.join(' ')
);
eq(
  [argsOf('codex', 'acceptEdits').includes('workspace-write'), argsOf('codex', 'bypassPermissions').includes('danger-full-access')],
  [true, true],
  '其余两档也真的产出对应沙箱值'
);
ok(!argsOf('codex', 'default').includes('-s'), 'default 模式不注入 -s');
ok(!argsOf('codex', undefined).includes('-s'), '未传模式时不注入 -s');
eq(argsOf('codex', 'plan').at(-1), 'PROMPT', 'prompt 仍是最后一个参数');
ok(
  argsOf('codex', 'plan').slice(0, 2).join(' ') === 'exec --skip-git-repo-check',
  '保留了原有 exec 子命令与跳过 git 检查'
);
const withModel = argsOf('codex', 'plan', { model: 'o3' });
ok(withModel.includes('-m') && withModel.includes('o3'), '带模型时仍有 -m <model>');

// ============= C. gemini 回归（改动不应影响它） =============
section('C. gemini 审批模式（回归）');

const geminiMap: Array<[PermissionMode, string]> = [
  ['plan', 'plan'],
  ['acceptEdits', 'auto_edit'],
  ['bypassPermissions', 'yolo'],
  // default → default（gemini 自己的默认档「逐次询问」）。
  // 历史 bug：曾映射成 plan（只读），把「询问失败时的降级」和「只读模式」
  // 混为一谈，「工作场景 + gemini 改不了文件」就是这么来的。
  // gemini 0.63.0 --help 实测：default=prompt for approval，plan=read-only mode。
  ['default', 'default'],
];
for (const [mode, expected] of geminiMap) {
  const a = argsOf('gemini', mode);
  const i = a.indexOf('--approval-mode');
  eq(i >= 0 ? a[i + 1] : null, expected, `gemini ${mode} → --approval-mode ${expected}`);
}
// default 现在是忠实映射，矩阵必须把它算作「能强制」
ok(
  permissionSupportFor('gemini').enforced.includes('default'),
  'gemini 把 default 算作「能强制」（已按 gemini 语义忠实映射）'
);
ok(
  !(permissionSupportFor('gemini') as { deviates?: string[] }).deviates?.includes('default'),
  'gemini 矩阵不再记录 default 退化'
);

// ============= D. 能力矩阵的合法性与「声称 = 实现」 =============
section('D. 能力矩阵：声称支持必须能证明实现');

for (const def of AGENT_DEFS) {
  const support = permissionSupportFor(def.descriptor.id);
  ok(Array.isArray(support.enforced), `${def.descriptor.id} 有矩阵条目（或安全兜底）`);
  for (const m of support.enforced) {
    ok(MODES.includes(m), `${def.descriptor.id} 的 enforced 含合法模式：${m}`);
  }
}

// codex 声称支持 plan → 必须真的产出只读沙箱
ok(permissionSupportFor('codex').enforced.includes('plan'), 'codex 声称支持 plan');
ok(argsOf('codex', 'plan').includes('read-only'), 'codex 声称与实现一致（真的产出 read-only）');

// gemini 声称支持 plan → 必须真的产出 --approval-mode plan
ok(permissionSupportFor('gemini').enforced.includes('plan'), 'gemini 声称支持 plan');
{
  const a = argsOf('gemini', 'plan');
  eq(a[a.indexOf('--approval-mode') + 1], 'plan', 'gemini 声称与实现一致');
}

// claude 声称四档全强制 → buildArgs 必须真的产出对应 --permission-mode
// （claude 2.1.291 --help 实测六值：acceptEdits/auto/bypassPermissions/manual/dontAsk/plan）
const claudeMap: Array<[PermissionMode, string]> = [
  ['plan', 'plan'],
  ['acceptEdits', 'acceptEdits'],
  ['bypassPermissions', 'bypassPermissions'],
  ['default', 'manual'],
];
eq(permissionSupportFor('claude').enforced, ['default', 'acceptEdits', 'plan', 'bypassPermissions'], 'claude 声称四档全强制');
for (const [mode, expected] of claudeMap) {
  const a = argsOf('claude', mode);
  const i = a.indexOf('--permission-mode');
  eq(i >= 0 ? a[i + 1] : null, expected, `claude ${mode} → --permission-mode ${expected}`);
}
// 默认不传模式时也不能崩，且仍走 manual（fail-closed 方向）
eq(argsOf('claude', undefined)[argsOf('claude', undefined).indexOf('--permission-mode') + 1], 'manual', 'claude 未传模式 → manual');
ok(argsOf('claude', 'plan', { model: 'sonnet' }).includes('sonnet'), 'claude 带模型时仍有 --model');

// workbuddy 走 SDK，没有命令行参数可查 —— 断言 permissionMode 真的有人消费。
// 审批桥已从 sdk.ts 抽出（两家 SDK 共用一份），桥文件由 import 路径解析，
// 不再假定「bypassPermissions 分支一定写在 sdk.ts 里」。
{
  ok(
    /permissionMode:\s*hostApprovedMode\(ctx\.permissionMode\)/.test(stripComments(SDK_SRC)),
    'WorkBuddy 按本轮权限选择由主机逐次审批或原生只读'
  );
  ok(APPROVAL_SRC.length > 0, 'SDK 适配器 import 的审批桥文件真实存在');
  ok(
    /\bmode\s*===\s*['"]bypassPermissions['"]/.test(stripComments(APPROVAL_SRC)),
    'workbuddy 声称支持：审批桥里确有 bypassPermissions 分支'
  );
}

// 明确「不声称」的，不得偷偷声称
for (const id of ['opencode', 'hermes']) {
  ok(!permissionSupportFor(id).enforced.includes('plan'), `${id} 不声称支持只读（实测无对应开关）`);
  ok(!!permissionSupportFor(id).limitation, `${id} 有 limitation 说明`);
}
ok(!!permissionSupportFor('claude').toolWhitelist?.limitation, 'claude 的工具白名单有 limitation 说明');
eq(permissionSupportFor('__nope__').enforced, [], '未知 Agent 安全兜底为不支持');

for (const def of AGENT_DEFS.filter(d => d.descriptor.kind === 'acp')) {
  eq(permissionSupportFor(def.descriptor.id).enforced, ['default','acceptEdits','bypassPermissions'], def.descriptor.id + ' 使用逐轮审批桥接');
  ok(permissionSupportFor(def.descriptor.id).toolWhitelist?.enforced === true, def.descriptor.id + ' 保留场景限制');
}
ok(argsOf('opencode', 'bypassPermissions').includes('--auto'), 'OpenCode 全放行传 --auto');
for (const mode of ['plan', 'default', 'acceptEdits'] as const) {
  ok(!argsOf('opencode', mode).includes('--auto'), 'OpenCode 其他档位不传 --auto');
}
ok(!argsOf('opencode', 'bypassPermissions', { allowedTools: [] }).includes('--auto'), 'OpenCode 禁用工具时不自动批准');
ok(!argsOf('opencode', 'bypassPermissions', { conversationOnly: true }).includes('--auto'), 'OpenCode 仅对话时不自动批准');

// Antigravity 的 ACP 模式通过 session/set_config_option 下发。
{
  const support = permissionSupportFor('antigravity');
  eq(support.enforced, ['default', 'acceptEdits', 'bypassPermissions'], 'Antigravity 暴露实际支持的权限档');
  eq(support.deviates, ['plan'], 'Antigravity 披露只读和原生计划模式的差异');
  const anti = AGENT_DEFS.find(d => d.descriptor.id === 'antigravity');
  const modes = anti?.acp?.sessionOptions?.modes;
  eq(modes, { default: 'default', acceptEdits: 'accept-edits', plan: 'plan' }, 'Antigravity 使用原生会话权限映射');
  ok(support.toolWhitelist?.enforced === true, 'Antigravity 复用 ACP 请求的工具白名单');
}

eq(permissionSupportFor('kimicli').enforced,['bypassPermissions'],'Kimi 仅在明确全放行时用非交互执行');
eq(permissionSupportFor('pi','1.11.0').enforced,MODES,'Pi 支持按工具裁剪');
for (const mode of ['plan','acceptEdits'] as const) {
  const args = argsOf('pi', mode);
  ok(['--no-mcp','--no-approve','--no-extensions'].every(flag => args.includes(flag)), 'Pi '+mode+' 隔离额外工具');
  eq(args[args.indexOf('--tools')+1], mode==='plan' ? 'read,grep,find,ls' : 'read,grep,find,ls,edit,write', 'Pi '+mode+' 工具范围');
}
ok(!advertisesAutoApproval('  --auto-update  auto-approve upgrades') &&
  advertisesAutoApproval('  --auto   auto-approve permission requests'), 'DevEco 根据帮助识别本机自动审批能力');
ok(!permissionSupportFor('deveco').enforced.includes('bypassPermissions') &&
  permissionSupportFor('deveco',undefined,true).enforced.includes('bypassPermissions'), 'DevEco 只声明本机已确认的能力');
for (const def of AGENT_DEFS) {
  const { id, kind } = def.descriptor;
  const versions: Record<string, string> = {pi:'1.11.0', qoder:'1.2.6', 'qoder-cn':'1.2.6', zcode:'0.18.4', opencode:'2.6.7'};
  const support = permissionSupportFor(id, versions[id], true, kind);
  if (['cli','sdk','acp'].includes(kind)) ok(support.enforced.includes('bypassPermissions'), id+' 完全访问有执行路径');
  for (const mode of MODES) {
    const reason = modeUnavailable(def.descriptor, {permissionMode:mode},versions[id],true);
    eq(!!reason, kind !== 'mock' && mode !== 'default' ? isModeGap(mode,support) : id==='kimicli' && mode==='default',
      id+' '+mode+' 实际调用与名册一致');
  }
}
// 反证：kimi 在 -p 模式下绝不能带这些参数，否则 CLI 直接拒绝启动
{
  const forbidden = ['--plan', '--yolo', '--auto'];
  for (const mode of ['plan', 'acceptEdits', 'bypassPermissions', 'default'] as const) {
    const a = argsOf('kimicli', mode);
    eq(
      a.filter(x => forbidden.includes(x)),
      [],
      `kimicli ${mode} 不产出 ${forbidden.join('/')}（-p 与它们互斥）`
    );
  }
}

// ============= E. canEnforce =============
section('E. canEnforce');

ok(canEnforce('codex', 'plan'), 'canEnforce(codex, plan)');
{
  eq(permissionSupportFor('zcode','0.18.4').enforced, MODES, '新版 ZCode 四档可用');
  const plan = argsOf('zcode', 'plan');
  eq(plan[plan.indexOf('--mode') + 1], 'plan', 'ZCode 使用原生计划模式');
  eq(plan[plan.indexOf('--disallowed-tools') + 1], 'ExitPlanMode', '只读轮次禁止自行退出计划模式');
  const limited = argsOf('zcode', 'plan', { allowedTools: [] });
  eq(limited[limited.indexOf('--disallowed-tools') + 1], 'Agent Read Bash Execute WebSearch WebFetch ExitPlanMode', '空工具场景与计划模式的限制同时生效');
  ok(!argsOf('zcode', 'default').includes('--disallowed-tools'), '普通 ZCode 会话保留原先的模式切换');
}
for (const [agent, option] of [
  ['codex', 'approval_policy="never"'], ['zcode', 'yolo'], ['cursor', '-f'],
  ['qoder', 'bypass_permissions'], ['qoder-cn', 'bypass_permissions'],
  ['gemini', 'yolo'], ['grok-build', 'bypassPermissions'], ['trae', '-y'], ['deveco', '--auto'], ['opencode', '--auto'],
] as const) {
  for (const mode of MODES) {
    for (const resumeToken of [undefined, agent === 'gemini' ? '71db7f9f-bbf2-42ab-b849-ce0799ce3217' : 'fixture']) {
      eq(argsOf(agent, mode, { resumeToken }).includes(option), mode === 'bypassPermissions',
        [agent, mode, resumeToken ? '续接' : '新建', '仅全放行带自动审批参数'].join(' '));
    }
  }
}
ok(canEnforce('cursor', 'bypassPermissions'), 'Cursor 使用 -f 执行全放行');
ok(!canEnforce('opencode', 'plan'), 'canEnforce(opencode, plan) 为 false');
for (const mode of ['plan','acceptEdits'] as const) {
  ok(canEnforce('opencode',mode,'2.6.7') && !canEnforce('opencode',mode,'1.19.5'), 'OpenCode 根据版本开放 '+mode);
  const env:NodeJS.ProcessEnv={OPENCODE_CONFIG_CONTENT:'{"agents":{"existing":{}}}'};
  const args=argsOf('opencode',mode);
  args.splice(1,0,'--standalone');
  openCodeMode(env,args,mode);
  const agents=JSON.parse(env.OPENCODE_CONFIG_CONTENT!).agents;
  const rules=agents[args[args.indexOf('--agent')+1]].permissions;
  eq(rules[0],{action:'*',resource:'*',effect:'deny'},'OpenCode 限制模式先禁用工具');
  eq(rules.filter((r:{effect:string})=>r.effect==='allow').map((r:{action:string})=>r.action),
    mode==='plan'?['read','glob','grep']:['read','glob','grep','edit'],'OpenCode '+mode+' 只放行对应工具');
  ok(!!agents.existing && !args.includes('--auto'),'保留原配置且不自动批准');
}
for (const id of ['qoder', 'qoder-cn']) {
  ok(canEnforce(id,'plan','1.2.6') && !canEnforce(id,'plan','1.2.5') && !canEnforce(id,'plan'),
    id+' 只在兼容版本开放只读');
  const args = argsOf(id,'plan',{historySearchTool:true});
  eq(args.slice(-7), ['--strict-mcp-config','--tools','Read','Glob','Grep','--','PROMPT'],id+' 只读仅允许读取和搜索');
  ok(!args.includes('--mcp-config') && !args.includes('--plugin-dir'),id+' 只读不加载额外 MCP 或技能');
}
ok(!canEnforce('hermes', 'plan'), 'canEnforce(hermes, plan) 为 false');
ok(!canEnforce('__nope__', 'plan'), '未知 Agent 一律 false');

// ============= F. 提示文案（后端入口） =============
section('F. 差异提示（后端 describeEnforcementGap，按 scenarioId）');

eq(describeEnforcementGap('codex', 'qa'), null, 'codex + 问答 → 不提示（能强制只读）');
const gapOpencode = describeEnforcementGap('opencode', 'qa');
ok(!!gapOpencode, 'opencode + 问答 → 有提示');
ok(!!gapOpencode && gapOpencode.includes('只读'), '提示里点明「只读」', String(gapOpencode));
const gapDev = describeEnforcementGap('opencode', 'dev');
ok(!!gapDev, '旧版 OpenCode 缺少自动编辑能力，开发场景需要提示');
eq(describeEnforcementGap('codex', undefined), null, '没有场景时不提示');

// ============= G. 只有一份判据（共享层） =============
section('G. 判据唯一性（前后端共用 shared/scenarios.ts）');

// P4-5 之前前后端各有一份实现，靠逐字比对防漂移。共享层建立后根因已消除，
// 这里改成断言「确实只有一份」—— 防止有人又在前端复制一个同名函数。
{
  const srcShim = readFileSync(new URL('../src/scenarios.ts', import.meta.url), 'utf8');
  ok(
    /export\s+\*\s+from\s+'\.\.\/shared\/scenarios'/.test(srcShim),
    'src/scenarios.ts 只是再导出（没有第二份实现）'
  );
  ok(
    !/function\s+enforcementGap/.test(srcShim),
    'src/scenarios.ts 里没有自己再写一遍 enforcementGap'
  );

  const permSrc = readFileSync(
    new URL('../server/agents/permissions.ts', import.meta.url),
    'utf8'
  );
  ok(
    /return\s+enforcementGap\(getScenario\(scenarioId\),\s*permissionSupportFor\(agentId\)\)/.test(
      permSrc
    ),
    '后端 describeEnforcementGap 直接复用共享实现（不是另写一份）'
  );
}

// 后端入口（按 id 查场景）与前端入口（直接拿场景对象）必须给出同一结论
const agentIds = ['workbuddy', 'gemini', 'codex', 'opencode', 'hermes', 'claude'];
let compared = 0;
let mismatched = 0;
for (const scenario of SCENARIOS) {
  for (const id of agentIds) {
    const front = enforcementGap(scenario, permissionSupportFor(id));
    const back = describeEnforcementGap(id, scenario.id);
    compared++;
    if (front !== back) {
      mismatched++;
      failures.push(
        `两条入口结论不一致：场景 ${scenario.id} × Agent ${id}\n      前端: ${front}\n      后端: ${back}`
      );
    }
  }
}
ok(compared === SCENARIOS.length * agentIds.length, `覆盖 ${compared} 组（场景 × Agent）`);
ok(mismatched === 0, '按 id 查场景与直接传场景结论一致', `不一致 ${mismatched} 组`);

// ============= H. 场景层现状 =============
section('H. 场景模板与默认选择');

for (const id of ['qa', 'write']) {
  const s = SCENARIOS.find(x => x.id === id)!;
  eq([s.tools.length, s.permissionMode], [0, 'plan'], `${s.label}场景：无工具 + 只读`);
  // 默认推荐的 Agent 必须能真正强制只读，否则一进场景页就顶着一条警告
  const rec = s.recommendedAgentId!;
  ok(canEnforce(rec, 'plan'), `${s.label}场景的推荐 Agent（${rec}）能强制只读`);
  eq(enforcementGap(s, permissionSupportFor(rec)), null, `${s.label}场景 + 推荐 Agent → 无警告`);
}

for (const id of ['dev', 'code']) {
  const s = SCENARIOS.find(x => x.id === id)!;
  ok(s.tools.length > 0, `${s.label}场景确实声明了工具`);
}

// ============= I. 工具白名单（P4-5 后半段） =============
section('I. 工具白名单判据');

// I-1 分类表：常见的读写/执行/联网工具都要能归类，否则白名单会「静默失效」
const CATEGORY_CASES: Array<[string, string]> = [
  ['Read', 'file'],
  ['Write', 'file'],
  ['Edit', 'file'],
  ['MultiEdit', 'file'],
  ['Grep', 'file'],
  ['Glob', 'file'],
  ['Bash', 'shell'],
  ['BashOutput', 'shell'],
  ['KillShell', 'shell'],
  ['WebSearch', 'search'],
  ['WebFetch', 'search'],
  ['Task', 'escalation'],
  ['Skill', 'escalation'],
  ['TodoWrite', 'meta'],
];
for (const [name, expected] of CATEGORY_CASES) {
  eq(categorizeTool(name), expected, `工具分类：${name} → ${expected}`);
}
eq(categorizeTool('MadeUpToolName'), null, '未登记的工具名返回 null');
ok(knownToolNames().length >= 15, '分类表覆盖了足够多的工具', `${knownToolNames().length} 个`);

// I-2 白名单判定
const allow = (allowed: ScenarioTool[] | undefined, tool: string) =>
  decideToolAccess(allowed, tool).allowed;

ok(allow(undefined, 'Bash'), '未声明白名单 → 不限制（保持历史行为）');
ok(allow(['tools'], 'Bash') && allow(['tools'], 'Write'), "['tools'] → 全部放行");

ok(!allow([], 'Bash'), '空白名单 → 拒绝 Bash');
ok(!allow([], 'Read'), '空白名单 → 连 Read 也拒绝（承诺「不调用工具」）');
ok(!allow([], 'TodoWrite'), '空白名单 → 记账类也拒绝（字面执行「不调用工具」）');

ok(allow(['file'], 'Read') && allow(['file'], 'Edit') && allow(['file'], 'Grep'), "['file'] → 放行文件类");
ok(!allow(['file'], 'Bash'), "['file'] → 拒绝 Bash");
ok(!allow(['file'], 'WebSearch'), "['file'] → 拒绝联网检索");
ok(!allow(['file'], 'Task'), "['file'] → 拒绝 Task（可绕过白名单）");

ok(allow(['file', 'shell'], 'Bash') && allow(['file', 'shell'], 'Write'), "['file','shell'] → 两类的都放行");
ok(!allow(['file', 'shell'], 'WebFetch'), "['file','shell'] → 拒绝联网");

ok(allow(['file'], 'TodoWrite'), '白名单非空时放行记账类（否则代理无法维护 todo）');

// 未登记工具 fail-closed，且理由要说明白
{
  const d = decideToolAccess(['file'], 'MadeUpToolName');
  ok(!d.allowed, '未登记工具 → 拒绝（fail-closed）');
  ok(!!d.reason && d.reason.includes('未登记'), '拒绝理由点明「未登记」', String(d.reason));
  eq(d.category, null, '未登记工具的类别为 null');
}

// I-3 ACP：用 kind（协议枚举）分类，不能用 title（人话）
ok(allow([], 'Bash') === false, '（占位一致性检查）');
eq(decideAcpToolAccess(['file'], 'read', '读取 package.json').allowed, true, 'ACP read → 放行');
eq(decideAcpToolAccess(['file'], 'execute', '执行 npm test').allowed, false, 'ACP execute → 拒绝');
eq(decideAcpToolAccess(['file', 'shell'], 'execute', '执行 npm test').allowed, true, 'ACP execute 在 shell 白名单内');
eq(decideAcpToolAccess([], 'read', '读取').allowed, false, 'ACP 空白名单 → 全拒');
{
  const d = decideAcpToolAccess(['file'], undefined, '未知标题');
  ok(!d.allowed, 'ACP kind 缺失且标题无法归类 → 拒绝（fail-closed）');
}

// I-4 矩阵：声称支持工具白名单的，必须能在源码里找到调用点
section('I-4 矩阵与实现一致（工具白名单）');

ok(permissionSupportFor('workbuddy').toolWhitelist?.enforced === true, 'workbuddy 声称能强制工具白名单');
ok(permissionSupportFor('hermes').toolWhitelist?.enforced === true, 'hermes 声称能强制工具白名单');
ok(permissionSupportFor('claude').toolWhitelist?.enforced === true, 'claude 声称能强制工具白名单');
for (const id of ['codex', 'opencode', 'gemini']) {
  eq(permissionSupportFor(id).toolWhitelist?.enforced, false, `${id} 不声称能强制工具白名单`);
  ok(!!permissionSupportFor(id).toolWhitelist?.limitation, `${id} 的工具白名单 limitation 非空`);
}

// claude 声称工具白名单 → buildArgs 必须真的产出 --allowedTools，
// 且名单必须来自「工具名逐个在 claude.exe 里 grep 到」的那一张表
{
  // A176 之后 --allowedTools 尾部追加了系统级 KB MCP 只读例外。
  // 旧断言把 9 个工具名抄进期望值、还用 .at(-1) 钉死最后一个名字 ——
  // 加两个例外就 3 条假红。现在改为判不变量：类别来自 toolPolicy 的独立分类表，
  // KB 例外来自 server/kb/tool.ts 的权威常量，两边都不抄实现字面量。
  ok(KB_IDS.length > 0, 'KB MCP 放行常量非空（读自 server/kb/tool.ts 的权威定义）');
  const ALL_CATEGORIES = ['file', 'shell', 'search'] as const;

  const dev = argsOf('claude', 'acceptEdits', { allowedTools: ['file', 'shell', 'search'], historySearchTool: true });
  const i = dev.indexOf('--allowedTools');
  ok(i >= 0, 'claude 开发场景真的产出 --allowedTools', dev.join(' '));
  const names = i >= 0 ? dev.slice(i + 1) : [];
  ok(
    claudeWhitelistContract(names, KB_IDS, ALL_CATEGORIES),
    'claude 白名单 = file/shell/search 三类场景工具 + 整组 KB MCP 例外',
    names.join(' ')
  );
  // 拆细报，红了要能一眼看出断在哪一环
  {
    const scene = names.filter(n => !KB_IDS.includes(n));
    ok(scene.length > 0, 'claude 白名单里有场景工具（不是只剩 KB 例外）');
    for (const c of ALL_CATEGORIES) {
      ok(scene.some(n => categorizeTool(n) === c), `claude 白名单覆盖 ${c} 类`);
    }
    ok(!names.includes('Task') && !names.includes('Skill'), 'claude 白名单不含可绕过白名单的工具（Task/Skill）');
    eq(
      names.filter(n => KB_IDS.includes(n)).sort(),
      [...KB_IDS].sort(),
      'claude 白名单里的 KB MCP 例外 = 权威常量（不多不少）'
    );
  }

  // ★ 反向探针：名单被改坏时契约必须变红，否则上面那条绿是放水放出来的。
  const brokenLists: Array<[string, string[]]> = [
    ['名单整个清空', []],
    ['偷偷塞入可绕过白名单的 Task', [...names, 'Task']],
    ['漏掉 shell 类', names.filter(n => categorizeTool(n) !== 'shell')],
    ['KB 例外少一个', names.filter(n => n !== KB_IDS[0])],
    ['KB 例外多一个未登记的', [...names, 'mcp__kb__made.up']],
  ];
  for (const [label, broken] of brokenLists) {
    ok(!claudeWhitelistContract(broken, KB_IDS, ALL_CATEGORIES), `反向探针：${label} → 白名单契约必须变红`);
  }

  const codeOnly = argsOf('claude', 'acceptEdits', { allowedTools: ['file'], historySearchTool: true });
  const j = codeOnly.indexOf('--allowedTools');
  const codeNames = j >= 0 ? codeOnly.slice(j + 1) : [];
  ok(
    claudeWhitelistContract(codeNames, KB_IDS, ['file']),
    "claude ['file'] → 只有文件类场景工具 + 整组 KB MCP 例外",
    codeNames.join(' ')
  );
  ok(!codeNames.some(n => ['shell', 'search'].includes(categorizeTool(n) ?? '')), "claude ['file'] 不含命令/联网类");

  // ['tools'] = 不限制（与 SDK includes('tools') 语义一致）→ 不产出 --allowedTools
  ok(!argsOf('claude', 'default', { allowedTools: ['tools'] }).includes('--allowedTools'), "claude ['tools'] 不限制");
  // 空名单 argv 表达不了 → 也不产出（保证由只读模式兜底，矩阵 limitation 已写明）
  ok(!argsOf('claude', 'plan', { allowedTools: [] }).includes('--allowedTools'), 'claude 空白名单不产出 --allowedTools（argv 无法表达）');
  // 未传 → 不产出（历史行为）
  ok(!argsOf('claude', 'plan').includes('--allowedTools'), 'claude 未传白名单不产出 --allowedTools');
  // variadic 必须在末尾，否则会吃掉后续参数。
  // 旧断言用 .at(-1) === 'NotebookEdit' 间接守这条，实际守不住（追加工具就红）；
  // 直接断言「--allowedTools 之后全是工具名、没有吃掉任何 flag / 参数值」。
  const withModel = argsOf('claude', 'acceptEdits', { model: 'sonnet', allowedTools: ['file'] });
  ok(withModel.indexOf('--allowedTools') > withModel.indexOf('sonnet'), 'claude --allowedTools 放在 --model 之后（variadic 在末尾）');
  const tail = withModel.slice(withModel.indexOf('--allowedTools') + 1);
  ok(tail.length > 0 && tail.every(n => !n.startsWith('--')), 'claude --allowedTools 之后全是工具名（没吃掉后续 flag）');
  ok(
    tail.every(n => categorizeTool(n) === 'file' || KB_IDS.includes(n)),
    'claude --allowedTools 是最后一个参数组（尾部没混入别的东西）'
  );
}

{
  // 接线契约（跨文件）：sdk.ts 把本轮 ctx 交给审批桥，桥里白名单 gate 先于 bypass。
  // 旧断言只查 sdk.ts 的两行字面量，实现搬到 sdkApproval.ts 后 2 条一起假红。
  ok(
    sdkApprovalContract(SDK_SRC, APPROVAL_SRC),
    'workbuddy 声称与实现一致：SDK → 审批桥完整接线（白名单 gate 先于 bypass）',
    '桥的 import / ctx 传入 / gate / deny / bypass / 顺序，任一环断了都要红'
  );
  const sdkCode = stripComments(SDK_SRC);
  const bridgeCode = stripComments(APPROVAL_SRC);
  ok(/import\s*\{[^}]*createCanUseToolBridge[^}]*\}\s*from/.test(sdkCode), '接线：SDK 适配器 import 了审批桥');
  ok(/createCanUseToolBridge\s*\(\s*\{[\s\S]*?^\s*ctx\s*,/m.test(sdkCode), '接线：SDK 把本轮 ctx 传进审批桥');
  ok(/decideToolAccess\s*\(\s*ctx\.allowedTools\s*,/.test(bridgeCode), '接线：审批桥 canUseTool 里调了白名单判据');
  ok(/if\s*\(\s*!gate\.allowed\s*\)[\s\S]{0,260}?behavior:\s*['"]deny['"]/.test(bridgeCode), '接线：白名单拒绝时真的 deny');
  const gateAt = bridgeCode.search(/decideToolAccess\s*\(\s*ctx\.allowedTools\s*,/);
  const bypassAt = bridgeCode.search(/\bmode\s*===\s*['"]bypassPermissions['"]/);
  ok(gateAt >= 0 && bypassAt >= 0 && gateAt < bypassAt, '白名单判断在 bypass 之前（顺序不能反）');
  ok(cliApprovalContract(CLI_SRC), 'claude CLI 双向通道也遵守「白名单先于 bypass」（两条通道不分叉）');

  // ★ 反向探针：把实现逐项改坏，契约必须变红。
  // 注释掉不算接线 —— stripComments 会把这些行剥掉，正是要防的「注释里写了就算」。
  // 「顺序反了」的坏版本：把 bypass 分支整体提前到白名单 gate 之前。
  // 必须让 bypass 的**第一处**出现早于 decideToolAccess，否则探针自己就是假的。
  const bypassFirst = APPROVAL_SRC.replace(
    /const gate = decideToolAccess\(ctx\.allowedTools, toolName\);/,
    "if (mode === 'bypassPermissions') { return { behavior: 'allow', updatedInput: input }; }\n    const gate = decideToolAccess(ctx.allowedTools, toolName);"
  );
  const brokenPairs: Array<[string, string, string]> = [
    ['SDK 不 import 审批桥', SDK_SRC.replace(/import \{[^}]*createCanUseToolBridge[^}]*\} from '\.\/sdkApproval\.js';/, ''), APPROVAL_SRC],
    ['SDK 没把 ctx 传进桥', SDK_SRC.replace(/^\s*ctx,\s*$/m, ''), APPROVAL_SRC],
    ['桥里删掉白名单 gate', SDK_SRC, APPROVAL_SRC.replace('const gate = decideToolAccess(ctx.allowedTools, toolName);', '// 故意删掉白名单')],
    ['白名单被拒时不 deny（只打日志）', SDK_SRC, APPROVAL_SRC.replace('if (!gate.allowed) {', 'if (false) {')],
    ['审批桥忽略运行中的切换', SDK_SRC, APPROVAL_SRC.replace('const mode = toolApprovalMode(ctx)', 'const mode = ctx.permissionMode')],
    ['bypass 分支被改名', SDK_SRC, APPROVAL_SRC.replace("mode === 'bypassPermissions'", "mode === 'default'")],
    ['bypass 被提前到白名单之前（顺序反了）', SDK_SRC, bypassFirst],
  ];
  for (const [label, sdk, approval] of brokenPairs) {
    ok(!sdkApprovalContract(sdk, approval), `反向探针：${label} → SDK 契约必须变红`);
  }
  ok(
    !cliApprovalContract(CLI_SRC.replace('const gate = decideToolAccess(ctx.allowedTools, ask.toolName);', '// 故意删掉')),
    '反向探针：CLI 双向通道删掉白名单 → CLI 契约必须变红'
  );

  const acpSrc = readFileSync(new URL('../server/agents/adapters/acp.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  ok(acpPermissionContract(acpSrc), 'ACP 声称与实现一致：按会话存本轮权限、授权时读回并过白名单 gate / fullAccess');
  for (const [label, broken] of [
    ['turnPermissions 不存 allowedTools', acpSrc.replace('allowedTools: ctx.conversationOnly ? [] : ctx.allowedTools,', '')],
    ['授权时不读 turnPermissions', acpSrc.replace('this.turnPermissions.get(acpSessionId)', 'undefined')],
    ['白名单 gate 不读读回的白名单', acpSrc.replace('decideAcpToolAccess(\n        permissions?.allowedTools,', 'decideAcpToolAccess(\n        undefined,')],
    ['忽略运行中的切换', acpSrc.replace('liveApproval: ctx.conversationOnly ? undefined : ctx.liveApproval,', '')],
    ['fullAccess 自动放行失效', acpSrc.replace("mode === 'bypassPermissions' ||", 'false ||')] as [string, string],
  ]) {
    ok(!acpPermissionContract(broken), `反向探针：${label} → ACP 契约必须变红`);
  }
}

// I-5 场景层：白名单语义与提示范围
ok(restrictsDangerousTools([]), '空白名单算「限制危险能力」');
ok(!restrictsDangerousTools(['tools']), "['tools'] 不算限制");
ok(!restrictsDangerousTools(['file', 'shell', 'search']), '开发场景（含 file+shell）不算限制危险能力');
ok(restrictsDangerousTools(['file']), '代码场景（只有 file）算限制危险能力');
ok(restrictsDangerousTools(['image']), '生图场景（只有 image）算限制危险能力');

// 推荐组合不应一进页面就顶着警告
for (const s of SCENARIOS) {
  const rec = s.recommendedAgentId;
  if (!rec) continue;
  const gap = enforcementGap(s, permissionSupportFor(rec, rec === 'opencode' ? '2.6.7' : undefined));
  ok(gap === null, `${s.label}场景 + 推荐 Agent（${rec}）→ 无警告`, String(gap ?? ''));
}

// ============= J. isModeGap：会话中实时切换权限模式的判据 =============
section('J. isModeGap（会话中实时切换权限模式用同一套判据）');

// J-1 全强制 Agent（workbuddy/gemini/codex/claude）：四档都不算缺口
for (const id of ['workbuddy', 'gemini', 'codex', 'claude']) {
  for (const m of MODES) {
    ok(!isModeGap(m, permissionSupportFor(id)), `${id} + ${m} → 不缺口（声称且能证明）`);
  }
}

// J-2 缺少自动编辑时提前提示，支持时不误报。
for (const id of ['opencode', 'hermes']) {
  ok(isModeGap('plan', permissionSupportFor(id)), `${id} + plan → 缺口（必须提示）`);
  ok(!isModeGap('default', permissionSupportFor(id)), `${id} + default → 不缺口（enforced 含 default）`);
  eq(isModeGap('acceptEdits', permissionSupportFor(id)), id==='opencode', id+' 按实际能力提示自动编辑缺口');
  ok(!isModeGap('bypassPermissions', permissionSupportFor(id)), `${id} + bypassPermissions → 不缺口（同上）`);
}

// J-3 已知不支持与名册仍在加载的状态分开处理
ok(isModeGap('plan', permissionSupportFor('__nope__')), '未知 Agent + plan → 缺口');
ok(isModeGap('default', permissionSupportFor('__nope__')), '未知 Agent 不承诺执行默认审批');
ok(isModeGap('plan', undefined), 'support 缺失 + plan → 缺口');
ok(!isModeGap('acceptEdits', undefined), 'support 缺失 + acceptEdits → 不缺口');

// J-4 与 enforcementGap 同源：tools 为空的场景（问答/写作），
//     有没有提示完全由 isModeGap(scenario.permissionMode, support) 决定
for (const id of ['workbuddy', 'gemini', 'codex', 'opencode', 'hermes', 'claude', '__nope__']) {
  for (const sid of ['qa', 'write']) {
    const s = SCENARIOS.find(x => x.id === sid)!;
    const byMode = isModeGap(s.permissionMode, permissionSupportFor(id));
    eq(enforcementGap(s, permissionSupportFor(id)) !== null, byMode, `${id} + ${sid}：enforcementGap 与 isModeGap 结论一致`);
  }
}

// J-5 deviates 里登记的模式（声称支持但实际换了行为）= 功能性偏差，必须提示
{
  const fakeSupport = { enforced: ['default', 'plan'], deviates: ['plan'] } as const;
  ok(isModeGap('plan', fakeSupport), 'deviates 登记的模式 → 缺口（功能性偏差也要提示）');
  ok(!isModeGap('default', fakeSupport), '未登记退化的模式 → 不缺口');
}

// J-6 supportLimitation：有说明用说明，没有给人话兜底
for (const id of ['workbuddy', 'gemini', 'codex', 'opencode', 'hermes', 'claude']) {
  ok(!!supportLimitation(permissionSupportFor(id)), `${id} 的 limitation 非空`);
}
eq(supportLimitation(undefined), '该 Agent 未声明权限强制能力', 'support 缺失时的兜底文案');

// J-7 提示文案引用的模式名，必须与权限选择器里显示的是同一个词。
// 选择器已 i18n 化（PERMISSION_MODE_CONFIG.shortKey → zh/en 字典），
// 旧断言钉死 `label: '中文'` 字面量，翻译抽走后 4 条一起假红。
// 现在判「同一份语义」：配置覆盖四档 → shortKey → 中文字典 → PERMISSION_MODE_LABEL。
{
  const labels = PERMISSION_MODE_LABEL;
  ok(!!labels.plan && !!labels.default && !!labels.acceptEdits && !!labels.bypassPermissions, '四种模式都有中文名');
  ok(
    permissionLabelContract(CHAT_INPUT_SRC, ZH_SRC, labels),
    'ChatInput 四档短标签与提示文案同词（走 i18n key，不硬编码中文）',
    '配置块 / shortKey / zh 字典 / 渲染调用，任一环断了都要红'
  );
  // 拆细报：红了要能看出是哪一档漂移
  const configBlock = /const PERMISSION_MODE_CONFIG[^=]*=\s*\{([\s\S]*?)\n\};/.exec(stripComments(CHAT_INPUT_SRC))?.[1] ?? '';
  ok(configBlock.length > 0, 'ChatInput 里仍有权限模式配置块（防止整块删掉还判绿）');
  for (const m of MODES) {
    const entry = new RegExp(`'${m}'\\s*:\\s*\\{([\\s\\S]*?)\\n\\s*\\},`).exec(configBlock)?.[1] ?? '';
    const key = /shortKey:\s*'([^']+)'/.exec(entry)?.[1] ?? '';
    ok(!!key, `ChatInput 的 ${m} 档声明了短标签 i18n key`);
    eq(key ? i18nValue(ZH_SRC, key) : null, labels[m], `ChatInput 选择器显示「${labels[m]}」，与提示文案同词`);
  }
  ok(/t\(config\.shortKey\)/.test(stripComments(CHAT_INPUT_SRC)), 'ChatInput 渲染时用 t(shortKey) 取词');

  // ★ 反向探针：字典改词 / 指错 key / 渲染改回硬编码中文，契约都必须变红。
  const brokenLabels: Array<[string, string, string]> = [
    ['zh 字典里「只读」改了词', CHAT_INPUT_SRC, ZH_SRC.replace("'chat.permission.plan': '只读'", "'chat.permission.plan': '只读模式'")],
    ['plan 档指到 default 的 key', CHAT_INPUT_SRC.replace("shortKey: 'chat.permission.plan',", "shortKey: 'chat.permission.default',"), ZH_SRC],
    ['渲染改回硬编码中文（字典改了 UI 不动）', CHAT_INPUT_SRC.replace(/t\(config\.shortKey\)/g, "'只读'"), ZH_SRC],
    ['配置块被整块删掉', CHAT_INPUT_SRC.replace(/const PERMISSION_MODE_CONFIG[\s\S]*?\n\};/, ''), ZH_SRC],
  ];
  for (const [label, input, zh] of brokenLabels) {
    ok(!permissionLabelContract(input, zh, labels), `反向探针：${label} → 文案契约必须变红`);
  }
}

// ============= 结果 =============
console.log('');
if (failures.length > 0) {
  console.log(`✗ ${failures.length} 项失败（共 ${checks.total} 项）：\n`);
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`✓ ${checks.total}/${checks.total} 全部通过`);
