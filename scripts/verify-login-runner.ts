/**
 * P2 登录代管闸门（loginRunner，接入架构收敛方案）。
 *
 * 层次：
 *   [F] 服务端实跑 —— 自定义回声 CLI + 假登录命令（node）：
 *       登录进程退出 → 自动检查本机连接；
 *       def.login 缺失 → startLogin 拒绝（没有按钮好过有假按钮）
 *   [S] 源码契约 —— opencode 已核实登录命令（含溯源字段）、退出自动复检接线、
 *       端点存在、不经 shell（spawn shell:false）
 *   [P] 反向探针 —— 复检闭环被拆 / 无 login 也能拉起，必须变红
 *
 * 运行：npx tsx scripts/verify-login-runner.ts [--probe=no-closure|no-guard]
 */

import './lib/temp-data-dir.js';
import { signInStep } from '../src/agentSignIn.js';
import { loadAgentProxySettings, saveAgentProxySettings } from '../server/agents/agentNetwork.js';

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const probe = (() => {
  const eq = process.argv.find(a => a.startsWith('--probe='));
  if (eq) return eq.slice('--probe='.length);
  const i = process.argv.indexOf('--probe');
  return i >= 0 ? process.argv[i + 1] : null;
})();

let pass = 0;
let fail = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    pass += 1;
    if (!probe) console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  ✗ ${name}: ${(e as Error).message.split('\n')[0]}`);
  }
}
async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    pass += 1;
    if (!probe) console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  ✗ ${name}: ${(e as Error).message.split('\n')[0]}`);
  }
}

const sourceCache = new Map<string, string>();
function repoSource(rel: string, mutate?: (src: string) => string): string {
  const key = mutate ? `${rel}::probe` : rel;
  if (!sourceCache.has(key)) {
    let src = fs.readFileSync(path.join(import.meta.dirname, '..', rel), 'utf8');
    if (mutate) src = mutate(src);
    sourceCache.set(key, src);
  }
  return sourceCache.get(key)!;
}

const MUTATIONS: Record<string, { file: string; apply: (src: string) => string }> = {
  // 坏形态①：登录退出后不再自动复检——闭环断裂，名册不会自己点亮
  'no-closure': {
    file: 'server/agents/loginRunner.ts',
    apply: src => src.replace('void registry.probeOne(agentId, true)', 'void Promise.resolve()'),
  },
  // 坏形态②：没有 login 表也能拉起——等于对没核实过的 Agent 画假按钮
  'no-guard': {
    file: 'server/agents/loginRunner.ts',
    apply: src => src.replace('if (!def?.login) {', 'if (false) {'),
  },
};

