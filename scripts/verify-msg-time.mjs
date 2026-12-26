/**
 * 消息发送时间悬停显隐验证（PRODUCT.md「界面与文案」、DESIGN-SYSTEM.md `.tc-msg-time`）。
 *
 * 守的规则：
 *   1. 用户消息与 Agent 回答的发送时间默认不可见（effective opacity = 0），
 *      不在阅读态常驻；
 *   2. 鼠标移到对应消息上时显示该条时间（YYYY-MM-DD HH:mm，本地时间），
 *      移到别的消息上不误显示；移开后恢复隐藏；
 *   3. 回复操作、用量和时间在同一行一起显隐，键盘聚焦可唤出，鼠标点击后移开仍收起；
 *   4. 显隐前后消息行高度与位置完全不变（opacity 占位，零布局跳动）；
 *   5. 12px + --td-text-color-secondary，不带 aria-label（不污染按钮清单），
 *      深浅主题、390px 窄屏与 reduced-motion 下均成立且无横向溢出。
 *
 * 运行：node scripts/verify-msg-time.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'msg-time');
const CHROME = resolveChromePath();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const failures = [];
let total = 0;
function ok(cond, label, detail) {
  total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

const AGENTS = [
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy',
    color: '#0EC8A9', description: '通用编码助手', capabilities: ['chat'],
    status: { availability: 'ready', version: '1' },
  },
];
const SESSIONS = [
  {
    id: 's1', title: '时间验证会话', agent_id: 'workbuddy', model: 'm', kind: 'direct',
    created_at: new Date(2026, 11, 26, 2, 0, 0).toISOString(),
    updated_at: new Date(2026, 11, 26, 14, 5, 0).toISOString(),
  },
];
const USER_TS = new Date(2026, 11, 26, 2, 13, 0);
const ASSISTANT_TS = new Date(2026, 11, 26, 14, 5, 0);
const pad = n => String(n).padStart(2, '0');
const expectedOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const USER_EXPECTED = expectedOf(USER_TS);
const ASSISTANT_EXPECTED = expectedOf(ASSISTANT_TS);
const ANSWER = '已整理好项目日报，包含今天的改动、待办事项和需要确认的问题。';

const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: '这条用户消息用来验证悬停显示发送时间。', created_at: USER_TS.toISOString() },
  {
    id: 'm2', session_id: 's1', role: 'assistant', content: ANSWER, model: 'm',
    author_agent_id: 'workbuddy', created_at: ASSISTANT_TS.toISOString(), tokens: 1200,
    blocks: [{ id: 'b1', type: 'text', text: ANSWER, state: 'done' }],
  },
  { id: 'm3', session_id: 's1', role: 'user', content: '还有待确认项吗？', created_at: ASSISTANT_TS.toISOString() },
  { id: 'm4', session_id: 's1', role: 'assistant', content: '有两项待确认。', created_at: ASSISTANT_TS.toISOString() },
];

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent((req.url || '/').split('?')[0]);
    if (p === '/') p = '/index.html';
    let file = join(DIST, p);
    let body;
    try { body = await readFile(file); }
    catch { file = join(DIST, 'index.html'); body = await readFile(file); }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });

async function newPage({ theme = 'light', viewport = { width: 1440, height: 900 }, reducedMotion = 'no-preference' } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion });
  await ctx.addInitScript(value => { localStorage.setItem('theme', value); }, theme);
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
  });
  await ctx.route('**/api/**', async route => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (p === '/api/sessions') return json({ sessions: SESSIONS });
    if (p.startsWith('/api/sessions/')) return json({ session: SESSIONS[0], messages: MESSAGES });
    if (p.includes('/api/agents')) return json({ agents: AGENTS });
    if (p === '/api/models') return json({ models: [{ modelId: 'm', name: 'Test Model' }] });
    if (p === '/api/check-login') return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    if (p === '/api/user-profile') return json({ nickname: '', avatar: '' });
    if (p === '/api/memory') return json({ core: '', user: '', skills: [] });
    if (p === '/api/runs/active') return json({ runs: [] });
    return json({});
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => {
    if (m.type() === 'error' && !/Failed to load resource|favicon/i.test(m.text())) errors.push(m.text());
  });
  return { ctx, page, errors };
}

async function measure(page, rowSel) {
  return page.locator(rowSel).evaluate(row => {
    const el = row.querySelector('[data-msg-time]');
    if (!el) return null;
    let eff = 1;
    let cur = el;
    while (cur && cur !== document.documentElement) {
      eff *= parseFloat(getComputedStyle(cur).opacity || '1');
      cur = cur.parentElement;
    }
    const cs = getComputedStyle(el);
    const rowRect = row.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    const probe = document.createElement('span');
    probe.style.color = 'var(--td-text-color-secondary)';
    document.body.appendChild(probe);
    const secondaryColor = getComputedStyle(probe).color;
    probe.remove();
    return {
      text: el.textContent,
      effOpacity: eff,
      fontSize: cs.fontSize,
      tabularNums: cs.fontVariantNumeric.includes('tabular-nums'),
      isSecondaryColor: cs.color === secondaryColor,
      color: cs.color,
      secondaryColor,
      ariaLabel: el.getAttribute('aria-label'),
      dotSep: el.textContent.includes('·') || el.textContent.includes('•'),
      rowTop: rowRect.top,
      rowHeight: rowRect.height,
      timeRight: rect.right,
      timeHeight: rect.height,
    };
  });
}

async function footerState(page) {
  return page.locator('#msg-m2 .tc-actions-assistant').evaluate(bar => {
    const buttons = [...bar.querySelectorAll('button')];
    const usage = bar.querySelector('[data-usage]');
    const time = bar.querySelector('[data-msg-time]');
    const bounds = bar.getBoundingClientRect();
    const sameLine = [...buttons, usage, time].every(node => {
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      return Math.abs(rect.top + rect.height / 2 - bounds.top - bounds.height / 2) < 1 && rect.width > 0;
    });
    return {
      sameLine: sameLine && buttons.length > 0 && bar.scrollWidth <= bar.clientWidth + 1,
      usage: usage?.textContent,
      opacity: Number(getComputedStyle(bar).opacity),
      pointer: getComputedStyle(bar).pointerEvents,
    };
  });
}

try {
  for (const theme of ['light', 'dark']) {
    console.log(`\n[${theme}] 悬停显隐、独立作用域、零布局跳动与颜色令牌`);
    const { ctx, page, errors } = await newPage({ theme });
    await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
    await page.locator('#msg-m1 [data-msg-time]').waitFor();
    await page.locator('#msg-m2 [data-msg-time]').waitFor();
    await page.mouse.move(2, 2);
    await page.waitForTimeout(400);

    const u0 = await measure(page, '#msg-m1');
    const a0 = await measure(page, '#msg-m2');
    ok(u0 && a0, `${theme} 用户与助手两条消息都渲染了时间元素`);
    ok(u0.effOpacity === 0, `${theme} 用户发送时间默认隐藏`, `eff=${u0.effOpacity}`);
    ok(a0.effOpacity === 0, `${theme} 助手发送时间默认隐藏`, `eff=${a0.effOpacity}`);
    const hidden = await footerState(page);
    ok(hidden.opacity === 0 && hidden.pointer === 'none', `${theme} 操作栏默认不可见且不拦截鼠标`);
    if (theme === 'light') await page.locator('#msg-m2').screenshot({ path: join(OUT, 'reply-idle.png') });
    ok(u0.text === USER_EXPECTED && a0.text === ASSISTANT_EXPECTED,
      `${theme} 时间格式为 YYYY-MM-DD HH:mm 且等于各条消息本地时间`, `${u0.text} / ${a0.text}`);
    ok(u0.fontSize === '12px' && u0.isSecondaryColor && u0.tabularNums,
      `${theme} 时间用 12px + secondary 色 + 等宽数字`, `${u0.fontSize} ${u0.color} vs ${u0.secondaryColor}`);
    ok(u0.ariaLabel === null && a0.ariaLabel === null && !u0.dotSep && !a0.dotSep,
      `${theme} 时间不带 aria-label、不含装饰中点`);

    await page.locator('#msg-m1 .tc-bubble-user').hover();
    await page.waitForTimeout(350);
    const u1 = await measure(page, '#msg-m1');
    const aDuringUser = await measure(page, '#msg-m2');
    ok(u1.effOpacity > 0.98, `${theme} 悬停用户气泡显示用户发送时间`, `eff=${u1.effOpacity.toFixed(3)}`);
    ok(aDuringUser.effOpacity < 0.02, `${theme} 悬停用户消息不会带出助手时间`, `eff=${aDuringUser.effOpacity.toFixed(3)}`);
    ok(Math.abs(u1.rowHeight - u0.rowHeight) < 0.5 && Math.abs(u1.rowTop - u0.rowTop) < 0.5 && Math.abs(u1.timeHeight - u0.timeHeight) < 0.5,
      `${theme} 用户时间显示前后行高与位置不变`, `h=${u0.rowHeight}->${u1.rowHeight}`);
    if (theme === 'light') await page.screenshot({ path: join(OUT, 'user-hover-light.png') });

    await page.mouse.move(2, 2);
    await page.waitForTimeout(350);
    ok((await measure(page, '#msg-m1')).effOpacity < 0.02, `${theme} 鼠标移开后用户时间恢复隐藏`);

    await page.locator('#msg-m2').hover({ position: { x: 160, y: 60 } });
    await page.waitForTimeout(350);
    const a1 = await measure(page, '#msg-m2');
    const shown = await footerState(page);
    ok(shown.sameLine && shown.usage === '1.2k tokens' && shown.opacity === 1 && shown.pointer === 'auto',
      `${theme} 操作按钮、用量和时间同一行显示`, JSON.stringify(shown));
    const uDuringAssistant = await measure(page, '#msg-m1');
    ok(a1.effOpacity > 0.98, `${theme} 悬停助手消息显示助手发送时间`, `eff=${a1.effOpacity.toFixed(3)}`);
    ok(uDuringAssistant.effOpacity < 0.02, `${theme} 悬停助手消息不会带出用户时间`, `eff=${uDuringAssistant.effOpacity.toFixed(3)}`);
    ok(Math.abs(a1.rowHeight - a0.rowHeight) < 0.5 && Math.abs(a1.rowTop - a0.rowTop) < 0.5,
      `${theme} 助手时间显示前后行高与位置不变`, `h=${a0.rowHeight}->${a1.rowHeight}`);
    await page.screenshot({ path: join(OUT, `assistant-hover-${theme}.png`) });
    if (theme === 'light') await page.locator('#msg-m2').screenshot({ path: join(OUT, 'reply-hover.png') });

    const copy = page.locator('#msg-m2 .tc-act-btn').first();
    await copy.hover();
    await copy.click();
    ok(await page.evaluate(() => window.copied) === ANSWER, `${theme} 从正文移到操作栏可正常复制`);
    await page.locator('#msg-m4 .tc-bubble-assistant').first().hover();
    await page.waitForTimeout(350);
    ok((await footerState(page)).opacity === 0 && (await measure(page, '#msg-m4')).effOpacity > 0.98,
      `${theme} 悬停另一轮回答只显示该轮操作栏`);
    ok(await page.locator('#msg-m4 [data-usage]').count() === 0, `${theme} 无用量时不显示空值`);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(350);
    ok((await measure(page, '#msg-m2')).effOpacity < 0.02, `${theme} 鼠标移开后助手时间恢复隐藏`);
    ok((await footerState(page)).opacity === 0, `${theme} 鼠标点击后移开仍隐藏整条操作栏`);

    await copy.focus();
    await page.keyboard.press('Tab');
    await page.waitForTimeout(350);
    ok((await measure(page, '#msg-m2')).effOpacity > 0.98, `${theme} 键盘聚焦助手操作按钮时唤出整行`);
    await page.locator('#msg-m1 [data-user-action="copy"]').focus();
    await page.waitForTimeout(350);
    ok((await measure(page, '#msg-m1')).effOpacity > 0.98, `${theme} 键盘聚焦用户操作按钮时 focus-within 唤出时间`);
    await page.evaluate(() => document.activeElement?.blur());
    await page.mouse.move(2, 2);
    await page.waitForTimeout(350);
    ok((await measure(page, '#msg-m1')).effOpacity < 0.02 && (await measure(page, '#msg-m2')).effOpacity < 0.02,
      `${theme} 失焦且鼠标在外时两条时间均隐藏`);

    ok(errors.length === 0, `${theme} 无页面异常与控制台错误`, errors.join(' | '));
    await ctx.close();
  }

  console.log('\n[窄屏 390px 与 reduced-motion]');
  {
    const { ctx, page, errors } = await newPage({
      theme: 'dark', viewport: { width: 390, height: 844 }, reducedMotion: 'reduce',
    });
    await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
    await page.locator('#msg-m2 [data-msg-time]').waitFor();
    await page.mouse.move(1, 1);
    await page.waitForTimeout(300);

    const overflow = await page.evaluate(() => {
      const sc = document.querySelector('[data-chat-scroll]');
      return sc ? sc.scrollWidth - sc.clientWidth : 0;
    });
    ok(overflow <= 1, '390px 窄屏消息区不横向溢出', `overflow=${overflow}px`);
    ok((await measure(page, '#msg-m1')).effOpacity < 0.02 && (await measure(page, '#msg-m2')).effOpacity < 0.02,
      'reduced-motion 下默认仍隐藏时间');

    await page.locator('#msg-m2').hover({ position: { x: 120, y: 50 } });
    await page.waitForTimeout(300);
    const a1 = await measure(page, '#msg-m2');
    ok(a1.effOpacity > 0.98, 'reduced-motion 下悬停仍显示助手时间', `eff=${a1.effOpacity}`);
    ok((await footerState(page)).sameLine, '390px 窄屏下按钮、用量和时间仍在同一行');
    await page.screenshot({ path: join(OUT, 'assistant-hover-narrow.png') });
    await page.mouse.move(1, 1);
    await page.waitForTimeout(300);
    ok((await measure(page, '#msg-m2')).effOpacity < 0.02, 'reduced-motion 下移开鼠标时间恢复隐藏');
    ok(errors.length === 0, '窄屏场景无页面异常与控制台错误', errors.join(' | '));
    await ctx.close();
  }
} finally {
  await browser.close();
  server.close();
}

console.log(`\n消息时间悬停验证：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.error('失败项：\n - ' + failures.join('\n - '));
  process.exit(1);
}
