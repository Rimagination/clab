// Run only against the dedicated disposable AVD named clabtest, never a phone.
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { request } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { collaborationHost } from './lib/collaboration-host.mjs';

const serial = process.env.CLAB_TEST_EMULATOR;
assert.match(serial || '', /^emulator-\d+$/);
const exec = promisify(execFile);
const adb = async (...args) => {
  const result = await exec(process.env.CLAB_ADB || 'adb', ['-s', serial, ...args], { windowsHide: true, timeout: 30_000 });
  return result.stdout.trim();
};
const shell = (...parts) => adb('shell', ...parts);
assert.equal(await shell('getprop', 'ro.kernel.qemu'), '1');
assert.equal((await adb('emu', 'avd', 'name')).split(/\s+/)[0], 'clabtest');
const pkg = 'app.clab.mobile';
assert.match(await adb('install', '-r', resolve(process.env.CLAB_TEST_APK || '.tmp/clab-android/Clab-debug.apk')), /Success/);
const start = () => shell('am', 'start', '-W', '-n', pkg + '/.MainActivity');
const stop = () => shell('am', 'force-stop', pkg);
await stop();
await shell('pm', 'clear', pkg);
const { admin, directory, db, calls, port, close } = await collaborationHost();
const { lanCertificate } = await import('../server/remote-lan.ts');
const { registry } = await import('../server/agents/registry.ts');
const { runHub } = await import('../server/run-hub.ts');
const { recordPendingPermissionMeta } = await import('../server/agents/permissionMeta.ts');
const approvals = [];
registry.resolvePermissionAnywhere = (id, decision) => { approvals.push({ id, decision }); return 'codex'; };
const cert = await lanCertificate(join(directory, 'test'), '10.0.2.2');
const tls = createServer(cert, (req, res) => {
  const proxy = request({ host: '127.0.0.1', port, path: req.url, headers: req.headers, method: req.method }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  proxy.on('error', () => res.destroy());
  req.pipe(proxy);
}).listen(0, '127.0.0.1');
await once(tls, 'listening');
const origin = 'https://10.0.2.2:' + tls.address().port;
async function elements() {
  const file = '/data/local/tmp/clab-mobile-test.xml';
  await shell('uiautomator', 'dump', file);
  const xml = await adb('exec-out','cat',file);
  return [...xml.matchAll(/<node [^>]+>/g)].map(([node]) => {
    const text = node.match(/ text="([^"]*)"/)?.[1];
    const bounds = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/).slice(1).map(Number);
    return { text, x: Math.floor((bounds[0]+bounds[2])/2), y: Math.floor((bounds[1]+bounds[3])/2) };
  });
}
async function find(pattern) {
  let items;
  for (let i = 0; i < 4; i++) {
    items = await elements();
    const found = items.find(item => typeof pattern === 'string' ? item.text === pattern : pattern.test(item.text));
    if (found) return found;
    await delay(500);
  }
  const labels = items.map(x => x.text).filter(s => s && !s.includes('pair=') && !s.includes('https://')).join(', ');
  throw new Error('Missing ' + pattern + ' on fixture screen ' + labels.slice(0,600));
}
const tap = async pattern => { const { x,y } = await find(pattern); await shell('input','tap',String(x),String(y)); await delay(350); };
const text = value => shell('input', 'text', "'" + value + "'");
const devices = async () => (await (await admin('')).json()).devices;
const generate = async () => {
  const { url } = await (await admin('/pair', {})).json();
  assert.ok(url.startsWith(origin + '/remote#pair='));
  return url + '&sha256=' + cert.fingerprint.replaceAll(':','');
};
async function pair(url) {
  await tap('粘贴 HTTPS 配对链接');
  await text(url);
  await shell('input','keyevent','KEYCODE_BACK');
  await tap('核对并配对');
  await tap('确认配对');
  await delay(1400);
}
try {
  assert.ok((await admin('', { enabled: true, origin }, 'PUT')).ok);
  const project = db.getOrCreateProject(directory, 'Fixture');
  const task = db.createProjectTask(project.id, '验收样本');
  db.default.prepare("INSERT INTO project_task_runs(id,task_id,agent_id,session_id,workspace,run_id,status,result,started_at) VALUES ('test-result',?,'codex','isolated',?,'test-result','review','Verified result',?)")
    .run(task.id, directory, Date.now());
  await start();
  const url = await generate();
  await pair(url.slice(0,-64) + '0'.repeat(64));
  assert.equal((await devices()).length, 0);
  await stop();
  await start();
  await pair(url);
  await find('Review sample');
  assert.equal((await devices()).length, 1);
  console.log('PASS Android native install, invalid certificate pin blocked, TLS pairing and session list');
  await stop(); await start();
  await tap('设备');
  await find('开启待办通知');
  await tap('添加主机');
  await tap('继续');
  await tap(/^连接 https:/);
  await find('Review sample');
  console.log('PASS explicit host deselection and return using the encrypted stored credential');
  await tap('Review sample');
  await find('语音');
  await tap('发送消息');
  await text('ClabMobileFixture');
  await tap('发送');
  await find(/Verified reply from fixture/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].session, 'shared');
  console.log('PASS Android Keystore restart and exactly one mobile chat turn');
  runHub.create('permission');
  runHub.publish({ runId: 'permission', type: 'run_start', seq: 1, sessionId: 'shared', agentId: 'codex', messageId: 'answer' });
  recordPendingPermissionMeta({ requestId: 'ask-native', sessionId: 'shared', agentId: 'codex', toolName: 'Read',
    at: Date.now(), inputSummary: 'fixture.txt' });
  await tap(/^待处理/);
  await find('紧急停止');
  await tap('仅允许这次');
  await tap('仅允许这次');
  await delay(500);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].decision.behavior, 'allow');
  await find('验收样本');
  await tap('查看任务结果');
  await find(/Verified result/);
  await tap('确认验收');
  await tap('确认验收');
  await delay(700);
  assert.equal(db.default.prepare("SELECT status FROM project_task_runs WHERE id='test-result'").get().status, 'accepted');
  await shell('input','keyevent','KEYCODE_BACK');
  await tap('报告与交付物');
  await tap('查看报告');
  await find(/Verified result/);
  console.log('PASS Android one-time approval and project acceptance persisted on the host');
  const [device] = await devices();
  await admin('/devices/' + device.id, undefined, 'DELETE');
  await stop(); await start();
  await find('核对并配对');
  assert.equal((await devices()).length, 0);
  assert.match(await shell('dumpsys','appwidget'), /app\.clab\.mobile.*InboxWidget/);
  console.log('PASS Android device revocation, re-pair screen and native widget registration');
} finally {
  await stop().catch(() => {});
  tls.closeAllConnections(); tls.close();
  await close();
}

