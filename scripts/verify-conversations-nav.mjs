/**
 * 会话导航与项目筛选回归（独立项目页并入「会话」后的新口径）。
 *
 * 守的规则（对应 PRODUCT.md「会话与项目」）：
 *   1. 主导航首项为「会话」，不再有「聊天」或「项目」入口，共七个入口；
 *   2. 会话主搜索框能按项目路径/目录名关键词同时过滤在线会话与本机会话；
 *   3. 筛选弹层「项目」页签支持项目搜索与选择，生效后显示可移除筛选标签；
 *   4. 旧 `/projects` 落到 `/`；`/projects/:id` 重定向到带 `?project=<path>` 的会话列表；
 *      带 `task` 的旧任务链接直接进入任务会话工作区，返回键回到项目筛选后的会话列表。
 *   5. 来回切换本机会话时，正文和输入框一起切换，草稿互不串用。
 *
 * 运行：node scripts/verify-conversations-nav.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'conversations-nav');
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

const CLAB_DIR = 'D:\\clab';
const ASSISTANT_DIR = 'D:\\assistant-workspace';
const AGENTS = [{
  id: 'a1', name: 'WorkBuddy', vendor: 'v', kind: 'sdk', icon: 'workbuddy',
  color: '#0EC8A9', description: 'x', capabilities: ['chat'],
  status: { availability: 'ready', version: '1' },
}];
const PROJECTS = [
  { id: 'p-clab', name: 'clab', path: CLAB_DIR },
  { id: 'p-assistant', name: 'assistant-workspace', path: ASSISTANT_DIR },
];
const SESSIONS = [
  {
    id: 's1', title: '重构会话导航', agent_id: 'a1', model: 'm1', kind: 'chat',
    project_id: 'p-clab', cwd: CLAB_DIR, created_at: new Date().toISOString(),
    updated_at: new Date(Date.now() - 38 * 60000).toISOString(), messageCount: 1,
  },
  {
    id: 's2', title: '整理研究资料', agent_id: 'a1', model: 'm1', kind: 'chat',
    project_id: 'p-assistant', cwd: ASSISTANT_DIR, created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(), messageCount: 2, preview: '已核对三份研究资料。',
  },
];
const LOCAL_ROWS = [
  {
    conv_key: 'lc1', title: '本机历史 Clab 讨论', agent: 'zcode', project_dir: CLAB_DIR,
    archived: 0, updated_at: new Date().toISOString(),
  },
  {
    conv_key: 'lc2', title: '本机历史论文笔记', agent: 'zcode', project_dir: ASSISTANT_DIR,
    preview: '已核对三份研究资料。',
    archived: 0, updated_at: new Date().toISOString(),
  },
  {
    conv_key: 'lc3', title: '归档的讨论', agent: 'zcode', project_dir: CLAB_DIR,
    archived: 1, updated_at: new Date().toISOString(),
  },
];
const TASK = { id: 't-1', title: '任务一', status: 'running', runs: [{ id: 'r1', sessionId: 's1' }] };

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

async function newPage({ viewport = { width: 1440, height: 900 }, theme = 'light' } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const sessions = [...SESSIONS, { ...SESSIONS[0], id: 's3', title: '整理发版清单',
    archived_at: new Date().toISOString(), preview: '已核对本次更新和回滚步骤。' }];
  const localRows = structuredClone(LOCAL_ROWS);
  await ctx.addInitScript(value => { localStorage.setItem('theme', value); }, theme);
  await ctx.route('**/api/**', async route => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    const includePreview = u.searchParams.get('includePreview') === '1';
    if (p === '/api/sessions') return json({ sessions: includePreview ? sessions : sessions.map(({ preview, ...s }) => s) });
    if (p === '/api/sessions/s3/archive' && route.request().method() === 'PATCH') {
      const s = sessions.find(row => row.id === 's3');
      s.archived_at = route.request().postDataJSON().archived ? new Date().toISOString() : null;
      return json({ archivedAt: s.archived_at });
    }
    if (p === '/api/sessions/s1/preview') return json({ at: SESSIONS[0].updated_at,
      text: '已将**项目筛选**合并到会话列表。现在可以按照项目名称、工作目录和最近的聊天内容快速查找会话。' });
    if (p === '/api/library/live') return json({ enabled: [], items: [] });
    if (p === '/api/library/conversations/lc1/preview') return json({ text: '本机历史的最近一条消息' });
    if (p === '/api/sessions/s1' || p === '/api/sessions/s2' || p === '/api/sessions/s3') {
      const s = sessions.find(item => p.endsWith(`/${item.id}`));
      return json({ session: s, messages: [] });
    }
    if (p === '/api/projects') return json({ projects: PROJECTS });
    if (p === '/api/projects/p-clab/tasks') return json({ tasks: [TASK] });
    if (p === '/api/projects/p-clab/task-workspaces') {
      return json({ tasks: [{ id: 't-1', title: '任务一', sessionId: 's1', status: 'running' }] });
    }
    if (p === '/api/library/stats') {
      return json({ byAgent: [{ agent: 'zcode' }], projects: PROJECTS.map(pr => ({ project_dir: pr.path })) });
    }
    if (p === '/api/library/conversations') {
      const project = u.searchParams.get('project');
      const q = (u.searchParams.get('q') || '').toLowerCase();
      const archived = u.searchParams.get('archived');
      const rows = localRows.filter(row =>
        (row.conv_key !== 'lc3' || archived === '1' || u.searchParams.get('localHistory') === '1') &&
        (archived === null || row.archived === Number(archived)) &&
        (!project || (project === '__unassigned__' ? !row.project_dir : row.project_dir === project)) &&
        (!q || row.title.toLowerCase().includes(q) || (row.project_dir || '').toLowerCase().includes(q)));
      return json({ conversations: includePreview ? rows : rows.map(({ preview, ...s }) => s), total: rows.length });
    }
    const local = localRows.find(row => p === '/api/library/conversations/' + row.conv_key ||
      p === '/api/library/conversations/' + row.conv_key + '/continue');
    if (local) {
      if (route.request().method() === 'PATCH') {
        local.archived = Number(route.request().postDataJSON().archived);
        return json({ conversation: local });
      }
      if (p.endsWith('/continue')) return json({
        key: local.conv_key, draftId: 'local-' + local.conv_key, agentId: 'a1',
        cwd: local.project_dir, native: true, missingCwd: false,
        nativePermission: local.conv_key === 'lc1' ? 'bypassPermissions' : undefined,
      });
      const messages = [{ seq: 1, role: 'user', content: '**内容 ' + local.conv_key + '**', ts: Date.now() },
        { seq: 2, role: 'assistant', content: '请看 [演示](demo.html) 和 [同一份文件](demo.html)。', ts: Date.now() }];
      if (local.conv_key === 'lc1') {
        for (let i = 3; i < 15; i += 2) {
          messages.push({ seq: i, role: 'user', content: '下一步做什么？', ts: Date.now() },
            { seq: i + 1, role: 'assistant', content: '接下来核对项目清单。', ts: Date.now() });
        }
      }
      return json({ conversation: { ...local, message_count: messages.length }, messages,
        page: { olderBefore: null, newerFrom: null } });
    }
    if (p === '/api/runs/active') return json({ runs: [] });
    if (p.includes('/api/agents')) return json({ agents: AGENTS });
    if (p === '/api/models') return json({ models: [] });
    if (p === '/api/check-login') return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    if (p === '/api/user-profile') return json({ nickname: '', avatar: '' });
    if (p === '/api/memory') return json({ core: '', user: '', skills: [] });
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

const liveIds = page => page.locator('[data-conversation-item]').evaluateAll(els =>
  els.map(el => el.getAttribute('data-conversation-item')));

try {
  // ══════════ [1] 主导航：会话取代聊天，项目入口移除 ══════════
  console.log('\n[1] 主导航标签与入口数量');
  {
    const { ctx, page, errors } = await newPage();
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.locator('[data-nav-rail]').waitFor();
    await page.waitForTimeout(500);
    const labels = await page.locator('[data-nav-rail] button').evaluateAll(els =>
      els.map(el => el.getAttribute('aria-label')));
    ok(labels[0] === '会话', '导航首项为「会话」', JSON.stringify(labels));
    ok(!labels.includes('聊天') && !labels.includes('项目'), '不再有「聊天」「项目」入口');
    const expected = ['会话', '需要我', '通讯录', '记忆', '用量与性能', '扩展', '共享模型', '知识库', '设置'];
    ok(JSON.stringify(labels) === JSON.stringify(expected), '导航入口名称和顺序一致', JSON.stringify(labels));
    ok(errors.length === 0, '控制台与页面无错误', errors.slice(0, 2).join(' | '));
    await page.screenshot({ path: join(OUT, '01-light-home.png') });
    const row = page.locator('[data-conversation-item="s1"]');
    const card = page.locator('[data-conversation-preview]');
    const requests = [];
    page.on('request', req => {
      if (req.url().includes('/api/sessions/s1')) requests.push(new URL(req.url()).pathname);
    });
    const before = page.url();
    await row.locator('.tc-sidebar-row-title').hover();
    await page.mouse.move(800, 500);
    await page.waitForTimeout(400);
    ok(!requests.length && !await card.count(), '快速经过不预取消息也不闪卡');
    await row.locator('.tc-sidebar-row-title').hover();
    await card.getByText('已将项目筛选', { exact: false }).waitFor({ timeout: 5000 });
    const box = await card.boundingBox();
    const item = await row.boundingBox();
    const text = await card.innerText();
    ok(box.x >= item.x + item.width && box.x + box.width <= page.viewportSize().width &&
      ['重构会话导航', '分钟前', 'clab', '本地'].every(s => text.includes(s)), '预览在行右侧，展示标题、相对时间、项目和设备');
    ok(requests.join() === '/api/sessions/s1/preview' && page.url() === before,
      '预览只请求摘要，不打开会话');
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(OUT, '05-hover.png'), clip: {
      x: Math.max(0, item.x - 12), y: Math.max(0, item.y - 105), width: box.x + box.width - item.x + 52, height: box.height + 160,
    } });
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached' });
    await row.locator('[data-agent-hover-anchor]').hover();
    await page.waitForTimeout(440);
    ok(!await card.count() && !!await page.locator('[role="tooltip"][aria-label*="资料卡"]').count(), '头像只显示 Agent 名片');
    await row.locator('.tc-sidebar-row-title').hover();
    await card.waitFor();
    await row.locator('.tc-conversation-row-actions button').first().hover();
    await card.waitFor({ state: 'detached' });
    ok(!await card.count(), '移到行内操作按钮后预览收起');
    await row.locator('.tc-sidebar-row-title').hover();
    await card.waitFor();
    await row.locator('.tc-sidebar-row-title').click({ button: 'right' });
    await page.locator('[data-menu-item="pin"]').waitFor({ timeout: 5000 });
    ok(!await card.count(), '右键菜单与悬停预览不重叠');
    await ctx.close();
  }

  // ══════════ [2] 主搜索框按项目目录名搜索（在线 + 本机历史） ══════════
  console.log('\n[2] 搜索项目关键词过滤会话');
  {
    const { ctx, page, errors } = await newPage();
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    const search = page.getByRole('textbox', { name: '搜索会话或项目' });
    await search.waitFor();
    await search.fill('assistant-workspace');
    await page.waitForTimeout(600);

    const ids = await liveIds(page);
    ok(ids.length === 1 && ids[0] === 's2', '在线会话只保留该项目目录下的 s2', JSON.stringify(ids));
    const localText = await page.locator('[data-local-conversations]').innerText();
    for (const selector of ['[data-conversation-item="s2"]', '[data-local-conversation="lc2"]']) {
      const item = page.locator(selector);
      const summary = item.locator('.tc-sidebar-row-summary');
      const visible = await item.innerText();
      ok(await summary.count() === 1 && await summary.innerText() === '已核对三份研究资料。' &&
        !/WorkBuddy|zcode|assistant-workspace/i.test(visible),
        `${selector} 未打开时就有正文摘要，不拼接 Agent 或目录`, visible.replace(/\n/g, ' / '));
    }
    ok(localText.includes('本机历史论文笔记') && !localText.includes('本机历史 Clab 讨论'),
      '本机历史同样按项目目录关键词收敛', localText.replace(/\n/g, ' / '));

    await search.fill('');
    await page.waitForTimeout(500);
    const allIds = await liveIds(page);
    ok(allIds.includes('s1') && allIds.includes('s2'), '清空搜索后在线会话恢复', JSON.stringify(allIds));
    ok(errors.length === 0, '控制台与页面无错误', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  // ══════════ [3] 筛选弹层按项目筛选 + 可移除标签 ══════════
  console.log('\n[3] 项目筛选弹层与筛选标签');
  {
    const { ctx, page, errors } = await newPage();
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.locator('[data-conversation-filter-toggle]').click();
    const pop = page.locator('[data-conversation-filters]');
    await pop.waitFor();
    await pop.getByRole('button', { name: '项目', exact: true }).click();
    await pop.getByRole('textbox', { name: '搜索项目' }).fill('assistant');
    await pop.getByRole('button', { name: 'assistant-workspace', exact: true }).click();

    ok(await pop.count() === 0, '选择项目后筛选弹层关闭');
    const chips = page.locator('[data-conversation-filter-chips]');
    await chips.waitFor();
    ok((await chips.innerText()).includes('assistant-workspace'), '出现项目筛选标签', (await chips.innerText()).trim());

    await page.waitForTimeout(500);
    const ids = await liveIds(page);
    ok(ids.length === 1 && ids[0] === 's2', '筛选后只显示该项目下的在线会话', JSON.stringify(ids));
    const localText = await page.locator('[data-local-conversations]').innerText();
    ok(localText.includes('本机历史论文笔记') && !localText.includes('本机历史 Clab 讨论'),
      '筛选后本机历史同样只保留该项目');
    await page.screenshot({ path: join(OUT, '02-project-filtered.png') });

    await chips.getByRole('button', { name: /清除筛选/ }).first().click();
    await page.waitForTimeout(400);
    ok(await chips.count() === 0, '移除筛选标签后标签消失');
    const restored = await liveIds(page);
    ok(restored.includes('s1') && restored.includes('s2'), '移除筛选后两个项目会话都恢复');
    ok(errors.length === 0, '控制台与页面无错误', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  // ══════════ [4] 旧 /projects 链接兼容 ══════════
  console.log('\n[4] 旧 /projects 链接重定向');
  {
    const { ctx, page, errors } = await newPage();
    await page.goto(base + '/projects', { waitUntil: 'networkidle' });
    await page.waitForURL(u => u.pathname === '/', { timeout: 10000 });
    ok(new URL(page.url()).pathname === '/', '/projects 重定向到会话列表 `/`');

    await page.goto(base + '/projects/p-clab', { waitUntil: 'networkidle' });
    await page.waitForURL(u => u.searchParams.get('project') === CLAB_DIR, { timeout: 10000 });
    ok(new URL(page.url()).searchParams.get('project') === CLAB_DIR, '/projects/:id 带上该项目路径筛选');
    await page.waitForTimeout(400);
    const ids = await liveIds(page);
    ok(ids.length === 1 && ids[0] === 's1', '重定向后只显示该项目的会话', JSON.stringify(ids));
    ok(await page.locator('[data-conversation-filter-chips]').innerText().then(t => t.includes('clab')),
      '页面显示 clab 项目筛选标签');

    await page.goto(base + '/projects/p-clab?task=t-1', { waitUntil: 'networkidle' });
    await page.waitForURL(u => u.pathname === '/chat/s1' && u.searchParams.get('task') === 't-1', { timeout: 10000 });
    await page.locator('[data-project-task-switcher]').waitFor({ timeout: 10000 });
    ok(true, '带 task 的旧链接直接进入任务会话并显示任务切换条');

    await page.locator('[data-project-task-switcher]').getByRole('button', { name: /项目任务/ }).click();
    await page.waitForURL(u => u.pathname === '/' && u.searchParams.get('project') === CLAB_DIR, { timeout: 10000 });
    ok(new URL(page.url()).searchParams.get('project') === CLAB_DIR, '任务条「返回」回到该项目筛选后的会话列表');
    ok(errors.length === 0, '控制台与页面无错误', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  // ══════════ [5] 深色主题与窄屏布局 ══════════
  console.log('\n[5] 深色主题与窄屏可用性');
  {
    const { ctx, page, errors } = await newPage({ theme: 'dark', viewport: { width: 1440, height: 900 } });
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.locator('[data-conversation-filter-toggle]').click();
    await page.locator('[data-conversation-filters]').getByRole('button', { name: '项目', exact: true }).click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(OUT, '03-dark-filter-popover.png') });

    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.waitForTimeout(600);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    ok(overflow <= 1, '390px 窄屏无横向溢出', `超出 ${overflow}px`);
    await page.screenshot({ path: join(OUT, '04-narrow-dark-390.png') });
    const target = page.locator('[data-conversation-item="s1"] .tc-sidebar-row-title');
    await target.hover({ timeout: 5000 });
    const card = page.locator('[data-conversation-preview]');
    await card.getByText('已将项目筛选', { exact: false }).waitFor({ timeout: 5000 });
    await page.waitForTimeout(200);
    const bb = await card.boundingBox();
    ok(bb.x >= 0 && bb.y >= 0 && bb.x + bb.width <= 390 && bb.y + bb.height <= 800,
      '深色窄窗的会话卡片保持在视口内');
    await page.screenshot({ path: join(OUT, '06-hover-narrow-dark.png') });
    ok(errors.length === 0, '控制台与页面无错误', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }
  console.log('\n[6] 反复切换本机会话');
  {
    const { ctx, page, errors } = await newPage();
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: '本机会话', exact: true }).click();
    const detail = page.locator('[data-library-detail]');
    await page.screenshot({ path: join(OUT, '07-local-summaries.png') });
    await page.locator('[data-local-conversation="lc1"] .tc-sidebar-row-title').hover();
    await page.locator('[data-conversation-preview]').getByText('本机历史的最近一条消息').waitFor();
    ok(!await detail.count(), '悬停本机历史只显示摘要');
    const composer = page.locator('[data-local-composer]');
    const input = composer.locator('t-chat-sender textarea');
    for (const [i, key] of ['lc1', 'lc2', 'lc1', 'lc2'].entries()) {
      await page.locator(`[data-local-conversation="${key}"] .tc-task-row`).click();
      await detail.locator('[data-library-message]').filter({ hasText: '内容 ' + key }).first().waitFor();
      await input.waitFor();
      ok(await composer.locator(':scope > .tc-chat-composer').count() === 1 &&
        await composer.locator(':scope > :not(.tc-chat-composer), [data-quota-hint]').count() === 0,
        `${key} 输入框上方没有常驻续接或额度提示`);
      if (i === 0) {
        const permission = composer.locator('[data-permission-mode-select]');
        const currentMode = () => permission.evaluate(el => el.querySelector('input')?.value || el.innerText);
        ok((await currentMode()).includes('默认'), '原会话完全访问不会自动提权');
        await permission.click();
        const menu = page.locator('.permission-select-popup:visible');
        await menu.getByText(/脱敏摘要续聊/).waitFor();
        const original = menu.locator('.t-select-option').filter({ hasText: '原会话' });
        ok(await original.count() === 1 && (await original.innerText()).includes('完全访问'), '权限菜单说明续接方式并标明原权限');
        await page.screenshot({ path: join(OUT, 'local-permissions.png'), animations: 'disabled' });
        await original.click();
        await menu.waitFor({ state: 'hidden' });
        ok((await currentMode()).includes('完全访问') && !await composer.getByText('将接续原会话').count(), '手动选择原权限后输入框仍无常驻提示');
      }
      ok(await detail.count() === 1 && await composer.count() === 1 &&
        await detail.locator('[data-panel-header-title] h1').innerText() === LOCAL_ROWS.find(r => r.conv_key === key).title,
        `第 ${i + 1} 次打开只显示 ${key} 的正文和输入框`);
      ok(await input.inputValue() === (i < 2 ? '' : '草稿 ' + key), `${key} 使用自己的草稿`);
      if (i < 2) await input.fill('草稿 ' + key);
    }
    ok(await input.getAttribute('placeholder') === '输入消息...', '本机续聊沿用单聊占位文案');
    const sidebar = page.locator('[data-sidebar-toggle]');
    await page.setViewportSize({ width: 945, height: 780 });
    await sidebar.click();
    await page.locator('[data-local-conversations]').waitFor({ state: 'hidden' });
    const localBox = await composer.locator('t-chat-sender').boundingBox();
    ok(localBox.width === 720 && await sidebar.getAttribute('aria-expanded') === 'false',
      '收起左栏后本机输入框使用完整聊天列宽');
    await sidebar.click();
    await page.locator('[data-local-conversations]').waitFor();
    ok(await input.inputValue() === '草稿 lc2', '展开左栏保留本机草稿');
    await page.setViewportSize({ width: 1440, height: 900 });
    ok(await detail.locator('[data-answer-markdown]').count() === 2 &&
      await detail.locator('[data-answer-document-card]').count() === 1, '本机问答渲染富文本，同一路径只显示一张文件卡');
    ok(await detail.locator('[data-chat-status]').count() === 1 && await detail.locator('[data-chat-more]').count() === 1 &&
      await detail.locator('.tc-bubble-user').count() === 1 && await detail.locator('[data-msg-header]').count() === 1 &&
      await detail.locator('.tc-actions [data-msg-time]').count() === 2, '本机顶栏、气泡、署名和时间沿用普通会话组件');
    const tab = name => page.getByRole('group', { name: '会话列表', exact: true }).getByRole('button', { name, exact: true });
    // A late reply to the previous selection must not replace the visible thread.
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/library/conversations/lc1**', async route => { await gate; await route.fallback(); });
    const pending = page.waitForRequest(req => req.url().endsWith('/lc1/continue'));
    await page.locator('[data-local-conversation="lc1"] .tc-task-row').click();
    await pending;
    await page.locator('[data-local-conversation="lc2"] .tc-task-row').click();
    await detail.locator('[data-library-message]').filter({ hasText: '内容 lc2' }).waitFor();
    release();
    await page.waitForLoadState('networkidle');
    ok(await detail.count() === 1 && await input.inputValue() === '草稿 lc2', '快速切换后忽略上条会话的延迟响应');
    const panel = page.locator('[data-conversation-panel]');
    ok(await tab('会话').count() === 1 && await tab('本机会话').count() === 1 && !await tab('已归档').count() &&
      !await panel.locator('[data-local-conversation="lc3"]').count(), '侧栏只有会话和本机会话，本机列表排除归档记录');
    const openArchive = async () => {
      await page.locator('[data-nav-rail] button[aria-label="设置"]').click();
      await page.locator('[data-settings-section="archived"]').click();
    };
    const archive = page.locator('[data-archived-chats]');
    const saved = archive.locator('[data-conversation-item="s3"]');
    const native = archive.locator('[data-local-conversation="lc3"]');
    await openArchive();
    await saved.waitFor();
    await native.waitFor();
    ok(await archive.locator('[data-conversation-item], [data-local-conversation]').count() === 2 &&
      !await archive.locator('[data-conversation-panel]').count(), '设置统一列出两类归档记录');
    await page.screenshot({ path: join(OUT, '08-settings-archive.png') });
    const search = archive.getByRole('textbox', { name: '搜索已归档会话' });
    await search.fill('归档的讨论');
    await native.waitFor();
    ok(!await saved.count(), '归档内搜索只显示匹配的记录');
    await native.locator('.tc-task-row').click();
    await detail.getByText('归档的讨论', { exact: true }).waitFor();
    ok(await detail.count() === 1 && !await archive.count() && !await panel.locator('[data-local-conversation="lc3"]').count(),
      '查看已归档本机记录时关闭设置，侧栏仍隐藏该记录');
    await tab('会话').click();
    await page.locator('[data-local-conversation="lc1"]').waitFor();
    ok(await detail.count() === 0 && await composer.count() === 0, '回到会话列表时一并卸载正文和输入框');
    await openArchive();
    await native.waitFor();
    await page.setViewportSize({ width: 390, height: 780 });
    await page.screenshot({ path: join(OUT, '09-settings-archive-narrow.png') });
    ok(await archive.evaluate(el => el.scrollWidth <= el.clientWidth + 1), '窄窗归档列表无横向溢出');
    await saved.getByRole('button', { name: '取消归档' }).click();
    await saved.waitFor({ state: 'hidden' });
    await native.getByRole('button', { name: '取消归档' }).click();
    await archive.getByText('没有已归档的会话').waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-settings-close]').click();
    await panel.locator('[data-conversation-item="s3"]').waitFor();
    ok(!await panel.locator('[data-local-conversation="lc3"]').count(), '恢复本机导入记录后不挤入普通会话列表');
    await tab('本机会话').click();
    await panel.locator('[data-local-conversation="lc3"]').waitFor();
    ok(!await archive.count(), '取消归档后两类记录都回到各自的列表');
    ok(errors.length === 0, '切换时没有页面错误', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }
  console.log('\n[7] 会话底色与滚动');
  for (const [theme, transparency] of [['light', 0], ['dark', 0], ['light', 50], ['dark', 50]]) {
    const { ctx, page, errors } = await newPage({ theme });
    await ctx.addInitScript(t => localStorage.setItem('clab.transparency', String(t)), transparency);
    const pane = page.locator('[data-tc-column="chat"]');
    const color = () => pane.evaluate(el => getComputedStyle(el).backgroundColor);
    const glass = transparency ? 'glass=1' : '';
    await page.goto(base + '/chat/s1?' + glass, { waitUntil: 'networkidle' });
    await pane.locator('[data-chat-composer]').waitFor();
    const expected = await color();
    await page.goto(base + '/?conversation=lc1&' + glass, { waitUntil: 'networkidle' });
    await pane.locator('[data-local-composer] t-chat-sender').waitFor();
    const bottomGap = () => pane.locator('[data-chat-scroll]').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    ok(await bottomGap() <= 1, '续聊输入框加载后可看到最后的回答');
    const flat = await pane.evaluate(col => {
      const scroll = col.querySelector('[data-chat-scroll]');
      const composer = col.querySelector('[data-chat-composer]');
      const clear = node => {
        for (; node && node !== col; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.backgroundImage !== 'none') return false;
        }
        return node === col;
      };
      return clear(scroll) && !composer.querySelector(':scope > [role=status]') && clear(composer.querySelector('.tc-chat-composer')) &&
        scroll.getBoundingClientRect().bottom === composer.getBoundingClientRect().top &&
        col.querySelector('[data-msg-list]').clientWidth === composer.querySelector('t-chat-sender').clientWidth;
    });
    ok(flat && expected.startsWith(transparency ? 'rgba(' : 'rgb(') && await color() === expected,
      `${theme} 透明度 ${transparency}% 正文和输入区共用普通聊天底色与列宽`, await color());
    if (!transparency) await pane.screenshot({ path: join(OUT, 'local-' + theme + '.png') });
    if (theme === 'light' && !transparency) {
      await pane.getByRole('button', { name: '跳转问答轮次' }).click();
      await pane.getByRole('button', { name: '跳到第 1 轮问答' }).click();
      const jump = pane.locator('[data-jump-latest]');
      await jump.waitFor();
      const button = await jump.boundingBox();
      const box = await pane.boundingBox();
      ok(Math.abs(button.x + button.width / 2 - box.x - box.width / 2) < 1, '本机轮次跳转后回到最新按钮水平居中');
      await jump.click();
      await jump.waitFor({ state: 'hidden' });
      await page.setViewportSize({ width: 1440, height: 705 });
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-chat-scroll]');
        return el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
      }, undefined, { timeout: 3000 });
      ok(await bottomGap() <= 1, '回到最新后改变窗口高度仍贴底');
    }
    ok(!errors.length, '切换会话没有渲染错误', errors[0]);
    await ctx.close();
  }
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log(`失败 ${failures.length} 项：`);
  for (const f of failures) console.log(`  · ${f}`);
}
console.log(`截图目录：${OUT}`);
process.exit(failures.length ? 1 : 0);
