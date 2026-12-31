/**
 * 文件权限门禁：工作目录外的文件、凭据文件、聊天附件与运行中切换权限。
 * SDK、CLI 双向协议、ACP 三个入口都跑生产代码，只替换另一端。
 */
import './lib/temp-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileAccessFor, forgetUserAttachments, rememberUserAttachments, userAttachments } from '../server/attachment-access.js';
import { AsyncQueue, PendingReplies } from '../server/agents/channel.js';
import { AcpAdapter } from '../server/agents/adapters/acp.js';
import { claudeModels, initializeReply } from '../server/agents/adapters/claude-control.js';
import { CliAdapter } from '../server/agents/adapters/cli.js';
import { createCanUseToolBridge, hostApprovedMode, needsHostApproval } from '../server/agents/adapters/sdkApproval.js';
import { AGENT_DEFS } from '../server/agents/definitions.js';
import { CLAUDE_CREDENTIAL_SETTINGS, inspectFileUse, isCredentialFile, normalizePath, shellPaths } from '../server/agents/file-access.js';
import { clearFileGrants } from '../server/agents/file-grants.js';
import { evaluateToolCall } from '../server/agents/permission-gate.js';
import { followsLiveMode } from '../server/agents/permissions.js';
import { peekPendingPermissionMeta } from '../server/agents/permissionMeta.js';
import { RunProjector } from '../server/agents/projector.js';
import type { AgentEvent, PermissionDecision, PermissionMode, SendContext } from '../server/agents/types.js';
import { dataDirPath } from '../server/paths.js';
import { runHub } from '../server/run-hub.js';
import { addGrant } from '../server/permission-grants.js';
import { SDK_PERMISSION_OPTIONS } from '../shared/permissions.js';

type Ask = Extract<AgentEvent, { type: 'permission_request' }>;
const windows = process.platform === 'win32';
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'clab-files-')));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const put = (...parts: string[]) => {
  const file = path.join(...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'fixture');
  return file;
};
const cwd = path.join(root, 'work');
const inside = put(cwd, 'src/a.ts');
const secret = put(cwd, '.env');
const outside = put(root, 'other/b.txt');
const sibling = put(root, 'other/c.txt');
const nested = put(root, 'other/deep/d.txt');
const elsewhere = put(root, 'third/e.txt');
const store = path.join(dataDirPath, 'chat-attachments');
const attached = put(store, 'aaaa.png');
const unsent = put(store, 'bbbb.png');
const folder = path.dirname(put(root, 'shared/note.md'));
const token = put(dataDirPath, 'harness-token.json');
const slash = (file: string) => file.replaceAll('\\', '/');

let passed = 0;
async function test(name: string, run: () => void | Promise<void>) {
  await run();
  passed++;
  console.log('  ✓ ' + name);
}
const gate = (toolName: string, input: Record<string, unknown>, mode?: PermissionMode, extra = {}) =>
  evaluateToolCall({ toolName, input, cwd, mode, ...extra });
const wait = () => new Promise<void>(resolve => setTimeout(resolve, 0));

