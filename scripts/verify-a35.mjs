/**
 * A35 十一条反馈的浏览器验证。
 *
 *   [1] 顶部不再有「正在输入…」
 *   [2] 消息头部：logo + Agent 名，正文另起一行
 *   [3] 执行过程不再是卡片（步骤时间线）
 *   [4] 模型 / 权限选择器点击不描边
 *   [5] 输入框附件：菜单两项 / 选中出 chip / 清空
 *   [6] 右键选区：拦下原生菜单并浮出「复制 / 引用」
 *   [7] 滑杆：两根默认刻度 / 拖动出数值气泡 / 统一恢复默认含透明度
 *   [8] 群设置：底部按钮钉在面板底边（不漂移）+ 移出入口可见
 *   [9] 控制台无错误
 *
 * 全离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具。
 * 运行：node scripts/verify-a35.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = process.env.CLAB_UI_CHECK_DIST || join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check');
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const AGENTS = [
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy',
    color: '#0EC8A9', description: '通用编码与自动化助手', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.4.1' },
    permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] },
  },
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous', kind: 'acp', icon: 'hermes',
    color: '#7C5CFF', description: '长任务编排', capabilities: ['chat'],
    status: { availability: 'ready', version: '0.9.0' },
    permissionSupport: { enforced: ['default'] },
  },
];
const MODELS = [{ modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '均衡' }];
const SESSIONS = [
  { id: 's1', title: 'WorkBuddy', agent_id: 'workbuddy', model: 'claude-sonnet-4-5', kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString() },
  { id: 's2', title: '研发小组', agent_id: null, model: null, kind: 'group', agent_ids: '["workbuddy","hermes"]', orchestration: 'relay', created_at: new Date().toISOString() },
];

const now = Date.now();
const ANSWER = '这是回答的第一行文字，用来量一下它和 logo 的相对位置。\n\n第二段继续说明。';

const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: '看看目录', created_at: new Date(now - 6e4).toISOString() },
  {
    id: 'm2', session_id: 's1', role: 'assistant', content: ANSWER, model: 'claude-sonnet-4-5',
    author_agent_id: 'workbuddy', created_at: new Date(now).toISOString(),
    blocks: [
      { id: 'b1', type: 'thinking', text: '先看看环境。', state: 'done', format: 'raw', startedAt: now - 5000, endedAt: now - 3000 },
      { id: 'b2', type: 'tool', toolId: 't1', name: 'Bash', status: 'completed', input: { command: 'ls', description: '列出目录' }, output: 'a\nb', startedAt: now - 2500, endedAt: now - 1300 },
      { id: 'b3', type: 'text', text: ANSWER, state: 'done' },
    ],
  },
  { id: 'm3', session_id: 's2', role: 'user', content: '群里问一句', created_at: new Date(now - 6e4).toISOString() },
  {
    id: 'm4', session_id: 's2', role: 'assistant', content: '群聊回答。', model: 'claude-sonnet-4-5',
    author_agent_id: 'workbuddy', created_at: new Date(now).toISOString(),
    blocks: [{ id: 'b4', type: 'text', text: '群聊回答。', state: 'done' }],
  },
];

const failures = [];
const checks = { total: 0 };
function ok(cond, label, detail) {
  checks.total++;
  if (cond) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    let file = join(DIST, p);
    let body;
    try {
      body = await readFile(file);
    } catch {
      file = join(DIST, 'index.html');
      body = await readFile(file);
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const ATTACH_FILE = join(ROOT, '.tmp', 'a35-attach.txt');
await writeFile(ATTACH_FILE, 'attachment fixture\n', 'utf8');

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const errors = [];

async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  await ctx.route('**/api/**', async route => {
    const req = route.request();
    const url = req.url();
    const pathname = new URL(url).pathname;
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/chat')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
    if (url.includes('/api/permission-response')) return json({ ok: true });
    if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
    if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/^\/api\/agents\/[^/]+\/models$/.test(pathname)) return json({ models: MODELS, selectable: true });
    if (/\/api\/models/.test(url)) return json({ models: MODELS });
    if (/^\/api\/sessions\/[^/]+$/.test(pathname)) {
      const id = pathname.split('/').at(-1);
      return json({ session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0], messages: MESSAGES.filter(m => m.session_id === id) });
    }
    if (pathname === '/api/sessions') return json({ sessions: SESSIONS });
    if (pathname.endsWith('/forwards')) return json({ forwards: [] });
    if (pathname === '/api/runs/active') return json({ runs: [], researchSessionIds: [] });
    return json({});
  });
  return { ctx, page };
}

// ============= [1] 顶部不再有「正在输入…」 =============
console.log('\n[1] 会话头部不再有「正在输入…」');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);

  const text = await page.evaluate(() => document.body.innerText);
  ok(!text.includes('正在输入'), '页面文字里没有「正在输入」', text.includes('正在输入') ? '仍存在' : '已移除');
  ok(text.includes('WorkBuddy'), '头部仍显示会话名（删的只是那枚假徽标）');
  await ctx.close();
}

// ============= [2] 消息头部：logo + Agent 名，正文换行 =============
console.log('\n[2] 消息头部：logo + Agent 名，正文另起一行');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);

  const geo = await page.evaluate(() => {
    const header = document.querySelector('[data-msg-header]');
    const answer = document.querySelector('.tc-answer');
    if (!header || !answer) return { missing: true };
    const h = header.getBoundingClientRect();
    const a = answer.getBoundingClientRect();
    const name = header.querySelector('[data-msg-agent]');
    const model = name?.nextElementSibling;
    return {
      missing: false,
      text: header.innerText,
      headerBottom: h.bottom,
      answerTop: a.top,
      headerLeft: h.left,
      answerLeft: a.left,
      headerHasAvatar: !!header.querySelector('[data-agent-avatar]'),
      secondaryModel: model?.textContent.includes('Claude Sonnet') &&
        getComputedStyle(model).color !== getComputedStyle(name).color &&
        Number(getComputedStyle(model).fontWeight) < Number(getComputedStyle(name).fontWeight),
    };
  });
  ok(!geo.missing, '消息头部与正文都存在');
  if (!geo.missing) {
    ok(geo.headerHasAvatar, '头部里有 Agent logo');
    ok(geo.text.includes('WorkBuddy'), 'logo 后面是 Agent 名（不是模型名）', geo.text.replace(/\n/g, ' '));
    ok(geo.secondaryModel, '模型名紧随 Agent 名，使用次要颜色和更细的字重');
    ok(geo.answerTop >= geo.headerBottom - 1, '正文在头部下方（不再与 logo 同一行）', `answerTop ${Math.round(geo.answerTop)} ≥ headerBottom ${Math.round(geo.headerBottom)}`);
    ok(Math.abs(geo.answerLeft - geo.headerLeft) < 2, '正文与头部左对齐（整宽）', `${Math.round(geo.answerLeft)} vs ${Math.round(geo.headerLeft)}`);
  }
  await ctx.close();
}

// ============= [3] 执行过程去卡片化 =============
console.log('\n[3] 执行过程：步骤时间线，不再是卡片');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);

  // 2026-11-22：单聊过程回合整轮交给 ProcessFlow，旧 `[data-steps-bar]` /
  // `[data-tool-step]` 已退役。这里钉新流程的摘要行与步骤行，断言的仍是
  // 原来那件事：步骤是行式时间线，不是卡片。
  const bar = page.locator('[data-flow-summary]');
  if (await bar.count()) await bar.first().click();
  await page.waitForTimeout(300);

  const shape = await page.evaluate(() => {
    const step = document.querySelector('[data-flow-row]');
    if (!step) return { missing: true };
    const head = step.querySelector('.pf-step-head') ?? step;
    const cs = getComputedStyle(head);
    return {
      missing: false,
      icon: !!step.querySelector('.pf-ico'),
      cards: step.querySelectorAll('.tc-card').length,
      bg: cs.backgroundColor,
      radius: cs.borderTopLeftRadius,
    };
  });
  ok(!shape.missing, '存在步骤节点（ProcessFlow 的 data-flow-row）');
  if (!shape.missing) {
    ok(shape.icon, '每个步骤有类型图标（图标即状态载体，圆点退役）');
    ok(shape.cards === 0, '步骤内部没有卡片容器（.tc-card 数为 0）', String(shape.cards));
    ok(shape.bg === 'rgba(0, 0, 0, 0)', '步骤行本身透明（没有底色方块）', shape.bg);
    // 流程行沿用行式外观：无底色无描边，6px 圆角只为 hover 底色留形
    ok(shape.radius === '6px', '步骤行行式外观（6px 圆角仅 hover 底色用）', shape.radius);
  }

  await page.screenshot({ path: join(OUT, 'a35-steps.png'), fullPage: false });
  await ctx.close();
}

// ============= [4] 选择器点击不描边 =============
console.log('\n[4] 模型 / 权限选择器：点击不描边');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);

  const read = () => page.evaluate(() => {
    const el = document.querySelector('[data-permission-mode-select] .t-input')
      || document.querySelector('[data-permission-mode-select] .t-select__wrap')
      || document.querySelector('[data-permission-mode-select]');
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { border: cs.borderColor, shadow: cs.boxShadow, outline: cs.outlineStyle };
  });

  const before = await read();
  ok(!!before, '找到权限选择器');

  const trigger = page.locator('[data-permission-mode-select]').first();
  await trigger.click();
  await page.waitForTimeout(350);
  const after = await read();

  ok(!!after, '点击后仍能读到选择器');
  if (before && after) {
    ok(after.border === before.border, '点击后边框颜色不变（没有品牌色描边）', `${after.border}`);
    ok(after.shadow === 'none' || after.shadow === before.shadow, '没有多出焦点光晕', after.shadow);
    ok(after.outline === 'none' || after.outline === before.outline, '没有浏览器焦点环', after.outline);
  }
  await page.keyboard.press('Escape');
  await ctx.close();
}

// ============= [5] 附件按钮 =============
console.log('\n[5] 输入框附件：菜单 / chip / 清空');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1?glass=1', { waitUntil: 'networkidle' });
  const composer = page.locator('[data-chat-composer]');
  const cleanSurround = await composer.evaluate(wrapper => {
    const surfaces = [wrapper, wrapper.querySelector('.tc-chat-composer')];
    return surfaces.every(surface => {
      if (!surface) return false;
      const style = getComputedStyle(surface);
      return style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none' &&
        style.backdropFilter === 'none' && ['::before', '::after'].every(pseudo => {
          const layer = getComputedStyle(surface, pseudo);
          return layer.content === 'none' || layer.content === 'normal';
        });
    });
  });
  ok(cleanSurround, '输入框外围直接使用聊天背景');
  const scrollBottom = () => page.locator('[data-chat-scroll]').evaluate(el => el.getBoundingClientRect().bottom);
  const composerTop = () => composer.evaluate(el => el.getBoundingClientRect().top);
  ok(await scrollBottom() <= await composerTop() + 1, '消息滚动区在输入框上方结束');
  const waitForLatest = () => page.waitForFunction(() => {
    const scroll = document.querySelector('[data-chat-scroll]');
    return scroll && scroll.scrollTop > 0 && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1;
  });
  await page.locator('[data-msg-list]').evaluate(list => { list.style.minHeight = '1600px'; });
  await waitForLatest();
  await page.locator('[data-chat-scroll]').evaluate(scroll => { scroll.scrollTop = 0; });
  const jump = page.getByRole('button', { name: '回到最新', exact: true });
  const roundAndCentered = await jump.evaluate(button => {
    const { left, width, height } = button.getBoundingClientRect();
    const composer = document.querySelector('.tc-chat-composer').getBoundingClientRect();
    const radius = parseFloat(getComputedStyle(button).borderTopLeftRadius);
    return width === 32 && height === 32 && radius >= width / 2 &&
      Math.abs(left + width / 2 - (composer.left + composer.width / 2)) <= 1 &&
      !!button.querySelector('svg') && !button.textContent.trim();
  });
  ok(roundAndCentered, '回到最新是与输入框水平居中的 32px 圆形箭头按钮');
  await jump.click();
  await waitForLatest();
  ok(await jump.count() === 0, '点击回到最新后贴底并隐藏按钮');
  await page.waitForTimeout(900);

  const toggle = page.locator('[data-attach-toggle]');
  ok(await toggle.count() === 1, '输入框里有附件按钮');

  await toggle.click();
  await page.waitForTimeout(250);
  const menu = await page.evaluate(() => {
    const m = document.querySelector('[data-attach-menu]');
    if (!m) return null;
    return {
      kinds: [...m.querySelectorAll('[data-attach-kind]')].map(b => b.getAttribute('data-attach-kind')),
      text: m.innerText,
    };
  });
  ok(!!menu, '点开有菜单');
  if (menu) {
    ok(['image','file','folder'].every(kind => menu.kinds.includes(kind)), '菜单有独立的图片、文件和文件夹入口', menu.kinds.join(','));
    ok(/图片/.test(menu.text) && /文档/.test(menu.text) && /视频/.test(menu.text), '文件项写明支持图片 / 文档 / 视频');
  }

  await page.setInputFiles('[data-attach-input="file"]', ATTACH_FILE);
  await page.waitForTimeout(300);
  const chips = await page.evaluate(() => {
    const box = document.querySelector('[data-attachments]');
    if (!box) return null;
    return [...box.querySelectorAll('[data-attachment]')].map(el => ({
      name: el.getAttribute('data-attachment'),
      kind: el.getAttribute('data-attachment-kind'),
    }));
  });
  ok(!!chips && chips.length === 1, '选中文件后出现 1 颗附件 chip', JSON.stringify(chips));
  if (chips && chips[0]) ok(chips[0].kind === 'file', 'chip 标了类型', chips[0].kind);
  await waitForLatest();
  ok(await scrollBottom() <= await composerTop() + 1, '添加附件后仍停在最新消息，输入框与滚动区相接');

  await page.locator('[data-attach-clear]').click();
  await page.waitForTimeout(200);
  ok(await page.locator('[data-attachments]').count() === 0, '「清空」后附件条消失');
  await ctx.close();
}

// ============= [5b] 附件随消息发出 =============
console.log('\n[5b] 附件随消息发出（端到端）');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);

  await page.setInputFiles('[data-attach-input="file"]', ATTACH_FILE);
  await page.waitForTimeout(250);

  const ta = page.locator('textarea').first();
  await ta.fill('看下这个附件');
  const request = page.waitForRequest(req => new URL(req.url()).pathname === '/api/chat' && req.method() === 'POST');
  await page
    .locator('t-chat-sender button, [class*="chat-input__actions"] button')
    .last()
    .click({ timeout: 5000 });
  await page.waitForTimeout(900);

  const sent = await page.evaluate(() => {
    const bubbles = [...document.querySelectorAll('.tc-bubble-user')];
    const last = bubbles[bubbles.length - 1];
    return last ? last.innerText : null;
  });
  ok(!!sent && sent.includes('看下这个附件'), '用户气泡带着正文发出', String(sent).slice(0, 40));
  ok((await request).postDataJSON().message.includes('\n\n[附件]\n- a35-attach.txt'), '发给 Agent 的消息仍包含附件路径');
  ok(await page.locator('[data-user-attachments]').getByText('a35-attach.txt').count() === 1, '发送后用文件卡片显示文件名');
  ok(await page.locator('[data-attachments]').count() === 0, '发送后附件条自动清空');
  await ctx.close();
}

// ============= [5c] A93：浏览器粘贴剪贴板图片 =============
console.log('\n[5c] A93：粘贴剪贴板图片');
{
  const { ctx, page } = await newPage();
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBb8AAAAASUVORK5CYII=';
  const cachedName = `${'a'.repeat(32)}.png`;
  const imagePath = join(ROOT, 'chat-attachments', cachedName);
  const legacyName = 'paste-1795941369621-mjw1dd.png';
  const bytes = Buffer.from(png, 'base64');
  let fail = true;
  let uploaded;
  let saved;
  await page.addInitScript(() => {
    window.clab = { getApiToken: async () => 'fixture-auth', setTheme: () => {} };
  });
  await ctx.route('**/api/chat/attachment-image/*', async route => {
    const filename = new URL(route.request().url()).pathname.split('/').at(-1);
    if (route.request().headers()['x-clab-token'] !== 'fixture-auth' || ![cachedName, legacyName].includes(filename)) {
      return route.fulfill({ status: 401 });
    }
    return route.fulfill({ contentType: 'image/png', body: bytes });
  });
  await ctx.route(url => url.pathname === '/api/chat', async route => {
    const { clientMessageId, message } = route.request().postDataJSON();
    saved = { id: clientMessageId, session_id: 's1', role: 'user', content: message, created_at: new Date().toISOString() };
    return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"done"}\n\n' });
  });
  await ctx.route(url => url.pathname === '/api/sessions/s1', route => route.fulfill({ json: {
    session: SESSIONS[0],
    messages: [...MESSAGES.filter(m => m.session_id === 's1'), {
      id: 'legacy-attachment', session_id: 's1', role: 'user', created_at: new Date().toISOString(),
      content: `旧截图\n\n[附件]\n- C:\\Users\\Test\\AppData\\Local\\Temp\\clab-paste\\${legacyName}`,
    }, ...(saved ? [saved] : [])],
  } }));
  await ctx.route('**/api/chat/pasted-image', async route => {
    if (fail) return route.fulfill({ json: { path: null } });
    uploaded = route.request().postDataBuffer();
    return route.fulfill({ json: { path: imagePath } });
  });
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.locator('t-chat-sender').waitFor({ timeout: 8000 });

  /* paste 是 composed 事件，监听挂在 <t-chat-sender> 宿主上也能收到
     —— 但**合成事件必须自己带 `composed: true`**，否则它不会穿过
     shadow 边界，宿主上的监听器收不到，探针会误判成「没接管」。 */
  const pasteImage = () =>
    page.evaluate(png => {
      const el = document.querySelector('t-chat-sender');
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], 'shot.png', { type: 'image/png' }));
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    }, png);
  const pasteText = () =>
    page.evaluate(() => {
      const el = document.querySelector('t-chat-sender');
      const dt = new DataTransfer();
      dt.setData('text/plain', '粘贴的纯文字');
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    });

  ok(await pasteImage(), '粘贴图片时输入区接管事件（不落到默认行为）');

  const failedNotice = page.getByText('图片保存失败，请重新粘贴', { exact: true });
  await failedNotice.waitFor({ timeout: 5000 });
  ok(await failedNotice.isVisible(), '落盘失败时提示重试');
  ok(await page.locator('[data-attachments]').count() === 0, '落盘失败时不产生半截 chip');
  ok(!(await pasteText()), '粘贴纯文字不拦截（照常进 textarea）');

  fail = false;
  await pasteImage();
  const preview = page.locator('[data-attachment-kind="image"] img');
  await preview.waitFor({ timeout: 5000 });
  await page.waitForFunction(() => document.querySelector('[data-attachment-kind="image"] img')?.naturalWidth > 0);
  ok(uploaded?.equals(bytes), '浏览器完整上传剪贴板图片的字节');
  ok(await preview.isVisible() && await page.locator('t-chat-sender [slot="inner-header"] img').count() === 1,
    '粘贴后在输入卡内显示图片缩略图');
  await page.locator('[data-attach-clear]').click();
  await page.locator('[data-attachments]').waitFor({ state: 'hidden' });
  await page.setInputFiles('[data-attach-input="file"]', { name: 'picked.png', mimeType: 'image/png', buffer: bytes });
  const picked = page.locator('[data-attachment-kind="image"] img[alt="picked.png"]');
  const imageViewer = page.locator('.t-image-viewer__modal-pic');
  await picked.click();
  await imageViewer.waitFor();
  await page.keyboard.press('Escape');
  await imageViewer.waitFor({ state: 'hidden' });
  await page.locator('textarea').first().fill('请看这张截图');
  const sent = page.waitForRequest(request => request.url().endsWith('/api/chat') && request.method() === 'POST');
  await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last().click({ timeout: 5000 });
  const payload = (await sent).postDataJSON();
  ok(Object.values(payload).some(value => typeof value === 'string' && value.includes(imagePath)),
    '发送消息时包含原主机上的图片路径');
  const inline = page.locator(`[data-message-id="${payload.clientMessageId}"]`);
  const sentImage = inline.locator('[data-user-attachments] img');
  await sentImage.waitFor();
  await page.waitForFunction(id => document.querySelector(`[data-message-id="${id}"] [data-user-attachments] img`)?.naturalWidth > 0,
    payload.clientMessageId);
  ok((await inline.locator('.tc-bubble-user').innerText()) === '请看这张截图', '发送后显示图片和原文，气泡不显示附件路径');
  await sentImage.click();
  await imageViewer.waitFor();
  await page.keyboard.press('Escape');
  await imageViewer.waitFor({ state: 'hidden' });
  await page.reload();
  await sentImage.waitFor();
  const legacyImage = page.locator('#msg-legacy-attachment [data-user-attachments] img');
  await legacyImage.waitFor();
  ok(await sentImage.isVisible() && await legacyImage.isVisible(),
    '重新打开会话后可以看到新图和仍在磁盘上的旧截图');

  await page.setInputFiles('[data-attach-input="file"]', { name: 'attachment-only.png', mimeType: 'image/png', buffer: bytes });
  await page.locator('[data-send-ready]').waitFor();
  const imageOnlySent = page.waitForRequest(req => new URL(req.url()).pathname === '/api/chat' && req.method() === 'POST');
  await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last().click();
  const imageOnlyId = (await imageOnlySent).postDataJSON().clientMessageId;
  const imageOnlyMessage = page.locator(`[data-message-id="${imageOnlyId}"]`);
  await imageOnlyMessage.locator('[data-user-attachments] img').waitFor();
  ok(await imageOnlyMessage.locator('.tc-bubble-user').count() === 0, '可以只发送图片，无需输入正文');
  await ctx.close();
}

