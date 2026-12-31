import { randomUUID } from 'node:crypto';
import type { PermissionMode } from './types.js';

export function isQoderCli(id: string) {
  return id === 'qoder' || id === 'qoder-cn';
}

// Preflight only clients whose read-only support can change after a version check.
export function versionedRestrictions(id: string) {
  return isQoderCli(id) || ['opencode', 'pi', 'antigravity', 'zcode'].includes(id);
}

// Keep older binaries on the conservative capability matrix. Versions below
// these baselines have not been verified with the corresponding CLI switches.
export function nativeRestrictions(id: string, version?: string) {
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [major, minor, patch] = version.split('.').map(Number);
  if (id === 'opencode') return major === 2 && (minor > 6 || minor === 6 && patch >= 7);
  if (id === 'pi') return major === 1 && minor >= 11;
  // ACP 从 1.5.30 起遵守 permissions.deny，只读方式在 1.6.6 上验证过。
  if (id === 'antigravity') return major === 1 && (minor > 6 || minor === 6 && patch >= 6);
  if (id === 'zcode') return major === 0 && (minor > 17 || minor === 17 && patch >= 1);
  return isQoderCli(id) && major === 1 && (minor > 2 || minor === 2 && patch >= 6);
}

export function advertisesAutoApproval(help: string): boolean {
  return /^\s*(?:-\w,\s*)?--auto\s+[^\n]*(?:auto.approv|approv.*permission|自动批准|自动审批)/im.test(help);
}

// OpenCode V2 appends agent rules after global rules, last match wins.
// A unique name prevents merging with a pre-existing agent. Never mutate a
// project or user profile, or reuse a running server with different settings.
export function openCodeMode(env: NodeJS.ProcessEnv, args: string[], mode?: PermissionMode) {
  if (mode !== 'plan' && mode !== 'acceptEdits') return;
  if (!args.includes('--standalone') || args.includes('--auto'))
    throw new Error('OpenCode 限制模式需要独立运行。');
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}');
  const name = 'clab-' + randomUUID();
  const permissions = [
    { action: '*', resource: '*', effect: 'deny' },
    ...['read','glob','grep',...(mode === 'acceptEdits' ? ['edit'] : [])]
      .map(action => ({ action, resource: '*', effect: 'allow' })),
    ...['*.env','*.env.*'].map(resource => ({ action: 'read', resource, effect: 'ask' })),
  ];
  config.agents = { ...config.agents, [name]: { mode: 'primary', permissions } };
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  args.splice(2, 0, '--agent', name);
}