console.log('[1] 路径与命令识别');
await test('工作目录内的各种写法不算目录外', () => {
  for (const file of [inside, slash(inside), 'src/a.ts', './src/../src/a.ts', 'src/new/file.ts']) {
    assert.equal(gate('Read', { file_path: file }, 'default').decision, 'allow', file);
  }
  if (windows) {
    assert.equal(gate('Read', { file_path: slash(inside).replace(/^([a-z]):/i, (_, d) => '/' + d.toLowerCase()) }).decision, 'allow', 'Git Bash 路径');
    assert.equal(gate('Read', { file_path: inside.toUpperCase() }).decision, 'allow', '大小写');
  }
});
await test('目录外、上跳、家目录、同名前缀都算目录外', () => {
  for (const file of [outside, '../other/b.txt', '~/x.txt', '$HOME/x.txt', cwd + '-copy/a.ts']) {
    assert.equal(gate('Read', { file_path: file }).files?.kind, 'outside', file);
  }
});
await test('指向目录外的链接不能冒充工作目录内的文件', () => {
  const link = path.join(cwd, 'link');
  fs.symlinkSync(path.dirname(outside), link, windows ? 'junction' : 'dir');
  assert.equal(gate('Read', { file_path: path.join(link, 'b.txt') }).files?.kind, 'outside');
});
await test('各客户端的参数名和 ACP 上报的位置都能识别', () => {
  for (const input of [{ AbsolutePath: outside }, { target_file: outside }, { filePath: outside }, { paths: [inside, outside] }]) {
    assert.equal(gate('view_file', input).files?.kind, 'outside', JSON.stringify(input));
  }
  assert.equal(gate('读取文件', {}, 'default', { access: 'read', locations: [outside] }).files?.access, 'read');
  assert.equal(gate('Glob', { pattern: slash(root) + '/other/**/*.txt' }).files?.kind, 'outside');
  assert.equal(gate('WebFetch', { url: 'https://example.com/a', path: 'https://example.com/a' }).decision, 'allow');
});
await test('命令中的目录外路径会询问，日常命令不误报', () => {
  for (const command of [`cat "${outside}"`, `type ${slash(outside)}`, 'cat ../other/b.txt', `bash -c "cat ${slash(outside)}"`, 'ls ~', `x --file=${slash(outside)}`]) {
    assert.equal(gate('Bash', { command }).files?.kind, 'outside', command);
  }
  for (const command of ['git status', 'npm test > /dev/null 2>&1', 'curl https://example.com/a/b', "sed 's/a/b/g' src/a.ts", 'git log --pretty=%h',
    `cd "${cwd}" && ls`, 'grep -c process.env src/a.ts', 'node -e "Object.keys({})"']) {
    assert.equal(gate('Bash', { command }).decision, 'allow', command);
  }
  if (windows) assert.deepEqual(shellPaths('dir /s /b src'), []);
});

console.log('[2] 各权限模式');
await test('完全访问读写目录外和凭据文件都不询问', () => {
  for (const [tool, input] of [['Read', { file_path: outside }], ['Write', { file_path: outside }], ['Read', { file_path: token }],
    ['Bash', { command: `cat "${token}"` }]] as const) {
    assert.equal(gate(tool, input, 'bypassPermissions').decision, 'allow');
  }
});
await test('完全访问仍拦截高危命令和用户禁止规则', () => {
  assert.equal(gate('Bash', { command: 'rm -rf ' + slash(root) }, 'bypassPermissions').decision, 'deny');
  assert.equal(gate('Read', { file_path: outside }, 'bypassPermissions', { rules: [{ tool: 'Read', decision: 'deny' }] }).decision, 'deny');
});
await test('默认和自动编辑询问，只读禁止写入但可询问读取', () => {
  for (const mode of ['default', 'acceptEdits', undefined] as const) {
    assert.equal(gate('Read', { file_path: outside }, mode).decision, 'ask');
    assert.equal(gate('Write', { file_path: outside }, mode).decision, 'ask');
  }
  assert.equal(gate('Read', { file_path: outside }, 'plan').decision, 'ask');
  assert.equal(gate('Write', { file_path: outside }, 'plan').decision, 'deny');
  assert.equal(gate('Edit', { file_path: inside }, 'plan').decision, 'deny');
});
await test('允许规则不能代答目录外和凭据文件', () => {
  const rules = [{ tool: '*', decision: 'allow' as const }];
  assert.equal(gate('Read', { file_path: outside }, 'default', { rules }).decision, 'ask');
  assert.equal(gate('Read', { file_path: secret }, 'default', { rules }).decision, 'ask');
  assert.equal(gate('Read', { file_path: inside }, 'default', { rules }).auto, true);
});

