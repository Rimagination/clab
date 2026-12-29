import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { agentProxyApi, DEFAULT_AGENT_PROXY } from '../shared/agent-proxy.ts';
import { agentNetworkEnv, classifyProxyTest } from '../server/agents/agentNetwork.ts';
import { pickEnum } from './lib/enum-select.mjs';

const inherited = { HTTP_PROXY: 'http://system.example:8080', HTTPS_PROXY: 'http://system.example:8080',
  all_proxy: 'http://another.example:8080', NO_PROXY: 'example.test', PATH: 'fixture' };
const automatic = await agentNetworkEnv('antigravity', inherited, DEFAULT_AGENT_PROXY);
assert.equal(automatic.HTTPS_PROXY, inherited.HTTPS_PROXY);
assert.equal(automatic.NO_PROXY, 'localhost,127.0.0.1,::1,example.test');
const direct = await agentNetworkEnv('antigravity', inherited, { ...DEFAULT_AGENT_PROXY, mode: 'direct' });
assert.ok(!Object.keys(direct).some(key => ['http_proxy', 'https_proxy', 'all_proxy'].includes(key.toLowerCase())));
assert.equal(direct.NO_PROXY, '*');
assert.equal(direct.PATH, inherited.PATH);

const portal = (status, redirect, connect = 200) =>
  classifyProxyTest({ connect, status, redirect }, 'meta-portal-unreachable');
assert.equal(portal(403), 'meta-access-denied');
assert.equal(portal(0, undefined, 403), 'meta-portal-unreachable');
assert.equal(portal(302, 'https://dev.meta.ai/unavailable?reason=geo'), 'meta-region-unavailable');
assert.equal(portal(302, 'https://auth.meta.com/'), 'connected');
assert.equal(portal(401), 'meta-portal-unreachable');
assert.equal(classifyProxyTest({ connect: 200, status: 401 }, 'meta-api-unreachable'), 'connected');

let proxyResponse = 502;
const seen = [];
const proxy = createServer().listen(0, '127.0.0.1');
proxy.on('connect', (request, socket) => {
  seen.push(request.url);
  if (proxyResponse === 0) socket.destroy();
  else socket.end(`HTTP/1.1 ${proxyResponse} Fixture\r\nConnection: close\r\n\r\n`);
});
await once(proxy, 'listening');
const address = `http://127.0.0.1:${proxy.address().port}`;
const custom = { mode: 'custom', address, bypass: '.example.test, 192.168.1.0/24' };

