// This test actually installs Windows applications. Only run on a fresh hosted VM.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';

assert.equal(process.platform, 'win32');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.env.GITHUB_REPOSITORY, 'Rimagination/clab');
const repo = 'Rimagination/clab';
const proof = join(process.env.RUNNER_TEMP, 'clab-release-proof');
const target = join(proof, 'app');
const exe = join(target, 'Clab.exe');
const profile = join(process.env.APPDATA, 'Clab');
assert.ok(!existsSync(profile) && !existsSync(target), 'Requires a clean runner');
mkdirSync(proof);
const token = process.env.GH_TOKEN;
delete process.env.GH_TOKEN;

async function retry(label, fn, count = 6) {
  for (let n = 1; ; n++) {
    try { return await fn(); } catch (e) {
      if (n === count) throw e;
      console.log(label, 'retry', n, e.message.slice(0, 150));
      await wait(5000);
    }
  }
}

const release = await retry('release', async () => {
  const res = await fetch('https://api.github.com/repos/' + repo + '/releases/latest',
    { headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'Clab-release-check' } });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.tag_name, 'v0.2.0');
  assert.ok(!json.draft && !json.prerelease && json.body.includes('手动升级一次'));
  return json;
});
const setupName = version => 'Clab-' + version + '-x64-setup.exe';
const latestDigest = release.assets.find(asset => asset.name === setupName('0.2.0'))?.digest;
assert.match(latestDigest, /^sha256:[0-9a-f]{64}$/);
const oldDigest = 'sha256:68f9b3bce74a3c021f1695f953640901c3b37571e684f53b5276647fb4d16852';

async function install(version, digest) {
  const filename = setupName(version);
  const file = join(proof, filename);
  const tag = version === '0.1.0' ? version : 'v' + version;
  await retry('installer', async () => {
    const response = await fetch('https://github.com/' + repo + '/releases/download/' + tag + '/' + filename);
    assert.equal(response.status, 200);
    const sha = createHash('sha256');
    await pipeline(response.body, async function* (source) {
      for await (const chunk of source) { sha.update(chunk); yield chunk; }
    }, createWriteStream(file));
    assert.equal('sha256:' + sha.digest('hex'), digest);
  });
  console.log('Verified public installer', filename, digest);
  const install = spawnSync(file, ['/S', '/D=' + target], {
    windowsHide: true, stdio: 'ignore', timeout: 180000, windowsVerbatimArguments: true,
  });
  assert.equal(install.status, 0, 'NSIS ' + version + ' exit ' + install.status + ' ' + (install.error?.code ?? ''));
  assert.ok(existsSync(exe));
  console.log('NSIS installed', version, 'in the same directory');
}

const title = 'Clab upgrade verification';
const prompt = 'Keep this test setting';
let sessionId;
async function launch(version, first) {
  const child = spawn(exe, ['--disable-gpu'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, CLAB_CDP: '1', CLAB_SAFE_GRAPHICS: '1', CLAB_AUTO_REFLECT: '0' } });
  let logs = '', browser;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { logs += data; });
  const until = async fn => {
    for (let i = 0; i < 180; i++) {
      assert.equal(child.exitCode, null, 'Unexpected desktop exit');
      const result = fn();
      if (result) return result;
      await wait(250);
    }
    throw new Error('Desktop startup timeout');
  };
  try {
    const port = await until(() => logs.match(/\[CDP\][^\n]*?127\.0\.0\.1:(\d+)\/devtools\/browser\//)?.[1]);
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
    const page = await until(() => browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('http://127.0.0.1:')));
    await page.locator('[data-conversation-panel]').waitFor();
    assert.equal(await page.evaluate(async () => (await window.clab.appInfo()).version), version);
    const localToken = JSON.parse(readFileSync(join(profile, 'harness-token.json'), 'utf8')).token;
    const api = async (path, body) => {
      const res = await fetch(new URL('/api/' + path, page.url()), {
        headers: { 'Content-Type': 'application/json', 'x-clab-token': localToken },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
      assert.ok(res.ok, path + ' HTTP ' + res.status);
      return res.json();
    };
    if (first) {
      const created = await api('sessions', { title, agentId: 'opencode', cwd: proof, systemPrompt: prompt });
      sessionId = created.session.id;
      const db = new DatabaseSync(join(profile, 'chat.db'));
      try {
        const insert = db.prepare('INSERT INTO messages(id,session_id,role,content,created_at) VALUES(?,?,?,?,?)');
        insert.run('request', sessionId, 'user', 'Keep this message', new Date(Date.now() - 1000).toISOString());
        insert.run('reply', sessionId, 'assistant', 'Keep this reply', new Date().toISOString());
      } finally { db.close(); }
      await page.reload();
    }
    const { session } = await api('sessions/' + sessionId);
    assert.equal(session.title, title);
    assert.equal(session.system_prompt, prompt);
    assert.equal(session.cwd, proof);
    await page.locator('[data-conversation-item="' + sessionId + '"]').getByText(title, {exact:true}).first().click();
    await page.getByText('Keep this message', {exact:true}).first().waitFor();
    const saved = new DatabaseSync(join(profile, 'chat.db'), {readOnly:true});
    try {
      assert.equal(saved.prepare('SELECT content FROM messages WHERE id=? AND session_id=?').get('reply',sessionId).content, 'Keep this reply');
    } finally { saved.close(); }
    console.log('PASS desktop', version, 'session, messages, working folder and custom prompt');
    const state = await retry('public update check', async () => {
      const snapshot = await page.evaluate(() => window.clab.update.check());
      if (snapshot.phase === 'checking' || snapshot.error?.code === 'network') {
        throw Error(snapshot.error?.message ?? 'check in progress');
      }
      return snapshot;
    }, 10);
    assert.equal(state.currentVersion, version);
    assert.ok(state.supported);
    if (first) {
      assert.equal(state.error?.code,'signature');
      assert.equal(state.legacyManualUpdate,true);
      assert.equal(state.error.manualUrl, 'https://github.com/Rimagination/clab/releases/latest/download/Clab-0.2.0-x64-full.zip');
    } else assert.equal(state.phase,'latest');
    console.log('PASS live updater', version, first ? 'manual update link' : 'manifest verified, up to date');
    await page.goto(new URL('/settings?section=about',page.url()).href);
    await page.locator(first ? '[data-update-legacy-link]' : '[data-update-phase="latest"]').waitFor();
    await page.screenshot({ path: join(proof, 'installed-' + version + '.png') });
  } finally {
    if (browser) {
      const cdp = await browser.newBrowserCDPSession().catch(() => null);
      await Promise.race([cdp?.send('Browser.close').catch(() => {}), wait(1000)]);
      await Promise.race([browser.close().catch(() => {}), wait(1000)]);
    }
    for (let i = 0; i < 25 && child.exitCode === null; i++) await wait(200);
    if (child.pid && child.exitCode === null) spawnSync('taskkill.exe', ['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
  }
}

await install('0.1.0', oldDigest);
await launch('0.1.0', true);
await install('0.2.0', latestDigest);
await launch('0.2.0', false);
console.log('PASS published 0.1.0 -> 0.2.0 Windows installation and online update checks');
