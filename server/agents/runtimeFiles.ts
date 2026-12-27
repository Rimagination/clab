import fs from 'node:fs';
import path from 'node:path';
import { dataDirPath } from '../paths.js';

// Only these built-in adapters can resolve a private runtime. Never extend the global PATH.
export const runtimeSources = new Map<string, { bin: string; npm?: string; binary?: string; pinned?: string; uv?: string }>([
  ['cursor', { bin: 'cursor-agent', pinned: 'downloads.cursor.com' }],
  ['devin-cli', { bin: 'devin', pinned: 'static.devin.ai' }],
  ['mimo-code', { bin: 'mimo', pinned: 'mimocode.cnbj1.mi-fds.com' }],
  ['hermes', { bin: 'hermes-acp', uv: 'hermes-agent' }],
  ['muse-code', { bin: 'muse', binary: 'https://lookaside.facebook.com/lookaside/muse/download/' }],
  ['opencode', { bin: 'opencode', binary: 'https://github.com/anomalyco/opencode/releases/download/' }],
  ['claude', { bin: 'claude', npm: '@anthropic-ai/claude-code' }],
  ['pi', { bin: 'pi', npm: '@earendil-works/pi-coding-agent' }],
  ['grok-build', { bin: 'grok', npm: '@xai-official/grok' }],
  ['qoder', { bin: 'qodercli', npm: '@qoder-ai/qodercli' }],
  ['qoder-cn', { bin: 'qoderclicn', npm: '@qodercn-ai/qoderclicn' }],
  ['codebuddy-code', { bin: 'codebuddy', npm: '@tencent-ai/codebuddy-code' }],
  ['minimax-code', { bin: 'mcode', npm: '@minimax-ai/code' }],
  ['deepseek-harness', { bin: 'dsh', npm: '@deepseek-ai/dsh' }],
  ['gemini', { bin: 'gemini', npm: '@google/gemini-cli' }],
  ['kimicli', { bin: 'kimi', npm: '@moonshot-ai/kimi-code' }],
  ['github-copilot', { bin: 'copilot', npm: '@github/copilot' }],
  ['qwen-code', { bin: 'qwen', npm: '@qwen-code/qwen-code' }],
  ['glm-acp-agent', { bin: 'glm-acp-agent', npm: 'glm-acp-agent' }],
  ['deveco', { bin: 'deveco', npm: '@deveco/deveco-code' }],
]);

export const runtimeRoot = path.join(dataDirPath, 'agent-runtimes');
export type RuntimeReceipt = { version: string; executable: string };
export const stableVersion = /^\d+\.\d+\.\d+$/;
export function validRuntimeVersion(id: string, version: string) {
  return typeof version === 'string' && (stableVersion.test(version) ||
    (id === 'deepseek-harness' && /^\d+\.\d+\.\d+-rc\.\d+$/.test(version)));
}

function resolveReceipt(id: string, receipt: RuntimeReceipt) {
  const spec = runtimeSources.get(id);
  if (!spec || !validRuntimeVersion(id, receipt.version)) return;
  const root = path.resolve(runtimeRoot, 'acp-tools', id, receipt.version);
  const binary = path.resolve(root, receipt.executable);
  if (!binary.startsWith(root + path.sep) || !fs.statSync(binary).isFile()) return;
  const real = fs.realpathSync(binary);
  if (!real.startsWith(fs.realpathSync(root) + path.sep)) return;
  if (process.platform === 'win32' && !['.exe', '.cmd'].includes(path.extname(binary).toLowerCase())) return;
  if (path.parse(binary).name !== spec.bin) return;
  return binary;
}

export function activeRuntime(id: string) {
  if (!runtimeSources.has(id)) return;
  try {
    const receipt: RuntimeReceipt = JSON.parse(fs.readFileSync(path.join(runtimeRoot, id + '.json'), 'utf8'));
    const binary = resolveReceipt(id, receipt);
    if (binary) return { receipt, binary };
  } catch { /* Not installed or removed outside Clab. */ }
}

export function activateRuntime(id: string, receipt?: RuntimeReceipt) {
  if (!runtimeSources.has(id)) throw new Error('未知运行组件');
  const dest = path.join(runtimeRoot, id + '.json');
  if (!receipt) return fs.rmSync(dest, { force: true });
  if (!resolveReceipt(id, receipt)) throw new Error('运行组件入口与当前助手不匹配');
  fs.writeFileSync(dest + '.tmp', JSON.stringify(receipt), { mode: 0o600 });
  fs.renameSync(dest + '.tmp', dest);
}

export function runtimeForCommand(command: string) {
  for (const [id, source] of runtimeSources) {
    if (source.bin === command) return activeRuntime(id)?.binary;
  }
}
