import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dataDirPath } from '../paths.js';
import { getRawCredential, listProfiles } from '../agent-credentials.js';
import { boundProvider, fallbackProvider, sharedProviderById } from '../shared-providers.js';
import { discoveryFiles, fileStamp } from './agentDiscovery.js';
import { findDef } from './definitions.js';
import { loadMiMoTargets } from './mimoDesktop.js';
import { activeWorkbuddyProfile, snapshotFiles, effectiveWorkbuddyConfigRoot } from './wbProductProfile.js';
import type { AgentStatus } from './types.js';

type Success = { at: string; source: 'runtime' | 'canary' };
type Evidence = Success & { fingerprint: string };
const file = path.join(dataDirPath, 'agent-verification.json');

// 只在真实答复和已有成功记录的本机探测时计算。路径、账号、密钥、回复均不写入缓存。
function fingerprint(id: string, status: AgentStatus): string | undefined {
  try {
    const def = findDef(id);
    if (!def) return;
    const env = new Set([...(def.authEnvs ?? []), ...(def.credential?.keyEnv ?? [])]);
    if (def.credential?.baseUrlEnv) env.add(def.credential.baseUrlEnv);
    const provider = def.http?.sharedProviderId ? sharedProviderById(def.http.sharedProviderId)
      : boundProvider(id) ?? fallbackProvider(id);
    // WorkBuddy 每次启动都可能生成新的产品快照，改用当前生效的产品身份。
    const wb = id === 'workbuddy';
    const profile = wb ? activeWorkbuddyProfile() : undefined;
    const snapshots = new Set(wb ? snapshotFiles(effectiveWorkbuddyConfigRoot()) : []);
    // 同一对会话重新保存不影响 MiMo，网关程序已通过 binaryPath 单独检查。
    const config = id === 'mimo-desktop' ? loadMiMoTargets()
      : discoveryFiles(def).filter(f => !snapshots.has(f)).map(f => [f, fileStamp(f)]);
    return createHash('sha256').update(JSON.stringify([
      id, def.descriptor.kind, def.descriptor.command, def.cli, def.acp, def.http,
      status.binaryPath, fileStamp(status.binaryPath), status.version, status.transport,
      config, profile && [profile.id, profile.endpoint, profile.environment, profile.authType],
      [...env].map(name => [name, process.env[name]]),
      def.credential && [listProfiles(id).active, getRawCredential(id)],
      provider && [provider.id, provider.protocol, provider.baseUrl, provider.authType, provider.key, provider.model],
    ])).digest('hex');
  } catch {
    return;
  }
}

function readEvidence(): Map<string, Evidence> {
  const entries = new Map<string, Evidence>();
  try {
    for (const [id, value] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Evidence>)) {
      if (!value || typeof value.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.fingerprint) ||
        !['runtime', 'canary'].includes(value.source) || typeof value.at !== 'string' ||
        !Number.isFinite(Date.parse(value.at))) continue;
      entries.set(id, { at: value.at, source: value.source, fingerprint: value.fingerprint });
    }
  } catch { /* 首次启动或缓存损坏时等待下一次真实答复。 */ }
  return entries;
}

const entries = readEvidence();
function save() {
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.mkdirSync(dataDirPath, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    console.warn('[Registry] 无法保存验证状态，本次连接仍可使用。');
  }
}

export function forgetVerification(id: string) {
  if (entries.delete(id)) save();
}

export function rememberVerification(id: string, status: AgentStatus, success: Success) {
  const key = fingerprint(id, status);
  if (!key) return forgetVerification(id);
  entries.set(id, { at: success.at, source: success.source, fingerprint: key });
  save();
}

/** 只有本机检测就绪且接入信息一致才恢复，探测超时不作为凭据失效的依据。 */
export function checkVerification(id: string, status: AgentStatus): Success | 'invalid' | undefined {
  const saved = entries.get(id);
  if (!saved || status.availability === 'unknown' || status.probeState === 'timeout' ||
    status.probeState === 'probe-failed') return;
  if (status.availability === 'ready' && saved.fingerprint === fingerprint(id, status)) {
    return { source: saved.source, at: saved.at };
  }
  forgetVerification(id);
  return 'invalid';
}
