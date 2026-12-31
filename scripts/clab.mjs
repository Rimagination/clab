// Talk only to an already-running desktop. Never open chat.db or start a second host.
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { readTokenFile } from '../harness/token.ts';
import { CLAB_TOKEN_HEADER } from '../shared/harness-protocol.ts';
import { conversationOutcome } from '../server/conversation-turn.ts';
import { readSseStream } from '../shared/sse-parse.ts';

function desktopDirectory() {
  const root = process.platform === 'win32' ? process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming')
    : process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support')
    : process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
  return process.env.CLAB_DATA_DIR || process.env.CLAB_USER_DATA_DIR || path.join(root, 'Clab');
}

function connect(client) {
  const registration = readTokenFile(desktopDirectory());
  const { token, pid, port } = registration ?? {};
  if (!token || !Number.isSafeInteger(pid) || pid < 1 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('找不到运行中的 Clab 桌面服务，请先打开对应的 Clab。');
  }
  try { process.kill(pid, 0); }
  catch { throw new Error('Clab 桌面服务已退出，请重新打开 Clab。'); }
  const headers = { [CLAB_TOKEN_HEADER]: token, 'x-clab-client': client, 'Content-Type': 'application/json' };
  return async (route, method = 'GET', body, signal = AbortSignal.timeout(15000)) => {
    const response = await fetch('http://127.0.0.1:' + port + '/api/' + route, {
      method, headers, body: JSON.stringify(body), redirect: 'error', signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const error = new Error(String(data?.error || data?.confirm?.title || 'Clab HTTP ' + response.status));
      error.status = response.status;
      throw error;
    }
    return response;
  };
}

function summary(s) {
  return { sessionId: s.id, title: s.title, kind: s.kind, agentId: s.agent_id,
    ...(s.kind === 'group' && { agentIds: JSON.parse(s.agent_ids || '[]'), orchestration: s.orchestration }),
    source: s.client_source ?? undefined, updatedAt: s.updated_at };
}

function transcript(rows) {
  return rows.map(m => ({ id: m.id, role: m.role, agentId: m.author_agent_id || undefined,
    source: m.client_source, content: m.content, at: m.created_at }));
}

async function removeTest(request, endpoint) {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await request(endpoint, 'DELETE');
      await result.text();
      break;
    } catch (error) {
      if (error.status === 404) return;
      if (error.status !== 409 || attempt >= 20) throw error;
      await delay(500);
    }
  }
  try { await request(endpoint); }
  catch (error) {
    if (error.status === 404) return;
    throw error;
  }
  throw new Error('删除后仍能读到测试会话');
}