function contracts(mutate?: (src: string, file: string) => string): void {
  const S = (rel: string) => repoSource(rel, mutate ? (src) => mutate(src, rel) : undefined);
  check('登录引导只呈现当前操作，浏览器地址必须来自对应服务商', () => {
    const menu = 'Choose provider\n│ ● Account A\n│ ○ Account B';
    assert.equal(signInStep('opencode', menu, false).choice, 'Account A');
    assert.equal(signInStep('opencode', menu + '\nEnter API key:', false).kind, 'secret');
    assert.equal(signInStep('pi', '', false).kind, 'provider');
    assert.equal(signInStep('claude', 'Continue? [y/n]', false).yesNo, true);
    assert.equal(signInStep('codex', 'https://auth.openai.com.example.org/', false).url, undefined);
    assert.equal(signInStep('codex', 'https://user@auth.openai.com/', false).url, undefined);
    const code = signInStep('antigravity', 'https://accounts.google.com/login\nPaste authorization code:', false);
    assert.equal(code.kind, 'code');
    assert.equal(code.url, 'https://accounts.google.com/login');
  });

  check('opencode 的登录命令已核实（command + 溯源字段齐全）', () => {
    const src = S('server/agents/definitions.ts');
    assert.match(src, /command: 'opencode',\s+args: \['auth', 'login'\],/, 'opencode login 命令缺失');
    assert.ok(src.includes("checkedFrom: '本机 opencode auth login --help"), '缺溯源（checkedFrom）');
  });

  check('Antigravity 使用官方 ACP 登录命令', () => {
    assert.match(S('server/agents/definitions.ts'), /command: 'agy',\s+args: \['acp', '--login'\],/);
    assert.match(S('server/agents/loginRunner.ts'), /managedComponent \? resolveAcpBin\(def\)/);
  });

  if (!probe || probe === 'no-closure') {
    check('登录退出后自动检查本机连接', () => {
      const src = S('server/agents/loginRunner.ts');
      assert.match(src, /void registry\.probeOne\(agentId, true\)/, '退出后需使用新凭据检查连接');
      assert.doesNotMatch(src, /runCanary\(/, '登录完成后不需要再发测试消息');
    });
  }

  if (!probe || probe === 'no-guard') {
    check('def.login 缺失时 startLogin 必须拒绝', () => {
      assert.match(S('server/agents/loginRunner.ts'), /if \(!def\?\.login\) \{/, '缺少 login 表守卫');
    });
    check('登录进程不经 shell（spawn shell:false）', () => {
      assert.match(S('server/agents/loginRunner.ts'), /shell:\s*false/);
    });
    check('三个端点齐备（start / state / stop）', () => {
      // F0-02②：登录代管端点已迁 server/routes/agent-roster.ts，接线判据跟着搬。
      const idx = S('server/index.ts');
      const roster = S('server/routes/agent-roster.ts');
      assert.ok(roster.includes('/api/agents/login-terminal/start'), '缺 start');
      assert.ok(roster.includes('/api/agents/login-terminal/state'), '缺 state');
      assert.ok(roster.includes('/api/agents/login-terminal/stop'), '缺 stop');
      assert.ok(idx.includes('registerAgentRosterRoutes('), '名册路由接线缺失');
    });
  }
}

async function serverRoundTrip(): Promise<void> {
  if (probe) return;
  console.log('\n[F] 服务端实跑（临时 data 目录 + 假登录命令）');

  const { registry } = await import('../server/agents/registry.js');
  const { findDef, registerCustomDefs } = await import('../server/agents/definitions.js');
  const { customCliSpecToDefinition } = await import('../server/agents/customCliAgents.js');
  const { startLogin, getLoginState, stopLogin, writeLogin } = await import('../server/agents/loginRunner.js');
  const node = process.execPath;

  // 假登录命令与 CLI 各用一个 node 进程。
  const spec = {
    id: 'customcli-lr',
    name: '登录测试',
    command: node,
    args: ['-e', 'console.log(JSON.stringify({type:"text",content:"pong"}))'],
    stdin: false,
    protocol: 'jsonl' as const,
    capabilities: ['chat' as const],
    createdAt: 0,
  };
  const def = customCliSpecToDefinition(spec);
  // 给定义挂上「已核实的登录命令」（真实场景：定义表逐家填写）
  (def as { login: unknown }).login = {
    command: node,
    args: ['-e', 'console.log("login flow start"); setTimeout(() => process.exit(0), 400)'],
    checkedAt: '2026-11-14',
    checkedFrom: '闸门假命令',
  };
  registerCustomDefs([def]);
  registry.registerCustom(def);
  await registry.probeOne(spec.id, true);

  const waitState = async (pred: (s: ReturnType<typeof getLoginState>) => boolean, ms: number) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const st = getLoginState();
      if (pred(st)) return st;
      if (Date.now() > deadline) return st;
      await new Promise(r => setTimeout(r, 120));
    }
  };

  await checkAsync('login：def.login 缺失 → 拒绝（不画假按钮的守卫）', async () => {
    // 未注册 login 的 Agent：用一个真实存在但没 login 的条目（workbuddy 走 SDK 流，不在此测）
    const r = startLogin('customcli-nologin-ghost');
    assert.ok('error' in r, '应拒绝');
  });

  await checkAsync('login：登录完成后刷新本机状态', async () => {
    const previous = registry.get(spec.id)?.status.probedAt;
    const r = startLogin(spec.id);
    assert.ok('started' in r && r.started, `应启动：${JSON.stringify(r)}`);
    const st = await waitState(s => !s.running && !s.rechecking && s.exitCode === 0, 8000);
    assert.equal(st.exitCode, 0, `登录进程应正常退出，实际 ${st.exitCode}`);
    assert.equal(st.connectionVerified, true, '终端登录也要把复检结果交给公共弹窗');
    assert.doesNotMatch(st.output, /正在自动复检/, '检测结束后终端里不能留下等待提示');
    const info = registry.get(spec.id);
    assert.equal(info?.status.availability, 'ready');
    assert.notEqual(info?.status.probedAt, previous);
    assert.equal(info?.status.lastCanary, undefined);
    stopLogin();
  });

  await checkAsync('login：幂等——同 Agent 再点一次不重复拉起', async () => {
    const r = startLogin(spec.id);
    // 上一个会话已结束，这里会新开一个；立刻再点同一个 → started:false
    const r2 = startLogin(spec.id, 'active');
    assert.ok('started' in r2 && r2.started === false, '同一 Agent 运行中再点应幂等');
    assert.equal(writeLogin('text', spec.id, 'old'), false);
    assert.equal(writeLogin('text', 'other', 'active'), false);
    assert.equal(writeLogin('first\nsecond', spec.id, 'active'), false);
    assert.equal(writeLogin('', spec.id, 'active', 'provider'), false);
    stopLogin(spec.id, 'old');
    assert.equal(getLoginState().running, true, '旧弹窗关闭不影响新登录');
    assert.equal(writeLogin('choice', spec.id, 'active'), true);
    // 短命令会自行退出。等待它完成复检，避免 Windows 收尾进程与下一条用例争用终端。
    await waitState(s => !s.running && !s.rechecking, 8000);
  });

  await checkAsync('浏览器登录：ACP 授权完成后复检，并在复检完成前保持等待状态', async () => {
    const stopped = await waitState(s => !s.running && !s.rechecking, 12_000);
    assert.ok(!stopped.running && !stopped.rechecking);
    const previous = registry.get(spec.id)?.status.probedAt;
    const rpcScript = `
      const assert = require('node:assert/strict');
      const {createInterface} = require('node:readline');
      createInterface({input:process.stdin}).on('line', line => {
        const request = JSON.parse(line);
        const reply = result => console.log(JSON.stringify({jsonrpc:'2.0',id:request.id,result}));
        if (request.method === 'initialize') {
          reply({authMethods:[{id:'oauth-personal'}]});
        } else if (request.method === 'authenticate') {
          assert.equal(request.params.methodId, 'oauth-personal');
          assert.equal(process.env.NO_BROWSER, undefined);
          reply(null);
        }
      });
    `;
    def.login = {
      command: node, args: ['-e', rpcScript], acpMethodId: 'oauth-personal',
      checkedAt: '2026-11-28', checkedFrom: 'ACP 授权测试',
    };
    const started = startLogin(spec.id);
    assert.ok('started' in started && started.started && !started.pty);
    stopLogin('different-agent');
    const done = await waitState(s => !s.running && !s.rechecking, 15_000);
    assert.equal(done.exitCode, 0);
    assert.equal(done.rechecking, false);
    const checked = registry.get(spec.id)?.status;
    assert.equal(checked?.availability, 'ready');
    assert.notEqual(checked?.probedAt, previous, '完成授权后刷新名册');
    assert.equal(checked?.lastCanary, undefined);
  });

  await checkAsync('Muse：核对授权域名和显示码，分段提示触发浏览器启动，退出清除代码', async () => {
    const muse = findDef('muse-code')!;
    const original = muse.login!;
    const previous = loadAgentProxySettings('muse-code');
    assert.deepEqual(original.args, ['login']);
    const fixture = (host: string, code: string) => {
      // The Windows PTY puts a cursor-position escape (not a newline) after the code.
      const prompt = 'Open this page to sign in:\r\nhttps://' + host +
        '/oauth/device/?code=TEST-CODE\r\nconfirm this code matches:\r\n  ' + code + '\x1b[6;1H';
      muse.login = { ...original, command: node, args: ['-e',
        'if(process.env.HTTPS_PROXY!=="http://127.0.0.1:17322"||!process.env.NO_PROXY?.includes("localhost"))process.exit(44);' +
        'process.stdout.write(' + JSON.stringify(prompt) + ');' +
        'setTimeout(()=>process.stdout.write("Press Enter to open it in your browser:"),80);' +
        'process.stdin.once("data",()=>setTimeout(()=>process.exit(42),400));' +
        'setTimeout(()=>process.exit(43),1600);',
      ] };
      startLogin('muse-code');
    };
    try {
      saveAgentProxySettings('muse-code', { mode: 'custom', address: 'http://127.0.0.1:17322', bypass: '' });
      fixture('auth.meta.com', 'TEST-CODE');
      const waiting = await waitState(s => !!s.verificationCode, 4000);
      assert.equal(waiting.verificationCode, 'TEST-CODE');
      assert.equal(waiting.browserAuthUrl, 'https://auth.meta.com/oauth/device/?code=TEST-CODE');
      assert.equal(waiting.output, '');
      const opened = await waitState(s => !s.running, 4000);
      assert.equal(opened.exitCode, 42);
      assert.equal(opened.verificationCode, undefined);
      assert.equal(opened.browserAuthUrl, undefined);
      for (const [domain, code] of [['wrong.invalid', 'TEST-CODE'], ['auth.meta.com', 'DIFF-CODE']]) {
        fixture(domain, code);
        const rejected = await waitState(s => !s.running || !!s.verificationCode, 4000);
        assert.equal(rejected.exitCode, 43);
        assert.equal(rejected.verificationCode, undefined);
        assert.equal(rejected.browserAuthUrl, undefined);
      }
    } finally {
      stopLogin('muse-code');
      saveAgentProxySettings('muse-code', previous);
      muse.login = original;
    }
  });

  await checkAsync('Qoder：复用已确认登录，只在缺少授权时打开官方页面', async () => {
    const qoder = findDef('qoder')!;
    const originalLogin = qoder.login!;
    const originalGet = registry.get.bind(registry);
    const originalProbe = registry.probeOne.bind(registry);
    const agent = originalGet('qoder')!;
    let signedIn = true;
    let modelsVerified = true;
    const info = () => ({
      ...agent,
      status: {
        ...agent.status,
        binaryPath: node,
        availability: signedIn ? 'ready' as const : 'needs-auth' as const,
        credentialVerified: signedIn && modelsVerified ? true as const : undefined,
      },
    });
    registry.get = id => id === 'qoder' ? info() : originalGet(id);
    registry.probeOne = async (id, force) => id === 'qoder' ? info() : originalProbe(id, force);
    qoder.login = {
      ...originalLogin,
      args: ['-e', 'console.log("  https://qoder.com/device/selectAccounts?state=fixture"); setTimeout(() => process.exit(), 800)'],
    };
    try {
      startLogin('qoder', 'existing');
      const existing = await waitState(s => !s.running, 3000);
      assert.equal(existing.connectionVerified, true);
      assert.equal(existing.browserAuthUrl, undefined);

      signedIn = false;
      startLogin('qoder', 'new');
      stopLogin('qoder', 'existing');
      const waiting = await waitState(s => Boolean(s.browserAuthUrl), 3000);
      assert.equal(waiting.running, true, '旧弹窗的取消请求不能结束当前授权');
      assert.equal(waiting.browserAuthUrl, 'https://qoder.com/device/selectAccounts?state=fixture');
      assert.equal(waiting.output, '', '授权地址不能出现在通用终端输出里');
      signedIn = true;
      modelsVerified = false;
      const authorized = await waitState(s => !s.running && !s.rechecking, 5000);
      assert.equal(authorized.connectionVerified, true, '官方登录成功，名册变为可用后弹窗应同步');
      assert.equal(authorized.browserAuthUrl, undefined);

      startLogin('qoder', 'reuse');
      const reused = await waitState(s => !s.running, 3000);
      assert.equal(reused.connectionVerified, true, '模型列表未返回时，仍可复用已保存的登录');
      assert.equal(reused.browserAuthUrl, undefined);
    } finally {
      stopLogin('qoder');
      registry.get = originalGet;
      registry.probeOne = originalProbe;
      qoder.login = originalLogin;
    }
  });

  // 清理
  const { deleteCustomCliSpec } = await import('../server/agents/customCliAgents.js');
  void deleteCustomCliSpec(spec.id);
  registry.unregisterCustom(spec.id);
}

async function run(): Promise<void> {
  console.log(probe ? `P2 登录代管闸门（探针模式：${probe}）` : 'P2 登录代管闸门');
  const mutation = probe ? MUTATIONS[probe] : undefined;
  if (probe && !mutation) {
    console.error(`未知探针：${probe}（可用：${Object.keys(MUTATIONS).join(' / ')}）`);
    process.exit(2);
  }
  contracts(mutation ? (src, file) => (file === mutation.file ? mutation.apply(src) : src) : undefined);
  await serverRoundTrip();
  console.log(`\n═══ 结果：${pass} 通过 / ${fail} 失败 ═══`);
  if (probe) {
    if (fail === 0) {
      console.error(`探针失败：变异（${probe}）后闸门仍然全绿——探针无效`);
      process.exit(1);
    }
    console.log(`探针有效：变异后 ${fail} 条变红（按预期）`);
    process.exit(0);
  }
  if (fail > 0) process.exit(1);
  // node-pty 的 ConPTY agent 会挂住事件循环（本环境实测）——闸门收尾必须显式退出
  process.exit(0);
}

void run();
