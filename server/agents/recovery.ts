/**
 * 失败原因 → 可执行建议。
 *
 * 为什么要这一层：名册上原来只能看到「401」「退出码 1」「429」这类原始信号。
 * 它们对排障的人是线索，对普通用户是一条**无法执行的信息** —— 不知道该去
 * 哪儿、做什么。这里把每种失败翻成一句「下一步做什么」，并要求**每个 Agent
 * 都有一句自己的恢复话术**（尤其是没有凭据编辑器的那些，用户只能去终端）。
 *
 * 两条边界：
 *   1. 这里**不判断凭据是否有效**，只根据错误文本给建议；判断在适配器/探测里。
 *   2. 不编造命令。没核实过的命令宁可写成「在该 Agent 里重新登录」，也不写一个
 *      跑不通的 `xxx login`。
 */
import { workbuddyState } from './wbProductProfile.js';
import { isNativeSessionMissingError } from '../../shared/diagnostics.js';

/** 每个 Agent 的「怎么恢复」一句话。键与定义表 id 一致。 */
const RECOVERY_HINTS: Record<string, string> = {
  workbuddy:
    '点「去登录」在应用内完成一次授权（登录态独立保存，不影响桌面端）；也可在「设置 → 登录配置 → Agent API Key」填 CODEBUDDY_API_KEY',
  codex: '在终端运行 `codex login`（登录态写入 ~/.codex/auth.json），或设置 OPENAI_API_KEY',
  gemini:
    '填写 Google AI Studio API Key。使用 Google 个人账号时，请通过 Antigravity 登录。',
  opencode:
    '在终端运行 `opencode auth login`（凭据写入 ~/.local/share/opencode/auth.json）；免费模型额度用尽时等待重置或换模型',
  claude:
    'CLI 登录失效时，在 Clab 的 Claude Code 资料页登录，或运行 `claude auth login`。使用 Claude Console 时可在资料页填写 API Key。',
  hermes:
    '重启 Hermes 后端（终端运行 `hermes gateway restart`）或 Hermes 桌面端后重试；若提示未登录，再在终端运行 `hermes`（凭据在 ~/.hermes/auth.json 或 %LOCALAPPDATA%/hermes/auth.json）',
  cursor: '在终端运行 `cursor-agent login`，或在「设置 → 登录配置 → Agent API Key」填 CURSOR_API_KEY',
  qoder:
    '在 Clab 点「授权 CLI」，按 Qoder 的提示完成授权。',
  'qoder-cn':
    '用 Qoder CN 自己的命令行入口完成授权，再回到 Clab 重新探测。',
  doubao:
    '在「设置 → 登录配置 → Agent API Key」填 ARK_API_KEY（或 DOUBAO_API_KEY）',
  zcode: '打开 ZCode 桌面端重新登录（凭据在 ~/.zcode/cli/config.json），然后点「重新探测」',
  kimicode:
    '在「设置 → 登录配置 → Agent API Key」填 MOONSHOT_API_KEY（或 KIMI_API_KEY）；注意它和 Kimi Code 的登录态不通用',
  pi: 'pi 的模型由它自己的 provider 配置管理（实测 sensenova 等已可用）：在终端运行 `pi` 后用 `/login`，或编辑其 provider 配置；也可设对应 API Key（如 DEEPSEEK_API_KEY）',
  antigravity:
    '在 Clab 通讯录中打开 Antigravity 登录，也可在终端运行 `agy acp --login`。',
  'muse-code':
    '在 Muse Code 名片中点「登录」，核对授权码并在 Meta 页面确认。若 Meta 提示当前地区不支持 Model API，本次授权无法完成。',
  kimicli:
    '在终端运行 `kimi login`（凭据写入 ~/.kimi-code/credentials/kimi-code.json）',
  trae: '在终端运行 `trae` 完成登录后重试',
};

/** 没有专门话术的自建 Agent 兜底；不假装知道它的登录方式 */
const FALLBACK_HINT =
  '在终端手动运行一次该 Agent 的命令查看它自己的报错；若是登录失效，请在该 Agent 内重新登录；然后点「重新探测」';

export function recoveryHintFor(id: string): string {
  if (id === 'workbuddy') return workbuddyRecoveryHint();
  return RECOVERY_HINTS[id] ?? FALLBACK_HINT;
}

/**
 * A211：WorkBuddy 的恢复指引必须是**运行时**生成的。
 *
 * 旧话术固定让用户「在 WorkBuddy 桌面端重新登录」，但官方把活跃数据目录
 * 切到另一份之后，桌面端重登只刷新新目录，我们读的旧 keyblob 纹丝不动 ——
 * 用户照做多少次都是无效循环。现在把当前真正生效的版本、它的数据根、
 * 是否检测到多个版本、内置值是否已漂移全部说清楚，让指引可执行。
 */