console.log('[3] 凭据文件');
await test('识别凭据文件，不误伤示例和公钥', () => {
  const home = normalizePath('~');
  for (const file of ['/x/harness-token.json', '/x/.env', '/x/.env.production', '/x/id_ed25519', '/x/server.pem', `${home}/.claude/.credentials.json`,
    `${home}/.codex/auth.json`, `${home}/.ssh/work`, `${home}/.aws/credentials`, normalizePath(path.join(dataDirPath, 'agent-credentials.json')),
    normalizePath(path.join(dataDirPath, 'shared-providers.json'))]) assert.ok(isCredentialFile(file), file);
  for (const file of ['/x/.env.example', '/x/id_ed25519.pub', `${home}/.ssh/known_hosts`, '/x/src/auth.json', '/x/package.json', '/x/a2a.json']) {
    assert.ok(!isCredentialFile(file), file);
  }
});
await test('工作目录内、相对路径、命令和通配符都要确认', () => {
  for (const command of ['cat .env', 'cat ./.env', 'cat < .env', 'cp .env x', 'cat .en*', `type "${token}"`]) {
    assert.equal(gate('Bash', { command }).files?.kind, 'credential', command);
  }
  assert.equal(gate('Read', { file_path: secret }, 'acceptEdits').files?.kind, 'credential');
  assert.equal(gate('Grep', { pattern: 'x', path: cwd, glob: '.env' }).files?.kind, 'credential');
});
await test('凭据文件作为附件发送后仍要确认', () => {
  assert.equal(inspectFileUse({ toolName: 'Read', input: { file_path: token }, cwd, attachments: () => [token] }).credential, token);
});

console.log('[4] 聊天附件');
const message = `看看这些\n\n[附件]\n- ${attached}\n- ${folder}`;
await test('只放行本会话发过的附件，且只能读取', () => {
  rememberUserAttachments('chat', message);
  const { attachments } = fileAccessFor('chat');
  const read = (file: string, extra = {}) => gate('Read', { file_path: file }, 'default', { attachments, ...extra }).decision;
  assert.equal(read(attached), 'allow');
  assert.equal(gate('Read', { file_path: attached }, 'default', { attachments }).auto, true, '不弹窗');
  assert.equal(read(path.join(folder, 'note.md')), 'allow');
  assert.equal(read(unsent), 'ask', '同目录的其他附件');
  assert.equal(gate('LS', { path: store }, 'default', { attachments }).decision, 'ask', '附件目录本身');
  assert.equal(gate('Write', { file_path: attached }, 'default', { attachments }).decision, 'ask');
  assert.equal(gate('Bash', { command: `cat "${attached}"` }, 'default', { attachments }).decision, 'ask', '命令可能写入，仍询问');
  assert.equal(read(attached, { attachments: fileAccessFor('another').attachments }), 'ask', '其他会话');
});
await test('把整个附件目录当作附件发送也不会放行其他文件', () => {
  for (const wide of [store, dataDirPath]) {
    assert.equal(gate('Read', { file_path: unsent }, 'default', { attachments: () => [wide] }).decision, 'ask', wide);
  }
});
await test('没有绑定工作目录时也能读取附件', () => {
  assert.equal(evaluateToolCall({ toolName: 'Read', input: { file_path: attached }, cwd: process.cwd(), mode: 'default',
    attachments: fileAccessFor('chat').attachments }).decision, 'allow');
});
await test('附件记录会保存，删除会话后清除', () => {
  const saved = () => JSON.parse(fs.readFileSync(path.join(dataDirPath, 'attachment-access.json'), 'utf8'));
  assert.deepEqual(saved().chat, [attached, folder]);
  rememberUserAttachments('gone', message);
  forgetUserAttachments('gone');
  assert.deepEqual(userAttachments('gone'), []);
  assert.equal(saved().gone, undefined);
  rememberUserAttachments('plain', '没有附件');
  assert.deepEqual(userAttachments('plain'), []);
});

// ============= 三个入口 =============

interface Entry {
  /** 发起一次工具调用。返回审批请求，或直接得到的结果。 */
  call(toolName: string, input: Record<string, unknown>): Promise<{ ask?: Ask; allowed?: boolean }>;
  answer(ask: Ask, decision: PermissionDecision): Promise<boolean>;
}
type Live = { mode?: PermissionMode };