// ============= [6] 右键选区 =============
console.log('\n[6] 右键选区：拦下原生菜单并浮出工具条');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);

  const res = await page.evaluate(() => {
    // 正文在 ChatMarkdown 的 shadow DOM 里，必须选到里面的文本节点 ——
    // 选外层自定义元素时 Selection.toString() 是空串，组件会当成「没有选区」。
    const host = document.querySelector('.chat-markdown t-chat-md-content');
    const sr = host && host.shadowRoot;
    if (!sr) return { missing: true, reason: 'no shadowRoot' };
    const walker = document.createTreeWalker(sr, NodeFilter.SHOW_TEXT);
    let node = null;
    while ((node = walker.nextNode())) {
      if ((node.textContent || '').trim().length > 8) break;
    }
    if (!node) return { missing: true, reason: 'no text node' };
    const raw = node.textContent;
    const lead = raw.length - raw.trimStart().length;
    const range = document.createRange();
    range.setStart(node, lead);
    range.setEnd(node, lead + Math.min(8, raw.trim().length));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const rect = range.getBoundingClientRect();
    const ev = new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, composed: true,
      clientX: Math.round(rect.left + 6), clientY: Math.round(rect.top + 6), button: 2,
    });
    // 在 host 上派发（它在 light DOM 里），事件能正常冒泡到 document
    const notCanceled = host.dispatchEvent(ev);
    return { missing: false, notCanceled, text: sel.toString(), x: Math.round(rect.left + 6) };
  });
  ok(!res.missing, '找到正文块');
  ok(res.notCanceled === false, '右键被拦下（原生菜单不会盖住工具条）', String(res.notCanceled));

  await page.waitForTimeout(250);
  const bar = await page.evaluate(() => {
    const el = document.querySelector('[data-selection-toolbar]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { text: el.innerText, top: r.top, left: r.left, visible: r.width > 0 && r.height > 0 };
  });
  ok(!!bar && bar.visible, '工具条出现在页面上');
  if (bar) {
    ok(/复制/.test(bar.text) && /引用/.test(bar.text), '工具条含「复制 / 引用」', bar.text.replace(/\n/g, ' '));
    ok(Math.abs(bar.left - res.x) < 120, '工具条跟着鼠标位置出现（不是固定角落）', `left ${Math.round(bar.left)} vs click ${res.x}`);
  }
  await page.screenshot({ path: join(OUT, 'a35-contextmenu.png') });
  await ctx.close();
}

