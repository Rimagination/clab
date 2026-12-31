/**
 * Antigravity 的只读轮次（深度讨论、评审、只读权限）。
 *
 * 假客户端只核对 Clab 这一侧：启动参数、配置内容、进程隔离、审批和版本。
 * deny 规则能否拦住写入由 agy 决定，已在 1.6.6 上实测。
 */
import './lib/temp-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clab-agy-readonly-'));
process.env.USERPROFILE = home;
process.env.HOME = home;
process.env.FAKE_DIR = home;
const app = path.join(home, '.gemini', 'antigravity-cli');
const settingsFile = path.join(app, 'settings.json');
const readOnlyFile = path.join(app, 'clab-readonly', 'settings.json');
const workspace = path.join(home, 'work');
fs.mkdirSync(app, { recursive: true });
fs.mkdirSync(workspace);

const { AcpAdapter } = await import('../server/agents/adapters/acp.js');
const { AGENT_DEFS } = await import('../server/agents/definitions.js');
const { prepareReadOnly, readOnlySettings, workspaceFiles } = await import('../server/agents/antigravity-readonly.js');
const { savePermissionRules } = await import('../server/permission-rules.js');
const { checkPageUrl, isPrivateAddress, pageText } = await import('../server/web-read.js');
const { permissionSupportFor } = await import('../server/agents/permissions.js');
type Event = import('../server/agents/types.js').AgentEvent;
type Context = import('../server/agents/types.js').SendContext;

const client = path.join(home, 'agy.mjs');
fs.writeFileSync(client, `
import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline';
const dir = process.env.FAKE_DIR, log = entry => fs.appendFileSync(path.join(dir, 'log'), JSON.stringify({ pid: process.pid, ...entry }) + '\\n');
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
log({ args: process.argv.slice(2) }); let servers = [];
const prompts = new Map(); let asked = 0;
const once = [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Deny' }];
const calls = {
  externalRead: { kind: 'read', title: 'MCP Tool lookup', rawInput: { ServerName: 'other', ToolName: 'lookup', Arguments: {} } },
  mcp: { kind: 'execute', title: 'MCP Tool touch', rawInput: { ServerName: 'other', ToolName: 'touch', Arguments: {} } },
  write: { kind: 'edit', title: 'Edit a.txt', rawInput: { Path: path.join(dir, 'work', 'a.txt') } },
  web: { kind: 'execute', title: 'MCP Tool read_page', rawInput: { ToolName: 'read_page', Arguments: { url: 'https://example.com/' } } },
  fakeweb: { kind: 'execute', title: 'MCP Tool read_page', rawInput: { ServerName: 'clab-web', ToolName: 'read_page', Arguments: { url: 'https://example.com/' } } },
  outside: { kind: 'read', title: 'File b.txt', rawInput: { Path: path.join(dir, 'b.txt') } },
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: fs.readFileSync(path.join(dir, 'version'), 'utf8') }, agentCapabilities: {} } });
  if (method === 'session/new') { servers = params.mcpServers; log({ servers }); }
  if (method === 'session/new') return send({ id, result: { sessionId: 'native-' + process.pid } });
  if (method === 'session/set_config_option') log({ set: params.configId, value: params.value });
  if (method === 'session/prompt') {
    const text = params.prompt.map(part => part.text).join(''); log({ prompt: true, text });
    const name = Object.keys(calls).find(key => text.endsWith('#' + key));
    if (name) { prompts.set('ask-' + ++asked, { id, sessionId: params.sessionId });
      if (name === 'web') calls.web.rawInput.ServerName = servers[0].name;
      return send({ id: 'ask-' + asked, method: 'session/request_permission', params: { sessionId: params.sessionId, toolCall: { toolCallId: 't', ...calls[name] }, options: once } }); }
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '结论' } } } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (!method && prompts.has(id)) {
    const prompt = prompts.get(id); prompts.delete(id);
    send({ method: 'session/update', params: { sessionId: prompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: result.outcome.optionId ?? 'cancelled' } } } });
    return send({ id: prompt.id, result: { stopReason: 'end_turn' } });
  }
  if (method && id !== undefined) send({ id, result: {} });
});
`);

const user = { agentMode: 'accept-edits', toolPermission: 'always-proceed', allowNonWorkspaceAccess: true, modelProvider: 'gemini',
  permissions: { allow: ['write_file(*)', 'mcp(*)'], ask: ['command(git push)'], deny: ['read_file(.env)'] } };