function sdkEntry(session: string, live: Live): Entry {
  const queue = new AsyncQueue<AgentEvent>();
  const replies = new PendingReplies<PermissionDecision>();
  const events: AgentEvent[] = [];
  void (async () => { for await (const event of queue) events.push(event); })();
  const ctx = { sessionId: session, prompt: '', cwd, permissionMode: 'default', liveApproval: live, fileAccess: fileAccessFor(session) } as SendContext;
  const bridge = createCanUseToolBridge({ queue, replies, memory: { allow: new Set(), deny: new Set() }, ctx, sessionId: session,
    agentId: 'sdk-agent', options: SDK_PERMISSION_OPTIONS, expiresInMs: 5_000 });
  const running = new Map<string, Promise<{ behavior: string }>>();
  return {
    async call(toolName, input) {
      const before = events.length;
      const result = bridge(toolName, input);
      const first = await Promise.race([result, wait().then(wait).then(() => undefined)]);
      if (first) return { allowed: first.behavior === 'allow' };
      const ask = events.slice(before).find((event): event is Ask => event.type === 'permission_request')!;
      running.set(ask.requestId, result);
      return { ask };
    },
    async answer(ask, decision) {
      assert.ok(replies.settle(ask.requestId, decision));
      return (await running.get(ask.requestId)!).behavior === 'allow';
    },
  };
}

function acpEntry(session: string, live: Live): Entry {
  const definition = { ...AGENT_DEFS.find(def => def.descriptor.kind === 'acp')! };
  const adapter = new AcpAdapter(definition);
  const responses = new Map<unknown, string | undefined>();
  const events: AgentEvent[] = [];
  const queue = new AsyncQueue<AgentEvent>();
  void (async () => { for await (const event of queue) events.push(event); })();
  const internal = adapter as unknown as {
    rpc: unknown; streams: Map<string, unknown>; turnPermissions: Map<string, unknown>; handleServerRequest(message: unknown): void;
  };
  internal.rpc = { noteActivity() {}, respond(id: unknown, result: { outcome: { optionId?: string } }) { responses.set(id, result.outcome.optionId); } };
  internal.streams.set('native', queue);
  internal.turnPermissions.set('native', { sessionId: session, cwd, permissionMode: 'default', liveApproval: live,
    fileAccess: fileAccessFor(session), clabTools: false });
  const kinds: Record<string, string> = { Read: 'read', Write: 'edit', Bash: 'execute' };
  const rpcOf = new Map<string, number>();
  let next = 0;
  return {
    async call(toolName, input) {
      const id = ++next;
      const before = events.length;
      internal.handleServerRequest({ id, method: 'session/request_permission', params: { sessionId: 'native',
        toolCall: { toolCallId: 't' + id, title: toolName, kind: kinds[toolName], rawInput: input },
        options: [{ optionId: 'forever', kind: 'allow_always', name: '始终允许' }, { optionId: 'yes', kind: 'allow_once', name: '允许' },
          { optionId: 'no', kind: 'reject_once', name: '拒绝' }] } });
      await wait();
      if (responses.has(id)) return { allowed: responses.get(id) === 'yes' };
      const ask = events.slice(before).find((event): event is Ask => event.type === 'permission_request')!;
      rpcOf.set(ask.requestId, id);
      return { ask };
    },
    async answer(ask, decision) {
      assert.ok(adapter.resolvePermission(ask.requestId, decision));
      const picked = responses.get(rpcOf.get(ask.requestId));
      assert.notEqual(picked, 'forever', '不能替用户选择客户端的永久授权');
      return picked === 'yes';
    },
  };
}