// ============= [7] 滑杆：刻度 / 气泡 / 统一恢复默认 =============
console.log('\n[7] 滑杆：默认刻度 + 拖动数值 + 统一恢复默认');
{
  const { ctx, page } = await newPage();
  // A66 起光斑默认关闭，两根光斑滑杆只在开关打开时渲染。这组要数「三个滑杆」
  // 与两根默认刻度，所以先种一份「已打开」的偏好（等价于用户去过设置页）。
  await ctx.addInitScript(() => {
    localStorage.setItem('clab.glow', JSON.stringify({ enabled: true, size: null, brightness: null }));
  });
  await page.goto(base + '/settings?glass=1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);
  // A28 之后设置默认落在「我的资料」，透明度与光斑滑杆在「外观」分区。
  await page.locator('[data-settings-section="appearance"]').first().click();
  await page.waitForTimeout(400);

  const ranges = await page.evaluate(() =>
    [...document.querySelectorAll('input[type="range"]')].map(el => el.getAttribute('aria-label'))
  );
  ok(ranges.length >= 3, '三个滑杆都在', ranges.join(' / '));
  ok(ranges.includes('界面透明度') && ranges.includes('光斑大小') && ranges.includes('光斑亮度'), '透明度 / 大小 / 亮度齐全');

  const ticks = await page.evaluate(() =>
    [...document.querySelectorAll('[data-range-tick]')].map(el => ({
      label: el.getAttribute('data-range-tick'),
      left: el.style.left,
    }))
  );
  ok(ticks.length === 2, '光斑两个滑杆各有一根默认刻度', JSON.stringify(ticks));
  ok(ticks.every(t => t.left && t.left !== '0%'), '刻度落在默认值处（不是端点）');

  // 拖动 = 聚焦 + 改值；气泡只在拖动 / 聚焦时出现
  const size = page.locator('input[aria-label="光斑大小"]');
  await size.focus();
  await size.fill('600');
  await page.waitForTimeout(250);
  const bubble = await page.evaluate(() => {
    // i18n pilot：`data-range-bubble` 改挂稳定语义 id（`glow-size`），
    // 不再用可见文案当锚点 —— 中英文切换时同一个断言继续成立。
    const el = document.querySelector('[data-range-bubble="glow-size"]');
    return el ? el.innerText.trim() : null;
  });
  ok(bubble === '600px', '拖动时浮出精确数值气泡', String(bubble));

  const bright = page.locator('input[aria-label="光斑亮度"]');
  await bright.focus();
  await bright.fill('150');
  await page.waitForTimeout(250);
  const bubble2 = await page.evaluate(() => {
    const el = document.querySelector('[data-range-bubble="glow-brightness"]');
    return el ? el.innerText.trim() : null;
  });
  ok(bubble2 === '150%', '亮度滑杆也有数值气泡', String(bubble2));

  await page.screenshot({ path: join(OUT, 'a35-sliders.png') });

  // 把透明度也弄脏，再点统一的「恢复默认」
  const tr = page.locator('input[aria-label="界面透明度"]');
  await tr.focus();
  await tr.fill('80');
  await page.waitForTimeout(250);
  const trBubble = await page.evaluate(() => {
    const el = document.querySelector('[data-range-bubble="transparency"]');
    return el ? el.innerText.trim() : null;
  });
  ok(trBubble === '80%', '透明度滑杆也有数值气泡', String(trBubble));

  await page.locator('[data-ui-prefs-reset]').click();
  await page.waitForTimeout(350);

  const after = await page.evaluate(() => ({
    tr: document.querySelector('input[aria-label="界面透明度"]')?.value,
    size: document.querySelector('input[aria-label="光斑大小"]')?.value,
    bright: document.querySelector('input[aria-label="光斑亮度"]')?.value,
    inlineSize: document.documentElement.style.getPropertyValue('--tc-glow-size').trim(),
    inlineBright: document.documentElement.style.getPropertyValue('--tc-glow-brightness').trim(),
    stored: localStorage.getItem('clab.glow'),
  }));
  ok(after.tr === '28', '「恢复默认」把界面透明度一起还原（28）', String(after.tr));
  ok(after.size === '440' && after.bright === '100', '两个光斑参数也回到设计值', `${after.size} / ${after.bright}`);
  ok(after.inlineSize === '' && after.inlineBright === '', '光斑内联值被移除（跟随主题）', `${after.inlineSize}|${after.inlineBright}`);
  ok(!/size":\s*\d/.test(after.stored || ''), '落盘里 size 已清成 null', String(after.stored));
  await ctx.close();
}

// ============= [8] 群设置：两个危险操作竖排、跟着内容滚 + 移出入口 =============
console.log('\n[8] 群设置：危险操作竖排且跟随内容滚动');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s2', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);

  await page.locator('[data-chat-more]').first().click();
  const remove = page.locator('[data-settings-remove-member]');
  await remove.first().waitFor();
  ok((await remove.count()) >= 2, '群设置每位成员都有移出入口');
  const opacity = await remove.first().evaluate(el => Number(getComputedStyle(el).opacity));
  ok(opacity >= 0.4, '群设置的移出按钮常驻可见', String(opacity));

  const layout = await page.evaluate(() => {
    const panel = document.querySelector('[data-group-settings] aside');
    const clear = document.querySelector('[data-clear-messages]');
    const profile = panel?.querySelector('[data-group-profile]');
    const footer = document.querySelector('[data-settings-footer]');
    if (!panel || !clear || !profile || !footer) return null;
    const p = panel.getBoundingClientRect();
    const c = clear.getBoundingClientRect();
    const n = profile.getBoundingClientRect();
    const f = footer.getBoundingClientRect();
    const scroller = panel.querySelector('div.overflow-y-auto');
    return {
      clear: { x: Math.round(c.x), y: Math.round(c.y), w: Math.round(c.width), h: Math.round(c.height) },
      hasExit: !!panel.querySelector('[data-exit-group]'),
      profileBottom: Math.round(n.bottom),
      footerPosition: getComputedStyle(footer).position,
      scrollable: !!scroller && scroller.scrollHeight > scroller.clientHeight + 1,
      footerVisible: f.top >= p.top - 1 && f.bottom <= p.bottom + 1,
    };
  });

  ok(!!layout, '群设置面板与清空记录按钮都在');
  if (layout) {
    ok(!layout.hasExit, '群设置不重复提供删除群聊的入口');
    ok(
      layout.footerPosition !== 'sticky' && layout.footerPosition !== 'fixed',
      '操作区不再钉在面板底边（跟随内容滚动）',
      layout.footerPosition
    );
    ok(
      layout.clear.y >= layout.profileBottom,
      '清空记录按钮位于「群资料」下方',
      `profile.bottom=${layout.profileBottom} clear.y=${layout.clear.y}`
    );
    // 需要往下滚才看得到：内容超出一屏时，按钮初始不能落在可视区内
    ok(
      layout.footerVisible === !layout.scrollable,
      layout.scrollable ? '内容超一屏时按钮不在首屏（要滚动才看到）' : '内容未超一屏时按钮直接可见',
      `scrollable=${layout.scrollable} visible=${layout.footerVisible}`
    );
  }

  // 滚到底：按钮真的能出现
  const scrolled = await page.evaluate(() => {
    const panel = document.querySelector('[data-group-settings] aside');
    const scroller = panel?.querySelector('div.overflow-y-auto');
    if (!scroller) return null;
    scroller.scrollTop = scroller.scrollHeight;
    return scroller.scrollTop;
  });
  await page.waitForTimeout(250);
  const clearVisible = await page.evaluate(() => {
    const panel = document.querySelector('[data-group-settings] aside');
    const clear = document.querySelector('[data-clear-messages]');
    if (!panel || !clear) return null;
    const p = panel.getBoundingClientRect();
    const e = clear.getBoundingClientRect();
    return e.top >= p.top - 1 && e.bottom <= p.bottom + 1;
  });
  ok(scrolled !== null, '找到面板滚动容器');
  ok(clearVisible === true, '滚到底后「删除聊天记录」完整可见', String(clearVisible));

  await page.screenshot({ path: join(OUT, 'a35-group-settings.png') });
  await ctx.close();
}

// ============= [9] 控制台 =============
console.log('\n[9] 控制台');
ok(errors.length === 0, '无控制台错误', errors.slice(0, 3).join(' | ') || '0 条');

await browser.close();
server.close();

console.log(`\n结果：${checks.total - failures.length}/${checks.total} 通过`);
if (failures.length) {
  console.log('失败项：');
  failures.forEach(f => console.log('  - ' + f));
  process.exit(1);
}