export async function runClab(action, input = {}, { signal, onTestSession } = {}) {
  const client = input.client ?? (process.env.CLAUDECODE ? 'claude-code' : process.env.CODEX_THREAD_ID ? 'codex' : 'api');
  if (!['codex', 'claude-code', 'claude', 'api'].includes(client)) throw new Error('未知的调用来源');
  // A distinct verb survives npm / PowerShell argument parsing on piped input.
  const test = action === 'test';
  if ('test' in input || (test && ('sessionId' in input || 'id' in input))) throw new Error('请用 test 命令新建独立的测试会话，不能指定已有会话。');
  if (!['status', 'list', 'create', 'test', 'read', 'send', 'rename'].includes(action)) throw new Error('未知的 Clab 操作');
  const request = connect(client);
  if (action === 'status') {
    const data = await (await request('runs/active?sidebar=1')).json();
    if (!Array.isArray(data.runs)) throw new Error('桌面服务未就绪');
    return { connected: true, liveSync: typeof data.sessionRevision === 'string' };
  }
  const limit = input.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit 必须是正整数');
  if (action === 'list') {
    const { sessions } = await (await request('sessions')).json();
    return sessions.slice(0, limit).map(summary);
  }
  const create = action === 'create' || test;
  if (create && ('sessionId' in input || 'id' in input)) throw new Error('新会话 ID 由 Clab 调用工具生成。');
  const id = create ? randomUUID() : input.sessionId;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('请指定有效的 sessionId。');
  const endpoint = 'sessions/' + encodeURIComponent(id);
  const read = async () => (await request(endpoint)).json();
  if (action === 'read') {
    const { session, messages, clientActions } = await read();
    return { ...summary(session), total: messages.length, messages: transcript(messages.slice(-limit)),
      actions: clientActions?.slice(-limit) };
  }
  if (action === 'rename') {
    if (!input.title?.trim()) throw new Error('请填写新标题。');
    await (await request(endpoint, 'PATCH', { title: input.title.trim() })).json();
    return { sessionId: id, title: input.title.trim() };
  }
  const { message, agentId, agentIds, model, cwd } = input;
  if ((!create || message !== undefined) && (typeof message !== 'string' || !message.trim())) throw new Error('消息不能为空。');
  let owned = false;
  try {
    let session;
    if (create) {
      const kind = input.kind ?? (agentIds ? 'group' : 'direct');
      if (kind === 'group') {
        if (!Array.isArray(agentIds) || agentIds.some(a => typeof a !== 'string' || !a.trim()) ||
            agentIds.length < 2 || new Set(agentIds).size !== agentIds.length) throw new Error('群聊需要至少两个不同的成员。');
      } else if (kind !== 'direct' || (message && !agentId)) throw new Error('发送单聊消息需指定 agentId。');
      const title = input.title?.trim() || message?.trim().slice(0, 32) || (kind === 'group' ? '新群聊' : '新会话');
      const created = await (await request('sessions', 'POST', {
        id, kind, title: (test ? '[测试] ' : '') + title, cwd, model, permissionMode: test ? 'plan' : 'default',
        ...(kind === 'group' ? { agentIds, orchestration: input.orchestration ?? 'dispatch' } : { agentId }),
      })).json();
      session = created.session;
      if (session?.id !== id) throw new Error('服务返回的会话 ID 与新建请求不一致。');
      owned = true;
    } else {
      session = (await read()).session;
    }
    const result = { ...summary(session), ...(test && { testDeleted: true }) };
    if (message === undefined) {
      if (test && (await read()).session?.id !== id) throw new Error('新建会话无法读取。');
      // Multi-turn desktop checks share the same verified, temporary session and cleanup.
      if (test) await onTestSession?.(id);
      return result;
    }
    const group = session.kind === 'group';
    const clientMessageId = randomUUID();
    const response = await request(group ? 'group-chat' : 'chat', 'POST', {
      sessionId: id, message, requireExistingSession: true, clientMessageId,
      permissionMode: session.permission_mode ?? 'default',
      ...(group ? { agentIds: JSON.parse(session.agent_ids), orchestration: session.orchestration ?? 'dispatch',
        controlId: randomUUID(), ...(test && { worktree: false }) }
        : { agentId: session.agent_id, model: session.model || undefined }),
    }, signal ?? new AbortController().signal);
    const outcome = conversationOutcome(group);
    await readSseStream(response, outcome.accept);
    const { error } = outcome.result();
    if (error) throw new Error(error);
    const { messages } = await read();
    const index = messages.findIndex(m => m.id === clientMessageId);
    if (index < 0) throw new Error('未能确认本轮消息已保存，请检查会话。');
    const end = messages.findIndex((m, i) => i > index && m.role === 'user');
    return { ...result, messageId: clientMessageId, replies: transcript(messages.slice(index + 1, end < 0 ? undefined : end)) };
  } catch (error) {
    throw new Error('会话 ' + id + ' ' + error.message);
  } finally {
    // Never target a user-provided ID, a native agent history, or a conversation
    // that was not confirmed as newly created by this very invocation.
    if (test && owned) {
      try { await removeTest(request, endpoint); }
      catch (error) { throw new Error('未能删除测试会话 ' + id + '，请检查 Clab。' + error.message); }
    }
  }
}

async function main() {
  const [action, ...flags] = process.argv.slice(2);
  if (!action || flags.length || process.env.npm_config_test) throw new Error('用法 npm run --silent clab -- status|list|create|test|read|send|rename，参数通过标准输入传入 JSON。');
  let raw = '';
  if (action !== 'status' && !(action === 'list' && process.stdin.isTTY)) {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
  }
  let input;
  try { input = raw.trim() ? JSON.parse(raw.trim()) : {}; }
  catch { throw new Error('输入需要是 UTF-8 JSON。'); }
  if (!input || Array.isArray(input) || typeof input !== 'object') throw new Error('输入需要是 JSON 对象。');
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    const output = await runClab(action, input, { signal: controller.signal });
    console.log(JSON.stringify(output));
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