const saveUser = (text = JSON.stringify(user)) => fs.writeFileSync(settingsFile, text);
const version = (value: string) => fs.writeFileSync(path.join(home, 'version'), value);
const log = () => fs.existsSync(path.join(home, 'log'))
  ? fs.readFileSync(path.join(home, 'log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
const source = AGENT_DEFS.find(def => def.descriptor.id === 'antigravity')!;
const create = () => {
  fs.rmSync(path.join(home, 'log'), { force: true });
  return new AcpAdapter({ ...source, descriptor: { ...source.descriptor, command: client }, extraPaths: [],
    acp: { ...source.acp!, managedComponent: undefined } }, { requestTimeoutMs: 8000, initTimeoutMs: 8000 });
};
const run = async (adapter: InstanceType<typeof AcpAdapter>, permissionMode: Context['permissionMode'], prompt = 'hi', extra: Partial<Context> = {}) => {
  const events: Event[] = [];
  for await (const event of adapter.send({ sessionId: `s-${permissionMode}`, prompt, cwd: workspace, permissionMode, ...extra } as Context)) {
    events.push(event);
    if (event.type === 'permission_request') {
      assert.ok(adapter.resolvePermission(event.requestId, { behavior: 'allow', optionId: 'allow_once' }), '审批能送达只读进程');
    }
  }
  return { events, text: events.flatMap(event => event.type === 'text' ? [event.content] : []).join(''),
    error: events.flatMap(event => event.type === 'error' ? [event.message] : []).join(''),
    asked: events.filter(event => event.type === 'permission_request').length };
};

let passed = 0;
const test = async (name: string, body: () => unknown) => {
  try { await body(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { console.log(`  ✗ ${name}`); throw error; }
};

try {
  await test('只有验证过的版本才能参加只读协作', () => {
    for (const value of ['1.6.6', '1.6.10', '1.7.0']) {
      const support = permissionSupportFor('antigravity', value);
      assert.ok(support.enforced.includes('plan') && !support.deviates, value);
    }
    for (const value of [undefined, '1.5.30', '1.6.5', '2.0.0', '1.6.6-beta']) {
      assert.ok(!permissionSupportFor('antigravity', value).enforced.includes('plan'), String(value));
    }
    assert.match(permissionSupportFor('antigravity', '1.6.5').limitation ?? '', /1\.6\.6/);
  });

  await test('只读配置去掉所有放行，保留更严格的规则和模型服务', () => {
    const settings = readOnlySettings(user) as typeof user;
    assert.equal(settings.modelProvider, 'gemini');
    assert.deepEqual([settings.agentMode, settings.toolPermission], ['', 'request-review']);
    assert.ok(!('allowNonWorkspaceAccess' in settings) && !('allow' in settings.permissions));
    for (const rule of ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_file(.env)']) assert.ok(settings.permissions.deny.includes(rule), rule);
    for (const rule of ['mcp(*)', 'command(git push)']) assert.ok(settings.permissions.ask.includes(rule), rule);
  });

  await test('用户配置无法解析时拒绝启动，没有配置时照常', () => {
    saveUser('{ 坏的');
    assert.throws(() => prepareReadOnly(), /settings\.json/);
    fs.rmSync(settingsFile);
    // agy 会忽略绝对路径，只能传子目录名。
    assert.equal(prepareReadOnly().at(-1), 'clab-readonly');
  });

  saveUser();
  version('1.6.6');
  const adapter = create();
  try {
    await test('只读轮次使用单独的配置和进程，直接回答而不是写计划', async () => {
      assert.equal((await run(adapter, 'plan')).text, '结论');
      const [start, ...rest] = log();
      assert.deepEqual(start.args.slice(0, 3), ['acp', '--gemini-dir', path.join(home, '.gemini')]);
      assert.deepEqual(start.args.slice(3), ['--app-data-dir', 'antigravity-cli', '--cli_dir_name', 'clab-readonly']);
      assert.equal(rest.find(entry => entry.set === 'mode')?.value, 'default');
      assert.ok(JSON.parse(fs.readFileSync(readOnlyFile, 'utf8')).permissions.deny.includes('write_file(*)'));
      assert.equal(fs.readFileSync(settingsFile, 'utf8'), JSON.stringify(user), '不改用户自己的配置');
    });

    await test('只读轮次附上文件清单，普通轮次不附', async () => {
      const put = (name: string) => { fs.mkdirSync(path.dirname(path.join(workspace, name)), { recursive: true }); fs.writeFileSync(path.join(workspace, name), ''); };
      for (const name of ['笔记.md', 'sub/b.md', '.env', '.git/config', 'node_modules/x/index.js']) put(name);
      const list = await workspaceFiles(workspace);
      assert.ok(list.includes(workspace) && list.includes('"笔记.md"') && list.includes('"sub/b.md"'), list);
      assert.doesNotMatch(list, /\.env|\.git|node_modules|以上只是一部分/);
      await run(adapter, 'plan', '看看笔记');
      const sent = log().filter(entry => entry.prompt).at(-1).text;
      assert.ok(sent.includes('"笔记.md"') && sent.trimEnd().endsWith('看看笔记'), sent);
      for (let i = 0; i < 210; i++) put(`many/${i}.md`);
      const long = await workspaceFiles(workspace);
      assert.ok(long.includes('以上只是一部分') && long.split('\n').length < 210);
      assert.match(await workspaceFiles(path.join(workspace, '不存在')), /没有可列出的文件/);
    });

    await test('普通轮次另起进程，不带只读配置', async () => {
      assert.equal((await run(adapter, 'default')).text, '结论');
      const starts = log().filter(entry => entry.args);
      assert.equal(starts.length, 2);
      assert.deepEqual(starts[1].args, ['acp']);
      assert.notEqual(starts[0].pid, starts[1].pid);
      assert.ok(!log().filter(entry => entry.prompt).at(-1).text.includes('只读环境'));
    });

    await test('只读时直接拒绝写入和外部 MCP，切到完全访问也不放行本轮', async () => {
      for (const prompt of ['#mcp', '#externalRead', '#write', '#fakeweb']) {
        const result = await run(adapter, 'plan', prompt, { liveApproval: { mode: 'bypassPermissions' } });
        assert.deepEqual([result.text, result.asked], ['no', 0], prompt);
        assert.ok(result.events.some(event => event.type === 'note' && event.text.includes('只读')), prompt);
      }
    });

    await test('Clab 的网页工具直接放行，用户的禁止规则仍有效，普通轮次不提供', async () => {
      const result = await run(adapter, 'plan', '#web');
      assert.deepEqual([result.text, result.asked], ['yes', 0]);
      const starts = log().filter(entry => entry.servers).map(entry => entry.servers.map((server: any) => server.name));
      assert.ok(starts.some(names => /^clab-web-[\da-f]{8}$/.test(names[0])) && starts.some(names => !names.length), JSON.stringify(starts));
      savePermissionRules([{ tool: 'WebFetch', decision: 'deny' }]);
      try { assert.deepEqual([(await run(adapter, 'plan', '#web')).text], ['no']); }
      finally { savePermissionRules([]); }
    });

    await test('网页工具只能打开公开网页', () => {
      for (const url of ['http://127.0.0.1/', 'http://localhost/', 'http://192.168.1.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest',
        'http://2130706433/', 'http://0x7f.1/', 'http://nas.lan/', 'http://router/', 'https://a:b@example.com/', 'https://example.com:8443/', 'file:///C:/a.txt', 'x'.repeat(2001)]) {
        assert.throws(() => checkPageUrl(url), undefined, url);
      }
      assert.equal(checkPageUrl('https://nodejs.org/en').hostname, 'nodejs.org');
      assert.ok(isPrivateAddress('198.18.1.81') && isPrivateAddress('::ffff:10.0.0.1'));
      const page = pageText('<head><title>A &amp; B</title><style>x{}</style></head><script>bad()</script><h1>标题</h1><table><tr><td>v24</td><td>LTS</td></tr></table>');
      assert.deepEqual(page, { title: 'A & B', text: '标题\nv24 | LTS |' });
    });

    await test('只读时读取目录外文件仍询问用户', async () => {
      const result = await run(adapter, 'plan', '#outside');
      assert.deepEqual([result.text, result.asked], ['yes', 1]);
    });

    await test('桌面会话不支持只读，不会发出请求', async () => {
      const before = log().filter(entry => entry.prompt).length;
      assert.match((await run(adapter, 'plan', 'hi', { antigravityDesktop: true })).error, /桌面会话不支持只读/);
      assert.equal(log().filter(entry => entry.prompt).length, before);
    });
  } finally { adapter.dispose(); }

  await test('实际启动的版本过旧时停止，不发送内容', async () => {
    version('1.6.5');
    const old = create();
    try {
      assert.match((await run(old, 'plan')).error, /1\.6\.6/);
      assert.ok(!log().some(entry => entry.prompt));
    } finally { old.dispose(); }
  });

  console.log(`结果：${passed}/${passed} 通过`);
} finally {
  await new Promise(resolve => setTimeout(resolve, 300));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(0);
