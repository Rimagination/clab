/** Smoke test a packaged macOS .app with isolated profiles and no model requests. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { listPackage } from '@electron/asar';
import { chromium } from 'playwright-core';

assert.equal(process.platform, 'darwin');
assert(process.argv[2], 'Usage: node scripts/verify-package-macos.mjs /path/to/Clab.app');
const contents = join(resolve(process.argv[2]), 'Contents');
const executable = join(contents, 'MacOS', 'Clab');
const archiveRoots = new Set(listPackage(join(contents, 'Resources', 'app.asar'))
  .map(entry => entry.split('/')[1]));
assert.deepEqual([...archiveRoots].sort(),
  ['THIRD-PARTY-LICENSES.txt', 'connect', 'dist', 'dist-electron', 'node_modules', 'package.json'].sort(),
  'The archive should contain only runtime files');
const scratch = await mkdtemp(join(tmpdir(), 'clab-mac-smoke-'));
const profile = join(scratch, 'profile');
const fixtureBin = join(scratch, 'bin');
const fixtureShell = join(scratch, 'fixture-login-shell');
const fixtureCodex = join(fixtureBin, 'codex');
let child;
let browser;
let log = '';

async function stop() {
  if (browser?.isConnected()) await browser.close();
  browser = null;
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const exited = once(child, 'exit');
  const forcedStop = setTimeout(() => child.kill('SIGKILL'), 5000);
  child.kill();
  try {
    await exited;
  } finally {
    clearTimeout(forcedStop);
  }
}

async function launch() {
  await rm(join(profile, 'DevToolsActivePort'), { force: true });
  log = '';
  child = spawn(executable, {
    cwd: scratch,
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      SHELL: fixtureShell,
      CLAB_MAC_SMOKE_BIN: fixtureBin,
      CLAB_USER_DATA_DIR: profile,
      CLAB_DATA_DIR: profile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let spawnError;
  child.on('error', error => { spawnError = error; });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { log = (log + chunk).slice(-8000); });
  }

  const deadline = Date.now() + 25_000;
  let port = 0;
  while (!port && Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Clab exited at startup');
    const content = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    port = Number(content.split('\n')[0]);
    if (!port) await delay(100);
  }
  assert(port, 'Clab should create a loopback CDP endpoint');

  browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 15_000 });
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? await context.waitForEvent('page', { timeout: 15_000 });
  await page.locator('[data-titlebar][data-platform="darwin"] [data-titlebar-product] img')
    .waitFor({ timeout: 25_000 });
  return page;
}

/** The live renderer makes same-origin requests with the normal harness authorization. */
async function api(page, pathname, body) {
  return page.evaluate(async ({ pathname, body }) => {
    const headers = new Headers();
    const token = await window.clab.getApiToken();
    if (token) headers.set('x-clab-token', token);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await fetch(pathname, {
      headers,
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw Error(pathname + ' returned HTTP ' + response.status);
    return response.json();
  }, { pathname, body });
}

try {
  await mkdir(profile);
  await mkdir(fixtureBin);
  await writeFile(fixtureShell, '#!/bin/sh\nprintf "\\nCLAB_PATH=%s\\n" "$CLAB_MAC_SMOKE_BIN"\n', { mode: 0o755 });
  await writeFile(fixtureCodex, '#!/bin/sh\n[ "$1" = "--version" ] || exit 2\nprintf "%s\\n" "codex-cli 0.166.0"\n', { mode: 0o755 });

  const page = await launch();
  const info = await page.evaluate(() => window.clab.appInfo());
  assert.equal(info.platform, 'darwin');
  assert.equal(info.arch, process.arch);
  assert.equal(await page.locator('[data-caption-button]').count(), 0);
  const logoInset = await page.locator('[data-titlebar-product] img').evaluate(logo =>
    logo.getBoundingClientRect().left - logo.closest('[data-titlebar]').getBoundingClientRect().left);
  assert(logoInset >= 76, 'The Clab logo should clear the native window buttons');
  assert.equal((await page.evaluate(() => window.clab.update.getState())).supported, false);
  assert.equal((await api(page, '/api/health')).status, 'ok');
  console.log('✓ Packaged UI, native caption and harness startup');

  const { agents } = await api(page, '/api/agents?refresh=1');
  assert.equal(agents.find(agent => agent.id === 'codex')?.status.binaryPath, fixtureCodex);
  assert.equal(agents.find(agent => agent.id === 'cursor')?.install?.method, 'installer');
  const { components } = await api(page, '/api/vendor-components');
  assert(components.some(component => component.id === 'codex'));
  console.log('✓ Agent discovery from a Finder-style environment');

  const started = await page.evaluate(cwd => window.clab.terminalStart(cwd), scratch);
  assert.equal(started.ok, true);
  assert.equal((await page.evaluate(() => window.clab.terminalState())).pty, true);
  await page.evaluate(() => window.clab.terminalInput('test -t 0 && printf "CLAB_PTY_%d\\n" "$((20+22))"\r'));
  await page.waitForFunction(async () => (await window.clab.terminalOutput()).includes('CLAB_PTY_42'),
    undefined, { timeout: 10_000 });
  await page.evaluate(() => window.clab.terminalKill());
  console.log('✓ Interactive PTY in the installed bundle');

  const members = ['codex', 'gemini'];
  const { session } = await api(page, '/api/sessions', {
    kind: 'group', title: 'macOS package smoke', agentIds: members, cwd: scratch,
  });
  assert.equal(session.kind, 'group');
  await stop();
  const reopened = await launch();
  const saved = await api(reopened, '/api/sessions/' + session.id);
  assert.equal(saved.session.title, 'macOS package smoke');
  assert.equal(saved.session.cwd, scratch);
  assert.deepEqual(JSON.parse(saved.session.agent_ids), members);
  console.log('✓ Group session survives application restart');
} catch (error) {
  console.error(log);
  throw error;
} finally {
  await stop();
  await rm(scratch, { recursive: true, force: true });
}
