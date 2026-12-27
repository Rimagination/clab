// node --import tsx scripts/verify-harness-background.mjs
// Use a real desktop owner process, detached service, single/group routes, and SQLite.
// Only the model stream is local test data. Never use the account's real store.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const owner = process.argv[2] === '--owner';
const dir = owner ? process.argv[3] : mkdtempSync(join(tmpdir(), 'clab-background-'));
const bundleDir = join(process.cwd(), '.tmp', 'harness-' + randomUUID());
const bundle = owner ? process.argv[4] : join(bundleDir, 'harness.cjs');
Object.assign(process.env, { CLAB_DATA_DIR: dir, HOME: dir, USERPROFILE: dir, NODE_ENV: 'test' });
const { HarnessManager } = await import('../electron/harness-manager.ts');
const { readTokenFile } = await import('../harness/token.ts');
const { reconnect } = await import('../harness/background.ts');
const launch = () => ({ command: process.env.CLAB_TEST_DESKTOP_BIN || process.execPath, args: [bundle], env: {} });
const manager = () => new HarnessManager(launch, 30000, true);
if (owner) {
  const first = manager();
  const port = await first.start({ port: 0 });
  process.send({ port });
  process.on('message', command => { if (command === 'close') { first.detach(); process.disconnect(); } });
} else {
  // Mirror the desktop bundle layout. The broadcast route loads its mode instructions beside the JS.
  mkdirSync(bundleDir, { recursive: true });
  cpSync('skills/group-chat', join(bundleDir, 'group-chat-skills'), { recursive:true });
  const cwd = join(dir, 'empty-project');
  mkdirSync(cwd);
  await build({
    stdin: { contents: `
      import './harness/index.ts';
      import { registry } from './server/agents/registry.ts';
      import { existsSync, appendFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { setTimeout as wait } from 'node:timers/promises';
      const registered = registry.get.bind(registry);
      registry.get = id => {
        const agent = registered(id);
        return agent && { ...agent, status: { ...agent.status, availability: 'ready' } };
      };
      registry.needsProbe = () => false;
      registry.ensureProbed = async () => {};
      registry.stream = async function* (agent, ctx) {
        const dir = process.env.CLAB_DATA_DIR;
        appendFileSync(join(dir, 'calls'), '1');
        yield { type: 'init', sessionId: ctx.sessionId, resumeToken: 'fixture-native' };
        yield { type: 'thinking', content: 'waiting' };
        const deadline = Date.now() + 60000;
        while (!existsSync(join(dir, 'release')) && Date.now() < deadline) await wait(50);
        yield { type: 'text', content: 'finished-in-background' };
        yield { type: 'done' };
      };
    `, resolveDir: process.cwd() },
    outfile: bundle, bundle: true, platform: 'node', format: 'cjs', target: 'node22',
    packages: 'external', logLevel: 'silent',
  });
  const until = async (predicate, timeout = 10000) => {
    const deadline = Date.now() + timeout;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error('Timed out: ' + predicate);
      await wait(100);
    }
  };
  const startOwner = async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--owner', dir, bundle],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
    await once(child, 'message', { signal: AbortSignal.timeout(35000) });
    return child;
  };
  const sessionId = randomUUID();
  const groupId = randomUUID();
  let current;
  let desktop;
  let db;
  try {
    desktop = await startOwner();
    const host = readTokenFile(dir);
    assert.ok(host?.controlPort && host.port && host.pid);
    const url = 'http://127.0.0.1:' + host.port;
    const headers = { 'x-clab-token': host.token, origin: url, 'content-type': 'application/json' };
    const request = () => fetch(url + '/api/chat', { method: 'POST', headers,
      body: JSON.stringify({ agentId: 'pi', sessionId, cwd, message: 'fixture' }), signal: AbortSignal.timeout(30000) });
    const stream = await request();
    assert.equal(stream.status, 200);
    await until(() => existsSync(join(dir, 'calls')));
    await stream.body.cancel();
    const group = await fetch(url + '/api/group-chat', { method:'POST', headers,
      body:JSON.stringify({ sessionId:groupId, agentIds:['codex','gemini'], orchestration:'broadcast',
        cwd, worktree:false, message:'Compare these alternatives independently' }), signal:AbortSignal.timeout(40000) });
    assert.equal(group.status, 200);
    const reader = group.body.getReader();
    let trace = '';
    const watch = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        trace += new TextDecoder().decode(value);
      }
    })();
    try {
      await until(() => {
        if (trace.includes('"type":"error"')) throw new Error('Group failed during startup');
        return readFileSync(join(dir,'calls'),'utf8').length === 3;
      }, 20000);
    } catch (err) {
      console.error(trace.slice(-950));
      throw err;
    } finally {
      await reader.cancel();
      await watch;
    }
    const exited = once(desktop, 'exit');
    desktop.send('close');
    await exited;
    await wait(6500); // well beyond the service's idle grace period
    const live = async () => (await (await fetch(url + '/api/runs/active', { headers })).json()).runs.length > 0;
    assert.ok(await live());
    await assert.rejects(reconnect({ ...host, token: randomUUID() }));
    desktop = await startOwner();
    assert.ok(readTokenFile(dir)?.pid === host.pid && await live());
    console.log('PASS desktop exit, disconnected stream, invalid credentials rejected, same live service after relaunch');
    const crashed = once(desktop, 'exit');
    desktop.kill('SIGKILL');
    await crashed;
    current = manager();
    assert.equal(await current.start({ port: 0 }), host.port);
    assert.ok(readTokenFile(dir)?.pid === host.pid && await live());
    current.detach();
    writeFileSync(join(dir, 'release'), '');
    db = new DatabaseSync(join(dir, 'chat.db'), { readOnly: true });
    const results = () => db.prepare("SELECT content FROM messages WHERE session_id=? AND role='assistant'").all(sessionId);
    await until(() => results().some(r => r.content === 'finished-in-background'));
    await until(() => !readTokenFile(dir));
    assert.equal(results().length, 1);
    const groupResults = db.prepare("SELECT author_agent_id FROM messages WHERE session_id=? AND role='assistant' AND content=?")
      .all(groupId, 'finished-in-background');
    assert.deepEqual(groupResults.map(row => row.author_agent_id).sort(), ['codex','gemini']);
    assert.equal(readFileSync(join(dir, 'calls'), 'utf8'), '111');
    console.log('PASS desktop crash, second reattach, one single reply and two group replies each persisted once, idle shutdown');
    current = manager();
    await current.start({ port: 0 });
    current.detach();
    current = manager();
    await current.start({ port: 0 });
    current.stop();
    await until(() => !readTokenFile(dir), 4000);
    console.log('PASS explicit stop of a reattached service before its idle shutdown');
  } finally {
    if (desktop?.exitCode === null && !desktop.signalCode) desktop.kill();
    current?.stop();
    writeFileSync(join(dir, 'release'), '');
    db?.close();
    rmSync(bundleDir, {recursive:true, force:true});
  }
}
