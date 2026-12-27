// Use Node itself as an offline, executable fixture. No vendor package or global installation.
import './lib/temp-data-dir.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createInstallScan, findAgentExecutable, findClaudeDesktop, findExecutable, findOpenCodeCli, findOpenCodeDesktop, resolveAnyLaunchTarget } from '../server/agents/probe.js';
import { configStamp, discoveryFiles } from '../server/agents/agentDiscovery.js';
import { claudeStdioMode } from '../server/agents/adapters/claude-control.js';
import { AGENT_DEFS, findDef, RETIRED_AGENT_IDS } from '../server/agents/definitions.js';
import { desktopInstallations } from '../server/agents/desktopInstallations.js';
import { createCodexBinaryResolver } from '../server/agents/adapters/codex-sdk.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { ACP_REGISTRY_URL, createAcpRegistry, resolveRegistryPlatformTarget } from '../server/agents/acpRegistry.js';
import { classifyFailure } from '../server/agents/recovery.js';
import { createRuntimeManager } from '../server/agents/managedRuntimes.js';
import { activeRuntime, activateRuntime, runtimeForCommand, runtimeRoot } from '../server/agents/runtimeFiles.js';
import { runtimeBusy, runtimeEvidence, runtimeSetup } from '../shared/agent-runtime.js';
import { privateRelease } from '../server/agents/privateReleases.js';
import { validRuntimeVersion } from '../server/agents/runtimeFiles.js';
import { agentEntryAction } from '../src/types.js';

