/**
 * 响应式与侧栏布局的断言脚本。
 *
 * 逐条断言，不是截图对比。要守住的几件事：
 *
 *  1. 导航条与列表相接，导航条、列表与标题栏同用框架面。
 *  2. **窄屏单栏** —— 列表与内容同一时刻只能有一个在 DOM 里。
 *     用 hidden 只藏不删的话，藏起来的那半截仍在跑副作用、仍能 Tab 到。
 *  3. **返回键只在窄屏出现**。
 *  4. **导航条宽度随宽度收缩**（56 → 48）。
 *  5. **聊天页不再显示 Agent 简介**（agent.description）。
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const DIST = join(process.cwd(), 'dist');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const AGENTS = [
  { id: 'wb', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy', color: '#0EC8A9', description: '这句简介不该出现在聊天页', capabilities: ['chat'], status: { availability: 'ready' } },
  { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', kind: 'cli', icon: 'claude', color: '#D97757', description: '代码审查', capabilities: ['chat'], status: { availability: 'ready' } },
];
const SESSIONS = [{ id: 's1', title: 'WorkBuddy', agent_id: 'wb', kind: 'direct', created_at: new Date().toISOString(), updated_at: new Date().toISOString() }];
const MESSAGES = [{ id: 'm1', role: 'user', created_at: new Date().toISOString(), content: '你好' }];

const server = createServer(async (req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  let file = join(DIST, p);
  let body;
  try { body = await readFile(file); } catch { file = join(DIST, 'index.html'); body = await readFile(file); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await ctx.route('**/api/**', route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (/\/api\/agents/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: [{ modelId: 'm', name: 'M' }] });
  if (/\/api\/check-login/.test(url)) return json({ isLoggedIn: true, method: 'cli' });
  if (/\/api\/sessions\/[^/]+$/.test(url)) return json({ messages: MESSAGES });
  if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
  return json({});
});
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message)));
await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
await page.waitForTimeout(1400);

const checks = [];
const record = (name, actual, expect) => {
  const ok = actual === expect;
  checks.push([name, ok, actual, expect]);
  return ok;
};

const read = () => page.evaluate(() => {
  const nav = document.querySelector('nav');
  const column = document.querySelector('[data-conversation-panel]');
  const main = document.querySelector('main');
  const chat = main?.querySelector('[data-tc-column="chat"]');
  const chatHeader = chat?.querySelector('header');
  return {
    navBg: nav ? getComputedStyle(nav).backgroundColor : null,
    navWidth: nav ? Math.round(nav.getBoundingClientRect().width) : 0,
    navAndListJoined: !!column && !!nav && nav.parentElement === column.parentElement &&
      nav.getBoundingClientRect().right === column.getBoundingClientRect().left,
    titlebarBg: (() => {
      const tb = document.querySelector('[data-titlebar]');
      return tb ? getComputedStyle(tb).backgroundColor : null;
    })(),
    columnBg: column ? getComputedStyle(column).backgroundColor : null,
    chatHeaderBg: chatHeader ? getComputedStyle(chatHeader).backgroundColor : null,
    chatBg: chat ? getComputedStyle(chat).backgroundColor : null,
    columnInDom: !!column,
    mainInDom: !!main,
    backBtn: document.querySelectorAll('button[title="返回消息列表"]').length,
    chatText: document.querySelector('main')?.innerText ?? '',
  };
});

// ── 宽屏 ──
let r = await read();
record('宽屏 导航条与列表相接', r.navAndListJoined, true);
record('宽屏 导航条与列表共用框架面', !!r.navBg && r.navBg === r.columnBg, true);
record('宽屏 列表栏与标题栏同为框架面（不是另一档）', r.columnBg !== r.titlebarBg ? '另一档' : '同框架面', '同框架面');
record('宽屏 会话头部与消息区同色', !!r.chatHeaderBg && r.chatHeaderBg === r.chatBg, true);
record('宽屏 会话头部与列表栏底色分开', !!r.chatHeaderBg && r.chatHeaderBg !== r.columnBg, true);
// 56 = 44px 按钮 + 两侧各 6px 呼吸位（图标 20 后按钮/栏宽同比例收）。
// 与 NavRail 的 w-[56px]、TitleBar 的 railWidth=56 同口径。
record('宽屏 导航条 56px', r.navWidth, 56);
record('宽屏 列表与内容同时在 DOM', String(r.columnInDom && r.mainInDom), 'true');
record('宽屏 没有返回键', r.backBtn, 0);
record('宽屏 聊天页不出现 Agent 简介', r.chatText.includes('这句简介不该出现在聊天页'), false);
// 框架面与内容面必须拉开一档，否则「同色」这件事看不出意义
record('宽屏 框架面与内容面有色差', diffLum(r.columnBg, r.chatBg) > 0, true);

// ── 窄屏：只应有内容 ──
await page.setViewportSize({ width: 820, height: 700 });
await page.waitForTimeout(800);
r = await read();
record('窄屏 列表已从 DOM 移除（打开会话时）', r.columnInDom, false);
record('窄屏 内容仍在', r.mainInDom, true);
record('窄屏 有返回键', r.backBtn, 1);
record('窄屏 导航条 48px', r.navWidth, 48);

// ── 返回 → 只剩列表 ──
await page.locator('button[title="返回消息列表"]').first().click();
await page.waitForTimeout(800);
r = await read();
record('窄屏 返回后内容已从 DOM 移除', r.mainInDom, false);
record('窄屏 返回后列表出现', r.columnInDom, true);
record('窄屏 导航条与列表相接', r.navAndListJoined, true);

// ── 深色下再量一次底色。先切回宽屏并打开会话，
//    否则 main 不在 DOM 里，拿不到内容面的颜色。──
await page.setViewportSize({ width: 1280, height: 800 });
await page.locator('nav button[aria-label="通讯录"]').first().click().catch(() => {});
await page.waitForTimeout(500);
await page.locator('nav button[aria-label="会话"]').first().click();
await page.waitForTimeout(500);
await page.locator('div[role="button"]').filter({ hasText: 'WorkBuddy' }).first().click();
await page.waitForTimeout(800);
await page.emulateMedia({ colorScheme: 'dark' });
await page.waitForTimeout(600);
r = await read();
record('深色 导航条与列表共用框架面', !!r.navBg && r.navBg === r.columnBg, true);
record('深色 列表栏与标题栏同为框架面（不是另一档）', r.columnBg !== r.titlebarBg ? '另一档' : '同框架面', '同框架面');
record('深色 框架面与内容面有色差', diffLum(r.columnBg, r.chatBg) > 0, true);

// ── 设置页有外观分区 ──
await page.setViewportSize({ width: 1280, height: 800 });
await page.waitForTimeout(500);
await page.locator('nav button[aria-label="设置"]').first().click();
await page.waitForTimeout(900);
const hasAppearance = await page.evaluate(() => document.body.innerText.includes('外观'));
record('设置页 有外观分区', hasAppearance, true);
// 设置默认落在「常规」，切到「外观」后再检查选项。
await page.locator('[data-settings-section="appearance"]').first().click();
await page.waitForTimeout(400);
const hasSystem = await page.evaluate(() => document.body.innerText.includes('跟随系统'));
record('设置页 有「跟随系统」选项', hasSystem, true);

// 分屏宽度下，用单行下拉切换分区，给设置正文保留可用空间。
await page.setViewportSize({ width: 478, height: 604 });
const settings = page.locator('[data-settings-modal]');
const sectionNav = settings.locator('[data-settings-jump]');
async function jumpToSection(name) {
  await sectionNav.click();
  await settings.getByRole('option', { name, exact: true }).click();
}
await jumpToSection('常规');
const tabBounds = await sectionNav.boundingBox();
const inputBounds = await settings.locator('[data-user-nickname-input]').boundingBox();
record('分屏设置 导航在正文上方且保持一行', !!tabBounds && !!inputBounds &&
  tabBounds.height < 64 && tabBounds.y + tabBounds.height <= inputBounds.y, true);
record('分屏设置 昵称可编辑且完整显示', !!inputBounds && inputBounds.width >= 120 &&
  inputBounds.x >= 0 && inputBounds.x + inputBounds.width <= 478 &&
  await settings.locator('[data-user-nickname-input]').isEditable(), true);
record('分屏设置 分区选择器占用整行且无横向溢出', !!tabBounds && tabBounds.width > 300 &&
  await settings.evaluate(el => el.scrollWidth <= el.clientWidth), true);
await jumpToSection('外观');
record('分屏设置 切换分区后正文可见', await settings.getByText('跟随系统', { exact: true }).first().isVisible(), true);

/** 两块表面的亮度差。 */
function diffLum(a, b) {
  if (!a || !b) return 0;
  const lum = c => {
    const [r, g, bb] = c.match(/\d+/g).map(Number);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bb;
  };
  return Math.round(Math.abs(lum(a) - lum(b)));
}

let fail = 0;
console.log('\n响应式与侧栏布局：');
for (const [name, ok, actual, expect] of checks) {
  if (!ok) fail++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `\n      实际=${actual}  期望=${expect}`}`);
}
if (errors.length) {
  console.log('页面错误：', errors.slice(0, 3));
  fail++;
}
console.log(`\n结果：${checks.length - fail}/${checks.length} 通过`);
await browser.close(); server.close();
process.exit(fail ? 1 : 0);
