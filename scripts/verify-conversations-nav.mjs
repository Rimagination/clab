/**
 * 会话导航与项目筛选回归（独立项目页并入「会话」后的新口径）。
 *
 * 守的规则（对应 PRODUCT.md「会话与项目」）：
 *   1. 主导航首项为「会话」，不再有「聊天」或「项目」入口，共七个入口；
 *   2. 会话主搜索框能按项目路径/目录名关键词同时过滤在线会话与本机会话；
 *   3. 筛选弹层「项目」页签支持项目搜索与选择，生效后显示可移除筛选标签；
 *   4. 旧 `/projects` 落到 `/`；`/projects/:id` 重定向到带 `?project=<path>` 的会话列表；
 *      带 `task` 的旧任务链接直接进入任务会话工作区，返回键回到项目筛选后的会话列表。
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
    updated_at: new Date().toISOString(), messageCount: 0,
  },
  {
    id: 's2', title: '整理研究资料', agent_id: 'a1', model: 'm1', kind: 'chat',
    project_id: 'p-assistant', cwd: ASSISTANT_DIR, created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(), messageCount: 0,
  },
];
const LOCAL_ROWS = [
  {
    conv_key: 'lc1', title: '本机历史 Clab 讨论', agent: 'zcode', project_dir: CLAB_DIR,
    archived: 0, updated_at: new Date().toISOString(),
  },
  {
    conv_key: 'lc2', title: '本机历史论文笔记', agent: 'zcode', project_dir: ASSISTANT_DIR,
    archived: 0, updated_at: new Date().toISOString(),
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
  await ctx.addInitScript(value => { localStorage.setItem('theme', value); }, theme);
  await ctx.route('**/api/**', async route => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (p === '/api/sessions') return json({ sessions: SESSIONS });
    if (p === '/api/sessions/s1' || p === '/api/sessions/s2') {
      const s = SESSIONS.find(item => p.endsWith(`/${item.id}`));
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
      const rows = LOCAL_ROWS.filter(row =>
        (!project || (project === '__unassigned__' ? !row.project_dir : row.project_dir === project)) &&
        (!q || row.title.toLowerCase().includes(q) || (row.project_dir || '').toLowerCase().includes(q)));
      return json({ conversations: rows, total: rows.length });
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
    ok(labels.length === 8, '导航共八个入口', `实得 ${labels.length}`);
    ok(errors.length === 0, '控制台与页面无错误', errors.slice(0, 2).join(' | '));
    await page.screenshot({ path: join(OUT, '01-light-home.png') });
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
    ok(errors.length === 0, '控制台与页面无错误', errors.slice(0, 2).join(' | '));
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
