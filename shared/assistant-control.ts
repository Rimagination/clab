/**
 * 我的助理 → Clab 宿主受控能力的协议常量。
 *
 * 控制通路刻意放在 `/api` 之外：它的鉴权只认回环 + 每次启动随机生成的控制
 * 令牌，不依赖全局本机 token。这样 Codex 子进程只需要拿到只覆盖受控能力的
 * 短生命周期令牌，不必把全局 token 交给助理进程。
 *
 * 控制令牌的值只走进程环境与 HTTP 头，**不进命令行参数**；Codex 的 MCP 配置
 * 只用 `env_vars` 引用变量名，由 Codex 从子进程环境转发给 MCP。
 */
export const CLAB_CONTROL_BASE_PATH = '/assistant/control';
export const CLAB_CONTROL_URL_ENV = 'CLAB_CONTROL_URL';
export const CLAB_CONTROL_TOKEN_ENV = 'CLAB_CONTROL_TOKEN';
export const CLAB_CONTROL_TOKEN_HEADER = 'x-clab-control-token';
/** 非敏感的调用方会话 ID 绑定：与派生令牌配对校验，令牌本身不含会话身份解析信息。 */
export const CLAB_CALLER_SESSION_ENV = 'CLAB_CALLER_SESSION_ID';
export const CLAB_CALLER_SESSION_HEADER = 'x-clab-caller-session';

export const CLAB_MCP_SERVER_NAME = 'clab';
export const CLAB_MCP_TOOL_NAMES = [
  'extensions_changes',
  'extensions_apply',
  'agents_list',
  'sessions_list',
  'sessions_create',
  'session_result',
  'send_session_message',
  'ask_caller',
] as const;

/** 委派成员会话可见的受限工具子集；extensions_* 只给主控助理。 */
export const PEER_CLAB_MCP_TOOL_NAMES = [
  'sessions_list',
  'sessions_create',
  'session_result',
  'send_session_message',
  'ask_caller',
] as const;
export const CLAB_MCP_TOOL_PREFIX = `mcp__${CLAB_MCP_SERVER_NAME}__`;
export const CLAB_MCP_ALLOWED_TOOL_IDS = CLAB_MCP_TOOL_NAMES.map(name => `${CLAB_MCP_TOOL_PREFIX}${name}`);

/** 审批桥放行判定：Claude / CodeBuddy 等 SDK 的 MCP 工具名形如 mcp__clab__session_result。 */
export function isClabMcpTool(toolName: string): boolean {
  return String(toolName ?? '').startsWith(CLAB_MCP_TOOL_PREFIX);
}

/** ACP 权限请求的 title 可能是完整工具名或裸工具名，仅在宿主已为本轮开启 clabTools 时调用。 */
export function isClabMcpToolTitle(title: string): boolean {
  if (isClabMcpTool(title)) return true;
  const text = String(title ?? '');
  return CLAB_MCP_TOOL_NAMES.some(name => text.includes(name));
}