function workbuddyRecoveryHint(): string {
  let state: ReturnType<typeof workbuddyState>;
  try {
    state = workbuddyState();
  } catch {
    return RECOVERY_HINTS.workbuddy;
  }
  const active = state.profiles.find(p => p.id === state.activeId);
  const parts: string[] = [
    `当前接入 ${active?.productName ?? 'WorkBuddy'}（${active?.dataFolderName ?? '内置默认值'}）`,
  ];
  if (state.drift.length > 0) {
    parts.push('检测到官方活跃配置与内置默认值不同，应用已自动跟随官方；若仍失败，请到「设置 → 登录配置 → WorkBuddy 产品版本」确认选中的是正在使用的那个版本');
  }
  if (state.profiles.length > 1) {
    parts.push(`本机检测到 ${state.profiles.length} 个版本，可在「设置 → 登录配置 → WorkBuddy 产品版本」一键切换`);
  }
  parts.push(
    '点「去登录」在应用内完成一次授权（登录态独立保存，不受桌面端影响，也不会覆盖桌面端登录）；也可在「设置 → 登录配置 → Agent API Key」填 CODEBUDDY_API_KEY'
  );
  return parts.join('；');
}

export type FailureKind = 'auth' | 'quota' | 'not-installed' | 'network' | 'session-missing' | 'unknown';

const QUOTA_RE =
  /(429|too many requests|rate.?limit|usage limit|quota|insufficient[_ -](?:quota|balance)|free usage limit|额度|限流|余额不足|配额)/i;
const AUTH_RE =
  /(401|403|unauthorized|unauthenticated|not logged in|please log ?in|log in to Muse before opening a session|login required|authentication required|invalid api key|invalid api key|missing api key|no api key|token (?:expired|invalid)|credential|未登录|凭据(?:无效|失效)|认证失败|需要先登录)/i;
const MISSING_RE =
  /(ENOENT|not found|未找到|未安装|CLI not found|找不到指定的文件|不在 PATH|command not found|is not recognized)/i;
const NETWORK_RE =
  /(ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|502|503|504|network|proxy|代理|网络不可达|连接超时|tunnel)/i;

/**
 * 把错误文本归类。顺序是**刻意**的：
 * 429 先于「登录」—— 限流时部分 CLI 也会打印 401/unauthorized，
 * 先判登录会把用户引去重登一个额度用尽的账号。
 */
export function classifyFailure(message: string): FailureKind {
  const text = message ?? '';
  if (isNativeSessionMissingError(text)) return 'session-missing';
  if (QUOTA_RE.test(text)) return 'quota';
  if (AUTH_RE.test(text)) return 'auth';
  if (MISSING_RE.test(text)) return 'not-installed';
  if (NETWORK_RE.test(text)) return 'network';
  return 'unknown';
}

/**
 * ACP 的失败发生在「建连接 / 建会话」这一层，而不是凭据层。
 *
 * 为什么单独判：initialize 能过就说明凭据通常没问题（Hermes 的 ACP 握手
 * 根本不校验凭据）。这类报错甩一句「重新登录」会把用户引到错的方向，
 * 真正可执行的动作是看原始报错 + 重启对方的客户端。
 */
const ACP_STAGE_RE =
  /(?:initialize|session\/new|prompt) 阶段超时|ACP 进程已退出（code=|无法解析 ACP 启动垫片/;

export function failureAdvice(id: string, message: string): string | undefined {
  const hint = recoveryHintFor(id);
  if (ACP_STAGE_RE.test(message ?? '')) {
    return `这是 ACP 连接/建会话阶段的失败（不是登录问题，先看上面的原始报错）：${hint}`;
  }
  const kind = classifyFailure(message);
  switch (kind) {
    case 'quota':
      return `额度/限流（不是登录失效）：等待额度重置、切换模型或补充额度后重试。${hint}`;
    case 'auth':
      return `重新登录：${hint}`;
    case 'not-installed':
      return `未安装或不在 PATH：${hint}`;
    case 'session-missing':
      return '该 Agent 的原生会话已不存在（可能被清理、过期或由别处重置），凭据本身没有问题。点「用新会话重试」即可保留这里的聊天记录，并让 Agent 用新会话重新回答这一条。';
    case 'network':
      if (id === 'antigravity') return '检查网络或代理设置，确认能连接 Google 后重试。';
      return `先检查网络/代理（凭据本身可能没问题）。${hint}`;
    default:
      return `在终端复现一次看完整报错，并点「重新探测」。${hint}`;
  }
}

/**
 * 给一段失败文案补上「怎么恢复」。
 *
 * 幂等：已经带「怎么恢复」就不再叠加 —— 运行期错误可能被包多层，
 * 叠加两次会让同一条建议在界面上重复。
 */
export function appendFailureAdvice(id: string, message: string): string {
  const text = message ?? '';
  if (text.includes('怎么恢复')) return text;
  const advice = failureAdvice(id, text);
  return advice ? `${text}\n怎么恢复：${advice}` : text;
}
