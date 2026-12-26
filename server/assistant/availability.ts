import { findDef } from '../agents/definitions.js';

/**
 * 哪些助理绑定通道具备按轮注入 Clab stdio MCP 与对应工具放行面。
 * 与适配器实际实现一一对应，只在这里为 true 时才在 prompt 中声明具备这些工具：
 *   - codex SDK：CodexOptions.config.mcp_servers + env_vars；
 *   - claude SDK：Options.mcpServers（含 localCli CLI 回退的 --mcp-config）+ canUseTool 放行；
 *   - tencent SDK（WorkBuddy / CodeBuddy）：Options.mcpServers + canUseTool 放行；
 *   - 支持恢复会话的 ACP（如 Antigravity）：session/new mcpServers + 权限请求放行。
 */
export function assistantClabToolsAvailable(agentId: string): boolean {
  const def = findDef(agentId);
  if (!def) return false;
  if (def.descriptor.kind === 'sdk') {
    const provider = def.sdk?.provider ?? 'tencent';
    return provider === 'codex' || provider === 'claude' || provider === 'tencent';
  }
  if (def.descriptor.kind === 'acp') return def.acp?.resumeSessions === true;
  return false;
}
