/**
 * Agent 详情页「连接待确认」可行动控件回归闸门。
 *
 * 产品规则（PRODUCT.md）：查询某个 Agent 为什么不可用时，先展示 Clab 已确认的
 * 连接状态、最近一次调用结果和重新检测入口。资料页还必须为支持应用内登录的
 * SDK 提供「去登录」入口（腾讯 SDK / WorkBuddy），但 Codex 等其它 SDK 不暴露。
 *
 * 全部离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具。
 * 运行：node scripts/verify-agent-detail-recovery.mjs（需先 npm run build）
 *       node scripts/verify-agent-detail-recovery.mjs --shots（另存截图到 .render-check/）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = process.env.CLAB_VERIFY_DIST || join(ROOT, 'dist');
const SHOTS = process.argv.includes('--shots');
const SHOT_DIR = join(ROOT, '.render-check', 'agent-detail-recovery');
const CHROME = resolveChromePath();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const DEAD_URL = 'https://example.invalid/dead-state';
const LIVE_URL = 'https://example.invalid/live-state';
const DETAIL = '上次调用返回 401，登录态尚未确认';

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, name, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${detail ? `  [${detail}]` : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? `  [${detail}]` : ''}`);
  }
}
function eq(actual, expected, name) {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  ok(same, name, same ? '' : `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}
function group(title) { console.log(`\n── ${title} ──`); }

function unknownStatus(authUrl = DEAD_URL) {
  return {
    availability: 'unknown',
    installed: true,
    version: '2.4.1',
    transport: 'sdk',
    authUrl,
    message: '连接待确认',
  };
}

function makeWorkbuddy() {
  return {
    id: 'workbuddy',
    name: 'WorkBuddy',
    vendor: 'Tencent',
    kind: 'sdk',
    icon: 'workbuddy',
    color: '#0EC8A9',
    description: '通用编码与自动化助手',
    capabilities: ['chat', 'code'],
    eventCapabilities: [],
    skills: [],
    install: { method: 'key' },
    status: unknownStatus(),
    diagnostic: { class: 'unknown', source: 'runtime', at: new Date().toISOString(), detail: DETAIL },
    permissionSupport: { enforced: ['default'] },
  };
}

function makeCodex() {
  return {
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    kind: 'sdk',
    sdkProvider: 'codex',
    icon: 'codex',
    color: '#1F1F1F',
    description: 'OpenAI 官方编码 Agent',
    capabilities: ['chat', 'code'],
    eventCapabilities: [],
    skills: [],
    status: unknownStatus(),
    diagnostic: { class: 'unknown', source: 'runtime', at: new Date().toISOString(), detail: 'Codex 状态待确认' },
    permissionSupport: { enforced: ['default'] },
  };
}

function makeCredential() {
  return {
    agentId: 'workbuddy',
    name: 'WorkBuddy',
    keyEnv: 'CODEBUDDY_API_KEY',
    keyEnvs: ['CODEBUDDY_API_KEY'],
    configured: false,
    masked: '',
    baseUrl: '',
    fromEnv: false,
  };
}

function readyAgent(agent) {
  return {
    ...agent,
    status: {
      availability: 'ready',
      installed: true,
      version: '2.4.1',
      transport: 'sdk',
      lastCanary: { state: 'ok', at: new Date().toISOString() },
    },
    diagnostic: { class: 'ok', source: 'probe', at: new Date().toISOString() },
  };
}

async function startFixture({ theme = 'light', locale = 'zh-CN', viewport = { width: 1440, height: 900 } } = {}) {
  let workbuddy = makeWorkbuddy();
  let codex = makeCodex();
  let lastCall = { ended: Date.now(), status: 'error', failure: 'authentication' };
  const state = {
    loginStartCalls: 0,
    loginStatusCalls: 0,
    probeCalls: [],
    fullProbeCalls: 0,
    loginState: { state: 'starting' },
  };

  const server = createServer(async (req, res) => {
    const url = (req.url || '/').split('?')[0];
    let file = join(DIST, url === '/' ? 'index.html' : url);
    let body;
    try { body = await readFile(file); }
    catch {
      file = join(DIST, 'index.html');
      body = await readFile(file);
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const context = await browser.newContext({ viewport, locale });
  await context.addInitScript(({ themeValue, langValue }) => {
    localStorage.setItem('theme', themeValue);
    localStorage.setItem('clab.interface-language', langValue);
    window.__clabOpenUrls = [];
    window.open = ((...args) => {
      window.__clabOpenUrls.push(String(args[0] ?? ''));
      return null;
    });
  }, { themeValue: theme, langValue: locale.startsWith('en') ? 'en' : 'zh' });

  await context.route('**/api/**', async route => {
    const req = route.request();
    const url = req.url();
    const method = req.method();
    const json = (payload, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });

    if (/\/api\/agents\/workbuddy\/login\/start$/.test(url) && method === 'POST') {
      state.loginStartCalls++;
      return json({ state: 'starting' });
    }
    if (/\/api\/agents\/workbuddy\/login\/status$/.test(url)) {
      state.loginStatusCalls++;
      return json(state.loginState);
    }
    if (/\/api\/agents\/(workbuddy|codex)\?lastCall=1$/.test(url)) {
      const isWorkbuddy = url.includes('/workbuddy');
      return json({
        agent: isWorkbuddy ? workbuddy : codex,
        lastCall: isWorkbuddy ? lastCall : null,
      });
    }
    if (/\/api\/agents\/(workbuddy|codex)\/probe$/.test(url) && method === 'POST') {
      state.probeCalls.push(url);
      const isWorkbuddy = url.includes('/workbuddy');
      const next = readyAgent(isWorkbuddy ? workbuddy : codex);
      if (isWorkbuddy) workbuddy = next;
      else codex = next;
      return json({
        agentId: isWorkbuddy ? 'workbuddy' : 'codex',
        ok: true,
        status: next.status,
        health: { status: next.status, diagnostic: next.diagnostic },
        durationMs: 12,
        probedAt: new Date().toISOString(),
      });
    }
    if (/\/api\/agents\/probe$/.test(url) && method === 'POST') {
      state.fullProbeCalls++;
      return json({ agents: [workbuddy, codex], hiddenAgents: [], comingSoon: [] });
    }
    if (/\/api\/agents(\?|$)/.test(url)) {
      return json({ agents: [workbuddy, codex], hiddenAgents: [], comingSoon: [] });
    }
    if (/\/api\/agents\/workbuddy\/account$/.test(url)) return json({ account: null });
    if (/\/api\/agents\/codex\/account$/.test(url)) return json({ account: null });
    if (/\/api\/agent-credentials\/workbuddy\/profiles$/.test(url)) return json({ active: 'default', profiles: [] });
    if (/\/api\/agent-credentials$/.test(url)) return json({ credentials: [makeCredential()] });
    if (/\/api\/extensions/.test(url)) return json({ items: [], stats: null, targets: [], matrixStates: [] });
    if (/\/api\/models/.test(url)) return json({ models: [{ modelId: 'wb-default', name: '默认' }] });
    if (/\/api\/sessions/.test(url)) return json({ sessions: [], messages: [] });
    if (/\/api\/user-profile/.test(url)) return json({ nickname: '', avatar: '' });
    if (/\/api\/workbuddy-profiles/.test(url)) return json({ active: '.workbuddy-ai', profiles: [] });
    return json({});
  });

  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', error => pageErrors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });

  return {
    baseUrl,
    server,
    browser,
    context,
    page,
    pageErrors,
    consoleErrors,
    state,
    getWorkbuddy: () => workbuddy,
    setLoginState: next => { state.loginState = next; },
    openUrls: () => page.evaluate(() => window.__clabOpenUrls ?? []),
  };
}

async function openContacts(page, baseUrl, navLabel = '通讯录') {
  await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);
  await page.locator(`button[aria-label="${navLabel}"]`).click();
  await page.waitForTimeout(400);
}

async function closeFixture(fixture) {
  await fixture.browser.close();
  await new Promise(resolve => fixture.server.close(resolve));
}

async function shot(page, name) {
  if (!SHOTS) return;
  await mkdir(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, `${name}.png`), fullPage: true });
}

// ═══════════════════ [1] WorkBuddy「连接待确认」详情页 ═══════════════════
group('1. WorkBuddy 连接待确认：原因 / 最近调用 / 重新检测 / 登录 / 凭据');
{
  const fixture = await startFixture();
  const { page } = fixture;
  await openContacts(page, fixture.baseUrl);
  await page.locator('[data-agent-profile="workbuddy"]').click();
  await page.waitForSelector('[data-agent-detail-page]', { timeout: 15000 });
  await page.waitForSelector('[data-group-agent-check="workbuddy"]', { timeout: 15000 });

  ok(await page.locator('[data-agent-status-detail]').count() === 1, '显示连接详情原因（不再被 chat 入口吞掉）');
  eq((await page.locator('[data-agent-status-detail]').innerText()).trim(), DETAIL, '连接详情是诊断给出的真实原因');
  ok((await page.locator('[data-agent-detail-page]').innerText()).includes('连接待确认'), '头部状态词仍是「连接待确认」');
  eq((await page.locator('[data-group-check-connection]').innerText()).trim(), '连接待确认', '连接检查行展示当前状态');
  const lastText = (await page.locator('[data-group-check-last]').innerText()).trim();
  ok(lastText.includes('身份验证失败'), '最近一次调用结果可见', lastText.replace(/\s+/g, ' ').slice(0, 60));
  ok(await page.locator('[data-group-check-recheck]').count() === 1, '存在重新检测入口');
  ok((await page.locator('[data-start-chat]').count()) === 1, '「发消息」仍保留（安装后未知状态可尝试对话）');
  const loginBtn = page.locator('[data-agent-login-btn]');
  await loginBtn.waitFor({ timeout: 10000 });
  eq((await loginBtn.innerText()).trim(), '去登录 WorkBuddy', '腾讯 SDK 显示应用内登录入口');
  ok(!(await loginBtn.isDisabled()), '登录入口点击前可用');
  await page.waitForFunction(() => {
    const editor = document.querySelector('[data-agent-credential-inline]');
    return !!editor && editor.textContent.includes('CODEBUDDY_API_KEY');
  }, null, { timeout: 10000 });
  ok(true, 'API Key 凭据编辑区仍在（CODEBUDDY_API_KEY）');
  ok(fixture.state.loginStartCalls === 0, '挂载详情页不自动启动登录流');
  eq(await fixture.openUrls(), [], '未点击前不打开任何登录链接（死链接也没开）');
  await shot(page, 'workbuddy-unknown-light');

  const before = fixture.state.probeCalls.length;
  await page.locator('[data-group-check-recheck]').focus();
  ok(await page.evaluate(() => document.activeElement?.hasAttribute('data-group-check-recheck')),
    '重新检测按钮可通过键盘聚焦');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => {
    const pageEl = document.querySelector('[data-agent-detail-page]');
    return !!pageEl && pageEl.textContent.includes('在线');
  }, null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(250);
  eq(fixture.state.probeCalls.length, before + 1, '重新检测命中单 Agent /probe 端点');
  ok(fixture.state.probeCalls.at(-1).endsWith('/api/agents/workbuddy/probe'), '只探测当前 Agent');
  eq(fixture.state.fullProbeCalls, 0, '没有触发全量探测');
  ok((await page.locator('[data-agent-detail-page]').innerText()).includes('在线'), '重新检测后状态更新为在线');
  eq(await page.locator('[data-agent-connection-check]').count(), 0, '恢复在线后收起异常诊断区');
  ok(fixture.pageErrors.length === 0, '主流程无页面异常', fixture.pageErrors.join(' | ').slice(0, 160));
  ok(fixture.consoleErrors.length === 0, '主流程无控制台错误', fixture.consoleErrors.join(' | ').slice(0, 160));

  // 同类诊断下 Codex 不暴露腾讯 SDK 登录入口
  await page.locator('[data-detail-back]').click();
  await page.waitForTimeout(300);
  await page.locator('[data-agent-profile="codex"]').click();
  await page.waitForSelector('[data-agent-detail-page]', { timeout: 15000 });
  await page.waitForSelector('[data-group-agent-check="codex"]', { timeout: 15000 });
  ok((await page.locator('[data-group-check-recheck]').count()) === 1, '其它 SDK 同样有重新检测入口');
  eq(await page.locator('[data-agent-login-btn]').count(), 0, 'Codex 不显示腾讯 SDK 的应用内登录入口');
  await closeFixture(fixture);
}

// ═══════════════════ [2] 应用内登录流（点击才起流 / 只开活链接） ═══════════════════
group('2. WorkBuddy 应用内登录流');
{
  const fixture = await startFixture();
  const { page } = fixture;
  await openContacts(page, fixture.baseUrl);
  await page.locator('[data-agent-profile="workbuddy"]').click();
  await page.waitForSelector('[data-agent-login-btn]', { timeout: 15000 });
  await page.waitForSelector('[data-agent-connection-check]', { timeout: 15000 });

  ok(!(await page.locator('[data-agent-login-btn]').isDisabled()), '空闲态登录按钮可点');
  eq(fixture.state.loginStartCalls, 0, '点击前不启动登录流');
  await page.locator('[data-agent-login-btn]').click();
  await page.waitForSelector('[data-agent-login-state="starting"]', { timeout: 10000 });
  eq(fixture.state.loginStartCalls, 1, '点击后启动一次登录流');
  ok(await page.locator('[data-agent-login-btn]').isDisabled(), '等待活链接期间按钮禁用');
  eq(await fixture.openUrls(), [], '等待活链接期间不打开探测留下的死链接');

  fixture.setLoginState({ state: 'waiting', authUrl: LIVE_URL });
  await page.waitForFunction(() => (window.__clabOpenUrls ?? []).length > 0, null, { timeout: 10000 });
  eq(await fixture.openUrls(), [LIVE_URL], '活链接到达后恰好打开一次');
  eq(await page.locator('[data-agent-login-state]').getAttribute('data-agent-login-state'), 'waiting', '状态行进入等待授权');
  await page.waitForTimeout(1700);
  eq(await fixture.openUrls(), [LIVE_URL], '后续轮询不重复打开登录页');

  const probeBefore = fixture.state.probeCalls.length;
  fixture.setLoginState({ state: 'succeeded' });
  await page.waitForSelector('[data-agent-login-state="succeeded"]', { timeout: 10000 }).catch(() => {});
  await page.waitForFunction(() => {
    const pageEl = document.querySelector('[data-agent-detail-page]');
    return !!pageEl && pageEl.textContent.includes('在线');
  }, null, { timeout: 15000 }).catch(() => {});
  ok(fixture.state.probeCalls.length > probeBefore, '登录成功后自动重新检测当前 Agent');
  eq(fixture.state.fullProbeCalls, 0, '登录闭环不触发全量探测');
  ok(fixture.pageErrors.length === 0, '登录流程无页面异常', fixture.pageErrors.join(' | ').slice(0, 160));
  await closeFixture(fixture);
}

// ═══════════════════ [3] 深色 / 英文 / 窄窗 ═══════════════════
group('3. 深色主题、英文界面、窄窗');
{
  const fixture = await startFixture({ theme: 'dark', locale: 'en-US', viewport: { width: 900, height: 800 } });
  const { page } = fixture;
  await openContacts(page, fixture.baseUrl, 'Contacts');
  await page.locator('[data-agent-profile="workbuddy"]').click();
  await page.waitForSelector('[data-agent-detail-page]', { timeout: 15000 });
  await page.waitForSelector('[data-group-agent-check="workbuddy"]', { timeout: 15000 });
  await page.waitForSelector('[data-agent-login-btn]', { timeout: 10000 });
  eq(await page.locator('[data-agent-login-btn]').innerText(), 'Sign in to WorkBuddy', '英文界面登录按钮已本地化');
  const checkText = (await page.locator('[data-group-agent-check="workbuddy"]').innerText()).replace(/\s+/g, ' ');
  ok(checkText.includes('Connection status') && checkText.includes('Latest call'), '连接检查文案已本地化', checkText.slice(0, 100));
  const layout = await page.evaluate(() => {
    const root = document.documentElement;
    const pageEl = document.querySelector('[data-agent-detail-page]');
    const check = document.querySelector('[data-agent-connection-check]');
    const login = document.querySelector('[data-agent-login-btn]');
    return {
      dark: root.classList.contains('dark'),
      pageOverflow: pageEl ? pageEl.scrollWidth - pageEl.clientWidth : -1,
      checkOverflow: check ? check.scrollWidth - check.clientWidth : -1,
      loginWidth: login?.getBoundingClientRect().width ?? 0,
    };
  });
  ok(layout.dark, '深色主题 token 生效');
  ok(layout.pageOverflow <= 1, '900px 窄窗详情页无横向溢出', String(layout.pageOverflow));
  ok(layout.checkOverflow <= 1, '连接检查区无横向溢出', String(layout.checkOverflow));
  ok(layout.loginWidth > 40, '登录按钮在窄窗可见');
  await shot(page, 'workbuddy-unknown-dark-narrow-en');
  ok(fixture.pageErrors.length === 0, '深色/英文/窄窗无页面异常', fixture.pageErrors.join(' | ').slice(0, 160));
  await closeFixture(fixture);
}

console.log(`\n${fail === 0 ? '全部通过' : '存在失败'}：${pass} 通过 / ${fail} 失败`);
if (SHOTS) console.log(`截图目录：${SHOT_DIR}`);
if (fail > 0) {
  console.log('失败项：\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
