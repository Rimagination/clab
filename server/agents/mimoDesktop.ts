import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { dataDirPath } from '../paths.js';

export type MiMoTargets = { direct: string; group: string };
export type MiMoSession = { id: string; title: string; busy: boolean };
export const mimoSettingsPath = path.join(dataDirPath, 'mimo-desktop.json');

// Only the vendor's own launcher knows the active runtime version and credentials.
export function mimoGatewayPath(): string | undefined {
  if (process.platform === 'win32' && process.env.APPDATA && path.isAbsolute(process.env.APPDATA)) {
    return path.join(process.env.APPDATA, 'Xiaomi MiMo', 'bin', 'mimo-agent-gateway.cmd');
  }
  if (process.platform === 'darwin') {
    return path.join(homedir(), 'Library/Application Support/Xiaomi MiMo/bin/mimo-agent-gateway');
  }
}

const isSession = (id: unknown): id is string => typeof id === 'string' && /^ses_[\w-]{1,128}$/.test(id);
export function loadMiMoTargets(): MiMoTargets {
  try {
    const { direct, group } = JSON.parse(readFileSync(mimoSettingsPath, 'utf8'));
    return { direct: isSession(direct) ? direct : '', group: isSession(group) ? group : '' };
  } catch {
    return { direct: '', group: '' };
  }
}

export function saveMiMoTarget(kind: unknown, id: unknown, sessions: MiMoSession[]) {
  if ((kind !== 'direct' && kind !== 'group') ||
      (id !== '' && (!isSession(id) || !sessions.some(s => s.id === id)))) {
    throw new Error('请刷新列表并选择有效的 MiMo Desktop 会话。');
  }
  const targets = loadMiMoTargets();
  targets[kind] = id;
  if (targets.direct && targets.direct === targets.group) throw new Error('请为单聊和群聊选择不同的桌面会话。');
  mkdirSync(dataDirPath, { recursive: true });
  const temp = mimoSettingsPath + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(targets), { mode: 0o600 });
    renameSync(temp, mimoSettingsPath);
  } catch {
    throw new Error('无法保存 MiMo 会话设置，请检查 Clab 数据目录的写入权限。');
  }
  return targets;
}

type Result = Record<string, unknown>;
type Call = (name: string, args: Record<string, unknown>) => Promise<Result>;
const offline = '无法连接 MiMo Desktop。请打开客户端并登录，确认桌面网关可用后重新检测。';

export async function withMiMoGateway<T>(signal: AbortSignal, run: (call: Call) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const command = mimoGatewayPath();
  if (!command || !existsSync(command)) throw new Error('未找到 MiMo Desktop 网关，请先安装或更新客户端并登录。');
  const client = new Client({ name: 'Clab', version: '1.0' });
  const transport = new StdioClientTransport({ command, cwd: path.dirname(command), stderr: 'ignore' });
  const opts = { timeout: 8_000, signal };
  try {
    try {
      await client.connect(transport, opts);
      const { tools } = await client.listTools({}, opts);
      if (client.getServerVersion()?.name !== 'mimo-desktop' ||
          !['contacts', 'talk_to_session', 'get_session_reply'].every(name => tools.some(t => t.name === name))) {
        throw new Error('unsupported');
      }
    } catch { throw new Error(offline); }
    return await run(async (name, args) => {
      signal.throwIfAborted();
      const response = await client.callTool({ name, arguments: args }, undefined, opts)
        .catch(() => { throw new Error(name === 'contacts' ? offline : 'MiMo Desktop 连接中断，请先到桌面端查看任务进度。'); });
      const block = Array.isArray(response.content) && response.content.find(b => b?.type === 'text');
      if (typeof block?.text !== 'string' || response.isError) throw new Error(name === 'contacts' ? offline : 'MiMo Desktop 未能处理请求，请检查桌面会话。');
      let data: Result;
      try { data = JSON.parse(block.text); } catch { throw new Error('MiMo Desktop 返回了无法识别的消息。'); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('MiMo Desktop 回复格式异常。');
      return data;
    });
  } finally {
    await transport.close().catch(() => {});
  }
}

export async function desktopSessions(call: Call): Promise<MiMoSession[]> {
  const result = await call('contacts', {});
  if (!result.ok || !Array.isArray(result.roles)) throw new Error(offline);
  // contacts also advertises third-party agents. Never forward to an external contact.
  return result.roles.filter(r => isSession(r?.id)).map(r => ({
    id: r.id, title: typeof r.title === 'string' ? r.title.trim().slice(0, 160) : '', busy: !!r.busy,
  }));
}

export function listMiMoSessions() {
  return withMiMoGateway(AbortSignal.timeout(10_000), desktopSessions);
}

// A timeout is not a failed delivery. Poll the original id and never submit twice.
export async function talkToMiMo(call: Call, target: string, message: string, signal: AbortSignal) {
  const session = (await desktopSessions(call)).find(s => s.id === target);
  if (!session) throw new Error('已选的 MiMo Desktop 会话不可用，请在 MiMo 名片重新选择。');
  if (session.busy) throw new Error('MiMo Desktop 会话正在处理另一条消息，请稍后再试。');
  signal.throwIfAborted();
  const key = randomUUID();
  let result = await call('talk_to_session', { contact_id: target, message, mode: 'async', request_id: key });
  const request_id = typeof result.request_id === 'string' ? result.request_id : key;
  while (['queued', 'running', 'pending', 'timeout'].includes(String(result.status))) {
    await delay(1000, undefined, { signal });
    result = await call('get_session_reply', { request_id });
    if (result.request_id && result.request_id !== request_id) throw new Error('MiMo Desktop 返回的请求编号不匹配。');
  }
  if (result.ok !== false && result.status === 'replied' && typeof result.reply === 'string' && result.reply.trim()) {
    return result.reply.trim();
  }
  if (['expired', 'not_found', 'unknown'].includes(String(result.status))) {
    throw new Error('MiMo Desktop 已找不到这次请求，请先在桌面端核对回复。');
  }
  throw new Error('MiMo Desktop 未返回有效回复，请到桌面端查看该会话。');
}