const { registry } = await import('../server/agents/registry.ts');
registry.ensureProbedInBackground = () => {};
registry.probeOne = async () => undefined;
registry.probeAll = async () => [];
const agents = registry.list.bind(registry);
registry.list = () => agents().map(agent => agent.id === 'antigravity' ? {
  ...agent, status: { ...agent.status, desktopInstallations: [{ name: 'Antigravity 桌面版', path: 'C:/Apps/Antigravity/Antigravity.exe' }] },
} : agent);
const { app } = await import('../server/index.ts');
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  const forAgent = id => (method, endpoint = '', data) => fetch(`${base}${agentProxyApi(id)}${endpoint}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: data && JSON.stringify(data),
  });
  const request = forAgent('antigravity');
  const muse = forAgent('muse-code');
  assert.deepEqual(await (await request('GET')).json(), DEFAULT_AGENT_PROXY);
  assert.equal((await request('PUT', '', { ...custom, address: 'file:///tmp/not-a-proxy' })).status, 400);
  assert.equal((await request('PUT', '', { ...custom, address: 'http://user:password@127.0.0.1:89' })).status, 400);
  assert.deepEqual(await (await request('PUT', '', custom)).json(), custom);
  assert.deepEqual(await (await request('GET')).json(), custom);
  const child = await agentNetworkEnv('antigravity', inherited);
  assert.equal(child.HTTP_PROXY, address);
  assert.equal(child.HTTPS_PROXY, address);
  assert.equal(child.NO_PROXY, 'localhost,127.0.0.1,::1,.example.test,192.168.1.0/24');
  assert.equal(child.ALL_PROXY ?? child.all_proxy, undefined);
  assert.equal(inherited.HTTPS_PROXY, 'http://system.example:8080');

  assert.deepEqual(await (await request('POST', '/test', { address })).json(), { result: 'google-unreachable' });
  proxyResponse = 407;
  assert.deepEqual(await (await request('POST', '/test', { address })).json(), { result: 'proxy-unreachable' });
  proxyResponse = 0;
  assert.deepEqual(await (await request('POST', '/test', { address })).json(), { result: 'proxy-unreachable' });
  assert.ok(seen.length >= 3 && seen.every(host => host === 'oauth2.googleapis.com:443'));

  assert.deepEqual(await (await muse('GET')).json(), DEFAULT_AGENT_PROXY);
  assert.equal((await muse('PUT', '', { ...custom, address: 'socks://127.0.0.1:1' })).status, 400);
  const museCustom = { ...custom, bypass: '' };
  assert.deepEqual(await (await muse('PUT', '', museCustom)).json(), museCustom);
  assert.deepEqual(await (await muse('GET')).json(), museCustom);
  assert.deepEqual(await (await request('GET')).json(), custom);
  const museEnv = await agentNetworkEnv('muse-code', { ...inherited, NO_PROXY: '*' });
  assert.equal(museEnv.HTTPS_PROXY, address);
  assert.equal(museEnv.NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.equal(museEnv.all_proxy, undefined);
  seen.length = 0;
  proxyResponse = 502;
  assert.deepEqual(await (await muse('POST', '/test', { address })).json(), { result: 'meta-login-unreachable' });
  assert.deepEqual(new Set(seen), new Set(['auth.meta.com:443', 'dev.meta.ai:443', 'api.meta.ai:443']));
  proxyResponse = 407;
  assert.deepEqual(await (await muse('POST', '/test', { address })).json(), { result: 'proxy-unreachable' });

  if (process.env.CLAB_WEB_DIR) {
    await request('PUT', '', DEFAULT_AGENT_PROXY);
    const { chromium } = await import('playwright-core');
    const { resolveChromePath } = await import('./lib/chrome.mjs');
    browser = await chromium.launch({ executablePath: resolveChromePath() });
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, locale: 'zh-CN', colorScheme: 'light' });
    await page.goto(`${base}/contacts?agent=muse-code`);
    const musePanel = page.locator('[data-agent-proxy="muse-code"]');
    const museInput = musePanel.getByLabel('代理地址');
    await museInput.waitFor();
    assert.equal(await museInput.inputValue(), address);
    proxyResponse = 502;
    await musePanel.getByRole('button', { name: '测试连接' }).click();
    await musePanel.getByText('代理可用，但无法连接 Meta 登录服务。', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-agent-proxy="antigravity"]').count(), 0);
    await page.goto(`${base}/contacts?agent=antigravity`);
    const panel = page.locator('[data-agent-proxy="antigravity"]');
    const mode = panel.getByRole('combobox', { name: '网络代理', exact: true });
    const choices = panel.getByRole('listbox');
    await panel.locator('[role=combobox]:not([aria-disabled])').waitFor();
    assert.equal(await mode.getAttribute('data-value'), 'auto');
    assert.equal(await panel.locator('select').count(), 0);
    const detected = page.locator('[data-agent-desktop-apps] li');
    await detected.waitFor({ state: 'attached' });
    const technical = page.locator('details:not([open])').filter({ has: detected });
    if (await technical.count()) await technical.locator(':scope > summary').click();
    await detected.waitFor();
    assert.equal(await detected.evaluate(element => getComputedStyle(element).listStyleType), 'none');
    assert.equal(await panel.getByLabel('代理地址').count(), 0);
    await mode.press('Enter');
    assert.deepEqual(await choices.getByRole('option').allTextContents(), ['自动', '直连', '自定义']);
    assert.equal(await choices.getByRole('option', { name: '自动' }).getAttribute('aria-selected'), 'true');
    const menuBox = await choices.boundingBox();
    const controlBox = await mode.locator('..').boundingBox();
    assert.ok(menuBox && controlBox && Math.abs(menuBox.x - controlBox.x) <= 1);
    const light = await choices.evaluate(element => getComputedStyle(element).backgroundColor);
    await choices.press('Escape');
    assert.equal(await mode.getAttribute('aria-expanded'), 'false');
    assert.equal(await mode.evaluate(element => document.activeElement === element), true);
    await mode.press('ArrowDown');
    await choices.press('ArrowDown');
    await Promise.all([
      page.waitForResponse(res => res.url().endsWith(agentProxyApi('antigravity')) && res.request().method() === 'PUT' && res.ok()),
      choices.press('Enter'),
    ]);
    assert.equal((await (await request('GET')).json()).mode, 'direct');
    await pickEnum(mode, 'custom');
    const input = panel.getByLabel('代理地址');
    await input.fill(address);
    assert.equal(await panel.getByLabel('直连例外').isVisible(), false);
    await panel.getByText('高级设置', { exact: true }).click();
    await panel.getByLabel('直连例外').fill('.example.test');
    proxyResponse = 502;
    await panel.getByRole('button', { name: '测试连接' }).click();
    await panel.getByText('代理可用，但 Google 服务不可达。', { exact: true }).waitFor();
    proxyResponse = 0;
    await panel.getByRole('button', { name: '测试连接' }).click();
    await panel.getByText('代理连不上。请检查地址、端口和代理程序。', { exact: true }).waitFor();
    await page.reload();
    await panel.locator('[role=combobox]:not([aria-disabled])').waitFor();
    assert.equal(await mode.getAttribute('data-value'), 'custom');
    assert.equal(await input.inputValue(), address);
    assert.deepEqual(await (await request('GET')).json(), { ...custom, bypass: '.example.test' });
    assert.deepEqual(await (await muse('GET')).json(), museCustom);
    await page.setViewportSize({ width: 480, height: 640 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('html.dark').waitFor({ state: 'attached' });
    await mode.click();
    assert.notEqual(await choices.evaluate(element => getComputedStyle(element).backgroundColor), light);
    assert.equal(await choices.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return element.matches(':popover-open') && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
    }), true);
  }
  console.log(`Antigravity and Muse proxies passed settings, child environment and loopback diagnosis checks${browser ? ' plus Contacts UI checks' : ''}.`);
} finally {
  await browser?.close();
  await Promise.all([server, proxy].map(instance => new Promise(resolve => {
    instance.close(resolve);
    instance.closeAllConnections();
  })));
}