// 假 CLI：从 stdin 读取 {"call": ...}，按真实协议发出 can_use_tool，再把答复写回日志。
const stub = path.join(root, 'stub.cjs');
fs.writeFileSync(stub, `
const fs = require('node:fs'), readline = require('node:readline');
const out = value => process.stdout.write(JSON.stringify(value) + '\\n');
if (process.argv.includes('--version')) { console.log('2.1.355 (Claude Code)'); process.exit(0); }
let seen = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.type === 'user') out({ type: 'system', subtype: 'init', session_id: 'stub' });
  if (message.type === 'control_response') fs.appendFileSync(process.env.STUB_ANSWERS, JSON.stringify(message.response) + '\\n');
});
setInterval(() => {
  const calls = fs.existsSync(process.env.STUB_CALLS) ? fs.readFileSync(process.env.STUB_CALLS, 'utf8').split('\\n').filter(Boolean) : [];
  for (; seen < calls.length; seen++) {
    const call = JSON.parse(calls[seen]);
    if (call.end) { out({ type: 'result', subtype: 'success', is_error: false, result: '' }); process.exit(0); }
    out({ type: 'control_request', request_id: 'r' + seen, request: { subtype: 'can_use_tool', tool_name: call.toolName, input: call.input } });
  }
}, 5);
`);

function cliEntry(session: string, live: Live): Entry & { end(): Promise<void> } {
  const calls = path.join(root, session + '-calls.jsonl');
  const answers = path.join(root, session + '-answers.jsonl');
  process.env.STUB_CALLS = calls;
  process.env.STUB_ANSWERS = answers;
  const claude = AGENT_DEFS.find(def => def.descriptor.id === 'claude')!;
  const adapter = new CliAdapter({ ...claude, cli: { ...claude.cli!, bin: process.execPath,
    buildArgs: (prompt, ctx) => [stub, ...claude.cli!.buildArgs(prompt, ctx)] } });
  const events: AgentEvent[] = [];
  const done = (async () => {
    for await (const event of adapter.send({ sessionId: session, prompt: 'go', cwd, permissionMode: 'default', liveApproval: live,
      fileAccess: fileAccessFor(session) } as SendContext)) events.push(event);
  })();
  let next = 0;
  const reply = (id: number) => {
    const line = fs.existsSync(answers) && fs.readFileSync(answers, 'utf8').split('\n').filter(Boolean)
      .map(text => JSON.parse(text)).find(item => item.request_id === 'r' + id);
    return line ? line.response.behavior === 'allow' : undefined;
  };
  const until = async <T>(read: () => T | undefined): Promise<T> => {
    for (let i = 0; i < 1_000; i++) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('假 CLI 没有响应：' + JSON.stringify(events));
  };
  const idOf = new Map<string, number>();
  return {
    async call(toolName, input) {
      const id = next++;
      const before = events.length;
      fs.appendFileSync(calls, JSON.stringify({ toolName, input }) + '\n');
      return until(() => {
        const ask = events.slice(before).find((event): event is Ask => event.type === 'permission_request');
        if (ask) { idOf.set(ask.requestId, id); return { ask }; }
        const allowed = reply(id);
        return allowed === undefined ? undefined : { allowed };
      });
    },
    async answer(ask, decision) {
      assert.ok(adapter.resolvePermission(ask.requestId, decision));
      return until(() => reply(idOf.get(ask.requestId)!));
    },
    async end() {
      fs.appendFileSync(calls, JSON.stringify({ end: true }) + '\n');
      await done;
    },
  };
}

const once: PermissionDecision = { behavior: 'allow', optionId: 'allow_once' };
const always: PermissionDecision = { behavior: 'allow', optionId: 'allow_always' };
const reject: PermissionDecision = { behavior: 'deny', optionId: 'reject_once', reasonCode: 'user_rejected' };