assert.ok(validRuntimeVersion('deepseek-harness', '0.3.0-rc.5'));
assert.ok(!validRuntimeVersion('claude', '0.3.0-rc.5'));
assert.ok(!validRuntimeVersion('deepseek-harness', '0.3.0-rc.5/../../other'));
for (const id of ['clab-node', 'clab-uv', 'cursor', 'devin-cli', 'mimo-code']) {
  const release = privateRelease(id, 'windows-x86_64')!;
  const target = release.distribution.binary!['windows-x86_64']!;
  assert.match(target.archive, /^https:\/\//);
  assert.match(target.sha256!, /^[a-f0-9]{64}$/);
}
assert.equal(privateRelease('mimo-code', 'darwin-aarch64'), undefined);
assert.equal(privateRelease('other', 'windows-x86_64'), undefined);
for (const def of AGENT_DEFS) {
  if (def.descriptor.kind === 'http') {
    const agent = { ...def.descriptor, status: { availability: 'needs-auth', installed: true } };
    assert.equal(agentEntryAction(agent as Parameters<typeof agentEntryAction>[0]), 'key', def.descriptor.id);
  }
}

if (process.platform === 'win32') {
  const previous = Object.fromEntries([
    'PATH', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'PUBLIC', 'ProgramData',
    'ProgramFiles', 'ProgramFiles(x86)', 'SystemRoot', 'PNPM_HOME', 'NPM_CONFIG_PREFIX', 'PATHEXT',
    'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial',
  ].map(name => [name, process.env[name]]));
  try {
    const sandbox = path.join(runtimeRoot, 'discovery');
    for (const key of Object.keys(previous)) process.env[key] = path.join(sandbox, key);
    process.env.LOCALAPPDATA = sandbox;
    process.env.PATH = '';
    process.env.PATHEXT = '.EXE;.BAT';
    for (const [key, name] of [['PNPM_HOME', 'qwen'], ['NPM_CONFIG_PREFIX', 'pi']]) {
      const file = path.join(process.env[key]!, name + '.cmd');
      assert.equal(findAgentExecutable({}, name), null);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
      assert.equal(findAgentExecutable({}, name)?.toLowerCase(), file.toLowerCase());
      fs.unlinkSync(file);
      assert.equal(findAgentExecutable({}, name), null);
    }
    const qoder = path.join(process.env.USERPROFILE!, '.qoder', 'bin', 'qodercli.exe');
    const harness = path.join(sandbox, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
    const zcode = path.join(sandbox, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs');
    for (const file of [qoder, harness, zcode]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
    }
    assert.equal(findAgentExecutable(findDef('qoder')!, 'qodercli')?.toLowerCase(), qoder.toLowerCase());
    assert.equal(findAgentExecutable(findDef('deepseek-harness')!, 'DeepSeek Harness.exe'), harness);
    assert.equal(findAgentExecutable(findDef('zcode')!, 'zcode'), zcode);
    const codebuddy = findDef('codebuddy-code')!;
    const sdkOnly = path.join(sandbox, 'Programs', 'WorkBuddy', 'bin', 'codebuddy.exe');
    const cli = path.join(sandbox, 'Programs', 'codebuddy', 'bin', 'codebuddy.exe');
    const cbc = path.join(path.dirname(cli), 'cbc.exe');
    const cursor = path.join(sandbox, 'cursor-agent', 'agent.exe');
    for (const file of [sdkOnly, cursor, path.join(process.env.PNPM_HOME!, 'cbc.exe')]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
    }
    assert.equal(findAgentExecutable(codebuddy, 'codebuddy'), null, '不把 WorkBuddy 或其他同名 cbc 识别为独立 Agent');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cbc, '');
    assert.equal(findAgentExecutable(codebuddy, 'codebuddy')?.toLowerCase(), cbc.toLowerCase());
    fs.writeFileSync(cli, '');
    assert.equal(findAgentExecutable(codebuddy, 'codebuddy')?.toLowerCase(), cli.toLowerCase());
    assert.equal(findAgentExecutable(findDef('cursor')!, 'cursor-agent')?.toLowerCase(), cursor.toLowerCase());
    assert.equal(findAgentExecutable({ engineCandidates: ['package.json'] }, 'clab-missing-engine'), null);
    const desktop = path.join(sandbox, 'Programs', 'Antigravity', 'Antigravity.exe');
    fs.mkdirSync(path.dirname(desktop), {recursive:true});
    fs.writeFileSync(desktop, '');
    assert.equal(findExecutable('agy'), null);
    const binary = path.join(sandbox, 'Microsoft', 'WinGet', 'Packages',
      'Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe', 'agy.exe');
    fs.mkdirSync(path.dirname(binary), {recursive:true});
    fs.writeFileSync(binary, '');
    assert.equal(findExecutable('agy'), binary);
    fs.unlinkSync(binary);
    assert.equal(findExecutable('agy'), null);
    const custom = path.join(sandbox, 'Program Files', 'tools');
    fs.mkdirSync(custom, {recursive:true});
    fs.writeFileSync(path.join(custom, 'gemini.cmd'), '');
    process.env.PATH = '"' + custom + '"';
    assert.equal(findExecutable('gemini')?.toLowerCase(), path.join(custom, 'gemini.cmd').toLowerCase());
    process.env.PATH = '';
    assert.equal(findExecutable('gemini'), null);

    const makeFile = (file: string, data = Buffer.alloc(0)) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
      return file;
    };
    const desktopClaude = makeFile(path.join(sandbox,'Programs/Claude/Claude.exe'));
    const winAlias = makeFile(path.join(sandbox,'Microsoft/WindowsApps/Claude.exe'));
    process.env.PATH = [path.dirname(winAlias), path.dirname(desktopClaude)].join(';');
    assert.equal(await findClaudeDesktop(), desktopClaude);
    assert.equal(findAgentExecutable({}, 'claude'), null);
    assert.equal(await createInstallScan()(findDef('claude')!), false);
    const codeDir = path.join(sandbox, 'Claude-Data/claude-code/2.1.119');
    const desktopCode = makeFile(path.join(codeDir, 'claude.exe'), Buffer.from('MZ'));
    assert.equal(findAgentExecutable({}, 'claude'), null, 'ignore incomplete Desktop downloads');
    makeFile(path.join(codeDir, '.verified'));
    assert.equal(await createInstallScan()(findDef('claude')!), true);
    assert.equal(findAgentExecutable({}, 'claude'), desktopCode);
    const defaultCLI = makeFile(path.join(custom,'claude.cmd'));
    process.env.PATH += ';' + custom;
    assert.equal(findAgentExecutable({}, 'claude')?.toLowerCase(), defaultCLI.toLowerCase());
    process.env.PATH = '';
    fs.unlinkSync(desktopCode);
    assert.equal(claudeStdioMode('2.1.119'), 'default');
    assert.equal(claudeStdioMode('2.1.200'), 'manual');
    for (const lib of [path.join(process.env.APPDATA!, 'Python/Python312'), path.join(sandbox, 'Programs/Python/Python313/Lib')]) {
      const bundled = makeFile(path.join(lib, 'site-packages/claude_agent_sdk/_bundled/claude.exe'));
      assert.equal(findAgentExecutable({}, 'claude'), null, 'an empty SDK launcher is not Claude Code');
      fs.writeFileSync(bundled, 'MZ');
      assert.equal(findAgentExecutable({}, 'claude'), bundled, 'locate the Python Agent SDK native launcher without importing Python');
      fs.unlinkSync(bundled);
    }
    const staged = path.join(process.env.APPDATA!, 'ai.opencode.desktop', 'cli');
    makeFile(path.join(staged, 'not-a-version', 'opencode-cli.exe'));
    const installed = path.join(custom, 'OpenCode 自定义安装');
    const gui = makeFile(path.join(installed, 'opencode-desktop.exe'));
    makeFile(path.join(process.env.USERPROFILE!, 'Desktop', 'OpenCode.lnk'),
      Buffer.concat([Buffer.from([1]), Buffer.from(gui, 'utf16le')]));
    assert.equal(findOpenCodeDesktop(), gui);
    assert.equal(findOpenCodeCli(), null, '不能把桌面窗口当作 CLI');
    const old = makeFile(path.join(staged, '2.0.9', 'opencode-cli.exe'));
    const latest = makeFile(path.join(staged, '2.0.10-' + process.arch, 'opencode-cli.exe'));
    assert.equal(await createInstallScan()(findDef('opencode')!), true, '后台发现桌面应用刚释放的 CLI');
    makeFile(path.join(staged, process.arch === 'arm64' ? '3.0.0-x64' : '3.0.0-arm64', 'opencode-cli.exe'));
    assert.equal(findOpenCodeCli(), latest, '只采用同架构的最新可用版本');
    fs.unlinkSync(latest);
    assert.equal(findOpenCodeCli(), old);
    const sidecar = makeFile(path.join(installed, 'resources', 'opencode-cli.exe'));
    assert.equal(findOpenCodeCli(), sidecar, '从自定义桌面安装目录定位 CLI');
    const standalone = makeFile(path.join(custom, 'opencode.exe'));
    process.env.PATH = custom;
    assert.equal(findOpenCodeCli()?.toLowerCase(), standalone.toLowerCase(), '优先使用独立 CLI');
    process.env.PATH = '';
    const winget = makeFile(path.join(sandbox, 'Microsoft', 'WinGet', 'Packages',
      'SST.opencode_Microsoft.Winget.Source_8wekyb3d8bbwe', 'opencode.exe'));
    assert.equal(findOpenCodeCli(), winget, 'WinGet 链接尚未出现在 PATH 时也能识别');
    fs.unlinkSync(winget);
    const guiDir = path.join(sandbox, 'desktop only');
    for (const [id, folder, pkg, entry] of [
      ['gemini', 'gemini-cli', '@google/gemini-cli', 'bundle/gemini.js'],
      ['claude', 'claude-code', '@anthropic-ai/claude-agent-sdk', 'cli.js'],
    ] as const) {
      const dir = path.join(process.env.USERPROFILE!, '.zcode/agents', folder, 'node_modules', pkg);
      const script = makeFile(path.join(dir, entry), Buffer.from('console.log("fixture")'));
      assert.equal(findAgentExecutable({}, id), null, 'unidentified package is not a runtime');
      makeFile(path.join(dir, 'package.json'), Buffer.from(JSON.stringify({ name: pkg })));
      assert.equal(findAgentExecutable({}, id), script);
      assert.ok(await createInstallScan()(findDef(id)!));
    }
    makeFile(path.join(guiDir, 'resources/app.asar'));
    for (const name of ['codex', 'opencode', 'zcode', 'codebuddy', 'mimo', 'kimi', 'grok', 'copilot', 'deveco', 'muse', 'qwen', 'gemini', 'devin']) {
      makeFile(path.join(guiDir, name + '.exe'));
      process.env.PATH = guiDir;
      assert.equal(findExecutable(name), null, name + ' GUI must be skipped');
      const file = makeFile(path.join(sandbox, 'later', name + '.exe'));
      process.env.PATH += ';' + path.dirname(file);
      assert.equal(findExecutable(name)?.toLowerCase(), file.toLowerCase(), name + ' CLI later on PATH');
    }
    process.env.PATH = guiDir;
    assert.equal(findAgentExecutable(findDef('zcode')!, 'zcode'), zcode);
    assert.equal(findOpenCodeCli(), sidecar);
    const codex = makeFile(path.join(sandbox, 'Programs/Codex/resources/codex.exe'));
    assert.ok(await createInstallScan()(findDef('codex')!), '外部安装的 Codex 桌面运行组件也可自动发现');
    assert.equal((await createCodexBinaryResolver({ findBundled: () => null })())?.toLowerCase(), codex.toLowerCase());
    for (const [id, name] of [['cursor', 'Cursor'], ['mimo-code', 'Xiaomi MiMo'], ['qoder', 'Qoder'], ['qoder-cn', 'Qoder CN'],
      ['trae', 'Trae'], ['kimicli', 'Kimi'], ['codebuddy-code', 'CodeBuddy'], ['deveco', 'DevEco Studio'], ['minimax-code', 'MiniMax']]) {
      makeFile(path.join(sandbox, 'Programs', name, name + '.exe'));
      assert.ok(desktopInstallations(id!).length, id + ' desktop evidence');
    }
    makeFile(path.join(guiDir, 'agent.exe'));
    assert.equal(findAgentExecutable(findDef('cursor')!, 'cursor-agent')?.toLowerCase(), cursor.toLowerCase());
    const binDir = path.join(sandbox, 'agent binaries');
    process.env.PATH = binDir;
    const npm = makeFile(path.join(binDir, 'npm.CMD'), Buffer.from('SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"'));
    const node = makeFile(path.join(binDir, 'node.exe'));
    const script = makeFile(path.join(binDir, 'node_modules/npm/bin/npm-cli.js'));
    assert.deepEqual(resolveAnyLaunchTarget(npm), { command: node, prefixArgs: [script], displayPath: npm });
    const dsh = makeFile(path.join(binDir, 'dsh.exe'));
    const deepseek = findDef('deepseek-harness')!;
    assert.equal(findAgentExecutable(deepseek, deepseek.descriptor.command!)?.toLowerCase(), dsh.toLowerCase());
    assert.ok(await createInstallScan()(deepseek));
    fs.unlinkSync(dsh);
    for (const def of AGENT_DEFS) {
      const { id, kind, command } = def.descriptor;
      if (kind === 'http') {
        assert.deepEqual(discoveryFiles(def), [], id);
        assert.ok(def.http && !def.cli && !def.acp, id);
        continue;
      }
      if (!RETIRED_AGENT_IDS.includes(id)) {
        assert.ok(discoveryFiles(def).length, id + ' 需要声明登录或模型配置变更来源');
      }
      if (id === 'workbuddy') { assert.ok(def.sdk); continue; }
      if (id === 'mimo-desktop') {
        assert.equal(kind, 'mcp');
        assert.ok(!command && !def.cli, 'MiMo Desktop 不使用 MiMo Code 的 CLI');
        const before = configStamp(def);
        const gateway = makeFile(path.join(process.env.APPDATA!, 'Xiaomi MiMo/bin/mimo-agent-gateway.cmd'));
        assert.ok(discoveryFiles(def).includes(gateway));
        assert.notEqual(configStamp(def), before, '安装桌面网关后可自动发现');
        assert.ok(!discoveryFiles(findDef('mimo-code')!).includes(gateway));
        console.log('PASS Windows discovery', id);
        continue;
      }
      const bin = def.cli?.bin ?? command!;
      const cmd = Array.isArray(bin) ? bin[0]! : bin;
      const file = makeFile(path.join(binDir, /\.exe$/i.test(cmd) ? cmd : cmd + '.exe'), Buffer.from('MZ'));
      assert.equal(findAgentExecutable(def, bin, def.cli?.binExts)?.toLowerCase(), file.toLowerCase(), id);
      assert.ok(await createInstallScan()(def), 'new installation ' + id);
      console.log('PASS Windows discovery', id);
    }
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

assert.equal(classifyFailure('ACP 错误 -32000: log in to Muse before opening a session'), 'auth');
const id = 'muse-code';
const platform = resolveRegistryPlatformTarget(process.platform, process.arch, undefined)!;
const cmd = process.platform === 'win32' ? './muse.exe' : './muse';
const bytes = fs.readFileSync(process.execPath);
const hash = createHash('sha256').update(bytes).digest('hex');
const origin = 'https://lookaside.facebook.com/lookaside/muse/download/?channel=fixture';
let archive = origin;
let sha256 = hash;
let busy = false;
let probeOK = true;
let version = '1.0.0';
let downloads = 0;
const manager = createRuntimeManager({
  detect: async agent => agent === 'pi' || activeRuntime(agent) ? 'present' : agent === 'gemini' ? 'uncertain' : 'missing',
  busy: () => busy,
  probe: async agent => !!activeRuntime(agent) && probeOK,
  client: (signal, onDownload) => createAcpRegistry({
    dataDir: runtimeRoot, signal, onDownload,
    fetchImpl: async url => {
      if (url === ACP_REGISTRY_URL) {
        return Response.json({ version: '1.0.0', agents: [{ id, name: 'Muse', description: '', version,
          distribution: { binary: { [platform]: { cmd, archive, sha256 } } } }] });
      }
      assert.equal(url, origin);
      downloads++;
      return new Response(bytes);
    },
  }),
});
const state = () => manager.list().find(r => r.id === id)!;
async function settle(phase: string) {
  for (let i = 0; i < 400 && runtimeBusy(state()); i++) await sleep(50);
  assert.equal(state().phase, phase, state().error);
}
assert.throws(() => manager.start('../x', 'install'));
const missing = {availability:'not-installed', installed:false};
assert.equal(runtimeSetup(missing, state()), 'install');
assert.equal(runtimeSetup({ ...missing, binaryPath:'claude.exe', sdkMissing:true },state()), 'review');
assert.equal(runtimeSetup(missing,{...state(), bundled:true}), 'review');
assert.equal(runtimeSetup(missing, undefined), 'manual');
assert.equal(runtimeEvidence({availability:'needs-auth', installed:true}), 'present');
assert.equal(runtimeEvidence({...missing,probeState:'timeout'}), 'uncertain');
manager.start('pi','install');
manager.start('gemini','install');
await sleep(0);
assert.ok(manager.list().find(row => row.id === 'pi')?.reused);
assert.equal(manager.list().find(row => row.id === 'gemini')?.phase,'failed');
assert.equal(downloads,0);
assert.throws(() => manager.start('pi', 'update'));
manager.start(id, 'install');
assert.throws(() => manager.start(id, 'install'));
manager.start(id, 'cancel');
await settle('cancelled');
assert.equal(activeRuntime(id), undefined);
archive = 'https://invalid.example/test.exe';
manager.start(id, 'install');
await settle('failed');
assert.equal(downloads, 0);
archive = origin;
sha256 = '0'.repeat(64);
manager.start(id, 'install');
await settle('failed');
assert.equal(activeRuntime(id), undefined);
sha256 = hash;
manager.start(id, 'install');
await settle('idle');
assert.equal(state().managed, version);
assert.equal(state().bytes, bytes.length);
const first = activeRuntime(id)!.binary;
assert.equal(runtimeForCommand('muse'), first);
assert.throws(() => activateRuntime(id, { version, executable: process.execPath }));
assert.throws(() => manager.start(id, 'install'));
assert.throws(() => manager.start(id, 'update'));
version = '1.1.0';
manager.start(id, 'check');
await settle('idle');
assert.equal(state().update, version);
busy = true;
assert.throws(() => manager.start(id, 'update'));
busy = false;
probeOK = false;
manager.start(id, 'update');
await settle('failed');
assert.equal(activeRuntime(id)!.binary, first);
probeOK = true;
manager.start(id, 'update');
await settle('idle');
assert.equal(state().managed, version);
assert.equal(state().update, undefined);
console.log('OK: private install, allowlist, checksum, duplicate, cancel, update, busy guard, rollback and retry');
