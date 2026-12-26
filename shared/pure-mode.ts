/**
 * 纯净模式：普通单聊不往用户消息或系统提示里叠加 Clab 自有包装。
 *
 * 存于 `preferences.json` 的 `pureModeAgents`（agentId → 是否开启），只记录显式布尔值；
 * 缺键回落到 `PURE_CHAT_DEFAULT_ON`（Pi 默认开启，其余 Agent 默认关闭）。
 */

export const PURE_CHAT_DEFAULT_ON: readonly string[] = ['pi'];

const MAX_AGENT_ID_LEN = 80;

export function defaultPureModeEnabled(agentId: string): boolean {
  return PURE_CHAT_DEFAULT_ON.includes(agentId);
}

export function isPureModeAgentEnabled(
  agentId: string | null | undefined,
  overrides?: Record<string, boolean> | null
): boolean {
  const id = String(agentId ?? '').trim();
  if (!id) return false;
  const v = overrides?.[id];
  return typeof v === 'boolean' ? v : defaultPureModeEnabled(id);
}

/** 非法输入返回 undefined；合法空对象 `{}` 原样返回 `{}`（表示清空覆盖、回到默认）。 */
export function normalizePureModeAgents(value: unknown): Record<string, boolean> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, boolean> = {};
  for (const [rawKey, enabled] of Object.entries(value)) {
    const id = rawKey.trim();
    if (!id || id.length > MAX_AGENT_ID_LEN || typeof enabled !== 'boolean') return undefined;
    out[id] = enabled;
  }
  return out;
}