for (const [label, open] of [['SDK', sdkEntry], ['CLI', cliEntry], ['ACP', acpEntry]] as const) {
  console.log(`[5] ${label} 入口`);
  const session = 'entry-' + label;
  const live: Live = {};
  rememberUserAttachments(session, message);
  const entry = open(session, live);
  const { call, answer } = entry;
  const asks = async (toolName: string, input: Record<string, unknown>) => {
    const { ask, allowed } = await call(toolName, input);
    assert.ok(ask, `${toolName} ${JSON.stringify(input)} 应询问，实际直接${allowed ? '放行' : '拒绝'}`);
    return ask;
  };
  const passes = async (toolName: string, input: Record<string, unknown>, expected = true) => {
    const { ask, allowed } = await call(toolName, input);
    assert.ok(!ask, `${toolName} ${JSON.stringify(input)} 不应询问`);
    assert.equal(allowed, expected);
  };

  await test('附件直接可读，同目录的其他附件要询问', async () => {
    await passes('Read', { file_path: attached });
    await answer(await asks('Read', { file_path: unsent }), reject);
  });
  await test('目录外弹出三个选项，允许一次只对这一次有效', async () => {
    const ask = await asks('Read', { file_path: outside });
    assert.equal(ask.gate, 'outside');
    assert.deepEqual(ask.options?.map(option => option.label), ['拒绝', '允许一次', '本会话允许']);
    assert.equal(await answer(ask, once), true);
    assert.equal(await answer(await asks('Read', { file_path: outside }), reject), false);
  });
  await test('本会话允许只覆盖同一目录的同类操作', async () => {
    assert.equal(await answer(await asks('Read', { file_path: outside }), always), true);
    await passes('Read', { file_path: sibling });
    for (const [tool, input] of [['Read', { file_path: nested }], ['Read', { file_path: elsewhere }], ['Write', { file_path: outside }]] as const) {
      await answer(await asks(tool, input), reject);
    }
  });
  await test('命令的本会话允许只覆盖同一条命令', async () => {
    const command = `cat "${outside}"`;
    await answer(await asks('Bash', { command }), always);
    await passes('Bash', { command });
    await answer(await asks('Bash', { command: command + ' | head' }), reject);
  });
  await test('凭据文件每次确认，永久授权和本会话允许都不能跳过', async () => {
    addGrant({ SDK: 'sdk-agent', CLI: 'claude', ACP: AGENT_DEFS.find(def => def.descriptor.kind === 'acp')!.descriptor.id }[label], 'Read');
    for (let i = 0; i < 2; i++) {
      const ask = await asks('Read', { file_path: secret });
      assert.equal(ask.gate, 'credential');
      assert.deepEqual(ask.options?.map(option => option.label), ['拒绝', '允许一次']);
      assert.equal(await answer(ask, i ? always : once), true);
    }
    await answer(await asks('Read', { file_path: secret }), reject);
    await answer(await asks('Read', { file_path: elsewhere }), reject);
  });
  await test('切到完全访问后，本轮下一次调用立即放行', async () => {
    live.mode = 'bypassPermissions';
    clearFileGrants(session);
    for (const file of [elsewhere, token, secret]) await passes('Read', { file_path: file });
    await passes('Write', { file_path: elsewhere });
    await passes('Bash', { command: 'rm -rf ' + slash(root) }, false);
  });
  await test('切到只读后立即禁止写入，切回默认后之前的允许已失效', async () => {
    live.mode = 'plan';
    clearFileGrants(session);
    await passes('Write', { file_path: inside }, false);
    live.mode = 'default';
    clearFileGrants(session);
    await answer(await asks('Read', { file_path: sibling }), reject);
  });
  await test('切换权限前弹出的审批，迟到的「本会话允许」不影响新权限', async () => {
    const late = await asks('Read', { file_path: outside });
    live.mode = 'acceptEdits';
    clearFileGrants(session);
    assert.equal(await answer(late, always), true);
    await answer(await asks('Read', { file_path: sibling }), reject);
  });
  if ('end' in entry) await (entry as ReturnType<typeof cliEntry>).end();
}

console.log('[6] 审批记录与客户端启动');
await test('审批带上文件范围标记，服务端据此拒绝永久授权', () => {
  const projector = new RunProjector({ runId: 'run', sessionId: 's', messageId: 'm', agentId: 'claude' });
  const [event] = projector.push({ type: 'permission_request', requestId: 'gate-1', toolName: 'Read', input: {}, gate: 'outside' });
  assert.equal((event as { gate?: string }).gate, 'outside');
  assert.equal(peekPendingPermissionMeta('gate-1')?.gate, 'outside');
  assert.match(fs.readFileSync(new URL('../server/routes/chat.ts', import.meta.url), 'utf8'), /&& !meta\.gate\s*&& addGrant/);
});
await test('SDK 自行放行的读取先转为询问', () => {
  const ctx = { sessionId: 'hook', prompt: '', cwd, permissionMode: 'default', liveApproval: {} as Live } satisfies SendContext;
  assert.equal(needsHostApproval(ctx, 'Read', { file_path: secret }), true);
  assert.equal(needsHostApproval(ctx, 'Read', { file_path: outside }), true);
  assert.equal(needsHostApproval(ctx, 'Read', { file_path: inside }), false);
  ctx.liveApproval.mode = 'bypassPermissions';
  assert.equal(needsHostApproval(ctx, 'Read', { file_path: secret }), false);
});
await test('除只读外都由 Clab 逐次审批，运行中切换才能生效', () => {
  assert.deepEqual((['default', 'acceptEdits', 'bypassPermissions', 'plan'] as const).map(hostApprovedMode), ['default', 'default', 'default', 'plan']);
  const args = AGENT_DEFS.find(def => def.descriptor.id === 'claude')!.cli!.buildArgs('P', { sessionId: 's', prompt: 'P', inputFormat: 'stream-json' });
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), CLAUDE_CREDENTIAL_SETTINGS);
});

await test('界面能知道切换权限对正在执行的一轮是否有效', () => {
  const live = { mode: 'default' as const };
  const follows = (id: string, permissionMode: PermissionMode, extra = {}) => followsLiveMode(id, { liveApproval: live, permissionMode, ...extra });
  for (const id of ['claude', 'workbuddy', 'hermes', 'antigravity']) assert.equal(follows(id, 'default'), true, id);
  assert.equal(follows('codex', 'default'), false, 'Codex 使用原生沙箱');
  assert.equal(follows('claude', 'plan'), false, '以只读启动后不能在本轮放宽');
  assert.equal(follows('antigravity', 'acceptEdits'), false, 'Antigravity 原生自动编辑');
  assert.equal(follows('claude', 'default', { liveApproval: undefined }), false, '后台任务保留原权限');

  runHub.create('run-ui');
  const projector = new RunProjector({ runId: 'run-ui', sessionId: 'ui', messageId: 'm', agentId: 'codex', permissionMode: 'plan', permissionScope: 'turn' });
  for (const event of projector.push({ type: 'init', sessionId: 'ui' })) runHub.publish(event);
  const run = runHub.activeRuns().find(item => item.runId === 'run-ui');
  assert.deepEqual([run?.permissionMode, run?.permissionScope], ['plan', 'turn']);
});

console.log('[7] Claude 模型清单');
await test('从启动握手读取模型和思考强度', () => {
  const reply = initializeReply(['不是 JSON', JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'p', response: { models: [
    { value: 'default', resolvedModel: 'claude-x-2', displayName: 'Default (recommended)', description: 'X 2 · 说明', supportsEffort: true, supportedEffortLevels: ['low', 'max', '未知'] },
    { value: 'x', resolvedModel: 'claude-x-2', displayName: 'X 2', supportsEffort: true, supportedEffortLevels: ['low'] },
    { value: 'old', displayName: 'Old', overflow: true }, { value: 'x', displayName: '重复' }, { displayName: '没有编号' }, null,
  ] } } })].join('\n'), 'p');
  const models = claudeModels(reply);
  assert.deepEqual(models.map(model => [model.modelId, model.name]), [['default', 'Default (X 2)'], ['x', 'X 2'], ['old', 'Old']]);
  assert.deepEqual(models[0].reasoning?.levels.map(level => level.value), ['low', 'max']);
  assert.equal(models[2].supportsReasoning, false);
  assert.equal(initializeReply('{}', 'p'), undefined);
  assert.deepEqual(claudeModels({}), []);
});

console.log(`结果：${passed}/${passed} 通过`);
