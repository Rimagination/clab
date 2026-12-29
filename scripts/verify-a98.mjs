/**
 * A98 记忆面板作用域切换的浏览器验证。
 *
 *   [1] 默认是「全局」作用域，标题明确写「（全局）」
 *   [2] 切到某个项目：核心记忆换成该项目那份，标题变「（本项目）」
 *   [3] 保存时请求体带 scope=project + cwd（不是偷偷写全局）
 *   [4] 切到另一个项目：读到空（隔离在界面上也成立）
 *   [5] 切回全局：拿到的是全局那份，不是刚才项目的
 *   [6] 检索请求带 cwd（否则会把别的项目的记忆搜出来）
 *   [7] 记忆页和记忆设置只呈现记忆内容
 *
 * 全离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具。
 * 运行：node scripts/verify-a98.mjs（需先 npm run build）
 */
import { pickEnum } from './lib/enum-select.mjs';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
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

const PA = 'E:/proj/ProjA';
const PB = 'E:/proj/ProjB';

const PROJECTS = [
  { id: 'p1', path: PA, name: 'ProjA', sessionCount: 2, created_at: '', last_opened_at: '', memory: null },
  { id: 'p2', path: PB, name: 'ProjB', sessionCount: 1, created_at: '', last_opened_at: '', memory: null },
];

const GLOBAL_STATS = {
  coreTokens: 12, coreBudget: 800, userTokens: 6, userBudget: 500,
  skillCount: 1, skillTokens: 10, indexedDocs: 3,
};

const BASE = {
  core: '# 全局记忆\n统一 2 空格缩进',
  user: '# 画像\n偏好中文',
  skills: [{ name: 'g1', title: '全局技能', tokens: 10 }],
  stats: GLOBAL_STATS,
  project: null,
};

const PAYLOADS = {
  [PA]: {
    ...BASE,
    project: {
      cwd: PA, key: 'proja-11112222', name: 'ProjA',
      core: '# A 项目\n用 pnpm，禁止 npm',
      skills: [{ name: 'pa', title: 'A 项目技能', tokens: 8 }],
      stats: { key: 'proja-11112222', exists: true, coreTokens: 9, coreBudget: 800, skillCount: 1, skillTokens: 8 },
    },
  },
  [PB]: {
    ...BASE,
    project: {
      cwd: PB, key: 'projb-33334444', name: 'ProjB',
      core: '',
      skills: [],
      stats: { key: 'projb-33334444', exists: false, coreTokens: 0, coreBudget: 800, skillCount: 0, skillTokens: 0 },
    },
  },
};

let total = 0;
const failures = [];
function ok(cond, label, detail) {
  total++;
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

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));

const captured = { put: [], search: [], memorySearch: [], reviews: [], resolutions: [], projectReferences: 0 };
const MANY_PROJECTS = [PA, ...Array.from({ length: 36 }, (_, index) => `D:/workspace/projects/sample-${index + 1}`)];
const SAMPLE = [
  { id: 'saved-1', status: 'active', type: 'decision', scope: 'project', scope_key: PA,
    claim: '项目文档先写结论，再附上可复查的来源。', recorded_at: Date.UTC(2026, 10, 23) },
  { id: 'saved-2', status: 'active', type: 'preference', scope: 'user', scope_key: null,
    claim: '日常协作优先使用中文，技术名词保留原文。', recorded_at: Date.UTC(2026, 10, 22) },
  { id: 'candidate-1', status: 'candidate', type: 'procedure', scope: 'project', scope_key: PA,
    claim: '提交项目改动前先运行受影响的局部验证。', recorded_at: Date.UTC(2026, 10, 25) },
];
const CONFLICT = {
  id: 'conflict-1',
  a: { ...SAMPLE[0], id: 'conflict-a', claim: '项目周报每周五下午整理。' },
  b: { ...SAMPLE[0], id: 'conflict-b', claim: '项目周报每周一上午整理。', recorded_at: Date.UTC(2026, 10, 27) },
};

await ctx.route('**/api/**', async route => {
  const req = route.request();
  const url = req.url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  const method = req.method();
  const parsed = new URL(url);

  if (parsed.pathname === '/api/library/stats') return json({ projects: MANY_PROJECTS.map(project_dir => ({ project_dir })) });
  if (parsed.pathname.startsWith('/api/library/conversations/')) return json({
    conversation: { conv_key: 'test:origin', title: '项目讨论', source: 'test', message_count: 0 }, messages: [],
  });
  if (parsed.pathname === '/api/memory/project') return json({ available: true, payload: {
    approved_memories: [{ title: '构建统一使用 pnpm。', text: '构建统一使用 pnpm。' }], pending_count: 0,
  } });
  if (parsed.pathname === '/api/memory/project/references') {
    captured.projectReferences++;
    return json({ documents: [{ source: '迁入的项目 Wiki', name: '最近工作', text: '旧版自动摘录' }], recent_handoff: null });
  }
  if (parsed.pathname === '/api/memory/local-agents') return json({ documents: [{ source: 'Codex', name: 'MEMORY.md', text: '本机约定' }] });
  if (parsed.pathname === '/api/memstore/summary') return json({ byStatus: { candidate: SAMPLE.filter(m => m.status === 'candidate').length } });
  if (parsed.pathname === '/api/memstore/conflicts') return json({ conflicts: captured.resolutions.length ? [] : [CONFLICT] });
  if (parsed.pathname.endsWith('/resolve') && method === 'POST') {
    captured.resolutions.push(req.postDataJSON());
    return json({ ok: true });
  }
  if (parsed.pathname === '/api/memstore') {
    const q = parsed.searchParams.get('q');
    const type = parsed.searchParams.get('type');
    const status = parsed.searchParams.get('status');
    captured.memorySearch.push({ q, type, status });
    return json({ memories: SAMPLE.filter(m => m.status === status && (!q || m.claim.includes(q)) && (!type || m.type === type)) });
  }
  if (parsed.pathname.startsWith('/api/memstore/') && parsed.pathname.endsWith('/evidence')) {
    return json({ evidence: [{ source_kind: 'conversation', conv_key: 'test:origin', msg_seq: 1, quote: '这条约定来自项目讨论。' }] });
  }
  if (parsed.pathname.endsWith('/approve') && method === 'POST') {
    captured.reviews.push(parsed.pathname);
    SAMPLE.find(m => m.id === 'candidate-1').status = 'active';
    return json({ ok: true });
  }

  if (url.includes('/api/projects') && method === 'GET') return json({ projects: PROJECTS });

  if (url.includes('/api/memory/search')) {
    captured.search.push(JSON.parse(req.postData() || '{}'));
    return json({ hits: [
      { key: 'core', kind: 'core', title: '项目记忆样例', snippet: '统一使用 pnpm' },
      { key: 'skill', kind: 'skill', title: '技能检索样例', snippet: 'pnpm deploy' },
    ] });
  }

  if (/\/api\/memory(\?|$)/.test(url) && !url.includes('/search') && !url.includes('/skills')) {
    if (method === 'PUT') {
      const body = JSON.parse(req.postData() || '{}');
      captured.put.push(body);
      if (body.user !== undefined) BASE.user = body.user;
      return json({
        ok: true,
        core: { ok: true, tokens: 9, budget: 800, overBudget: false },
        stats: GLOBAL_STATS,
        projectStats: body.scope === 'project' ? PAYLOADS[body.cwd]?.project.stats : null,
      });
    }
    const cwd = new URL(url).searchParams.get('cwd') || '';
    return json(PAYLOADS[cwd] ?? BASE);
  }

  if (url.includes('/api/runs/active')) return json({ runs: [] });
  if (/\/api\/agents/.test(url)) return json({ agents: [] });
  if (/\/api\/models/.test(url)) return json({ models: [] });
  if (/\/api\/sessions/.test(url)) return json({ sessions: [] });
  return json({});
});

await page.goto(`${base}/settings`, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);

// 进「记忆」分区
await page.getByText('记忆', { exact: true }).first().click();
await page.waitForTimeout(700);

const coreTitle = () => page.locator('h3', { hasText: '核心记忆' }).first().textContent();
const coreValue = async () => (await page.locator('textarea').first().inputValue());
const scope = page.getByRole('combobox', { name: '选择适用范围' });

// ── [1] 默认全局 ──────────────────────────────────────────────────
console.log('\n[1] 默认作用域');
ok((await coreTitle())?.includes('（全局）'), '标题写明「核心记忆（全局）」', (await coreTitle())?.trim());
ok((await coreValue()).includes('全局记忆'), '文本域是全局内容', JSON.stringify((await coreValue()).slice(0, 20)));
ok((await page.getByText('用户画像（全局）').count()) > 0, '用户画像标注为全局');
ok((await page.locator('[data-settings-panel="memory"]').getByText('全局技能').count()) === 0, '记忆设置排除全局技能');

// ── [2] 切到 ProjA ────────────────────────────────────────────────
console.log('\n[2] 切到 ProjA');
await pickEnum(scope, PA);
await page.waitForTimeout(700);
ok((await coreTitle())?.includes('（本项目）'), '标题变成「核心记忆（本项目）」', (await coreTitle())?.trim());
ok((await coreValue()).includes('pnpm'), '文本域换成 ProjA 的项目记忆', JSON.stringify((await coreValue()).slice(0, 20)));
ok(!(await coreValue()).includes('统一 2 空格'), '不再是全局内容（作用域真的切了）');
ok((await page.locator('[data-settings-panel="memory"]').getByText(/技能/).count()) === 0, '项目记忆设置只展示记忆内容');

// ── [3] 保存带 scope=project ──────────────────────────────────────
console.log('\n[3] 保存的项目作用域');
await page.locator('textarea').first().fill('# A 项目\n用 pnpm，禁止 npm，测试改了');
await page.getByRole('button', { name: '保存' }).first().click();
await page.waitForTimeout(600);
const put = captured.put.at(-1) ?? {};
ok(put.scope === 'project', '请求体带 scope=project', put.scope);
ok(put.cwd === PA, '请求体带正确的 cwd', put.cwd);
ok(String(put.core ?? '').includes('测试改了'), '提交的是编辑后的内容');
await page.screenshot({ path: join(OUT, 'a98-memory-project.png') });

// ── [4] 切到 ProjB ────────────────────────────────────────────────
console.log('\n[4] 切到 ProjB（无记忆）');
await pickEnum(scope, PB);
await page.waitForTimeout(700);
ok((await coreValue()).trim() === '', 'ProjB 的核心记忆为空（不是 A 的内容）');
ok((await page.getByText(/该项目还没有记忆/).count()) > 0, '明确提示「还没有记忆」');

// ── [5] 切回全局 ──────────────────────────────────────────────────
console.log('\n[5] 切回全局');
await pickEnum(scope, '');
await page.waitForTimeout(700);
ok((await coreTitle())?.includes('（全局）'), '标题回到「（全局）」');
ok((await coreValue()).includes('统一 2 空格'), '文本域回到全局内容');
ok(!(await coreValue()).includes('pnpm'), '不含刚才项目的改动（两层的编辑互不影响）');

// ── [6] 检索带 cwd ────────────────────────────────────────────────
console.log('\n[6] 检索作用域');
await pickEnum(scope, PA);
await page.waitForTimeout(600);
const searchInput = page.locator('input[placeholder*="关键词"]').first();
await searchInput.fill('pnpm');
await page.getByRole('button', { name: '检索' }).first().click();
await page.waitForTimeout(500);
const lastSearch = captured.search.at(-1) ?? {};
ok(lastSearch.cwd === PA, '选项目时检索请求带 cwd', lastSearch.cwd);
ok(lastSearch.query === 'pnpm', '查询词正确');
ok(lastSearch.includeSkills === false, '记忆检索请求排除技能');
ok((await page.getByText('项目记忆样例').count()) === 1, '核心记忆出现在检索结果');
ok((await page.getByText('技能检索样例').count()) === 0, '兼容返回技能的旧服务端');

// 全局作用域下不该带 cwd
await pickEnum(scope, '');
await page.waitForTimeout(600);
await searchInput.fill('pnpm');
await page.getByRole('button', { name: '检索' }).first().click();
await page.waitForTimeout(500);
ok((captured.search.at(-1) ?? {}).cwd === undefined, '全局作用域下检索不带 cwd（只搜全局）');

console.log('\n[7] 记忆页');
await page.goto(`${base}/memory`, { waitUntil: 'networkidle' });
const memoryPanel = page.locator('[data-memory-panel]');
const memoryDetail = page.locator('[data-memory-detail]');
await memoryDetail.getByText(SAMPLE[0].claim, { exact: true }).waitFor();
ok(await memoryDetail.getByRole('heading', { name: '已保存的记忆', exact: true }).isVisible(), '宽屏进入记忆直接显示已保存列表');
await page.screenshot({ path: join(OUT, 'clab-memory-desktop.png') });
await memoryDetail.getByRole('textbox', { name: '搜索记忆内容' }).fill('中文');
await memoryDetail.getByText(SAMPLE[1].claim, { exact: true }).waitFor();
await memoryDetail.getByText(SAMPLE[0].claim, { exact: true }).waitFor({ state: 'hidden' });
ok(captured.memorySearch.at(-1).q === '中文', '关键词搜索发送给记忆接口');
await pickEnum(memoryDetail.getByRole('combobox', { name: '记忆类型' }), 'decision');
await memoryDetail.getByText('没有找到匹配的记忆').waitFor();
ok(captured.memorySearch.at(-1).type === 'decision', '关键词和类型共同筛选');
await memoryDetail.getByRole('button', { name: '清除筛选' }).click();
await memoryDetail.getByText(SAMPLE[0].claim, { exact: true }).click();
await memoryDetail.getByText('这条约定来自项目讨论。').waitFor();
await memoryDetail.getByRole('button', { name: '打开原会话' }).click();
await page.waitForURL(url => url.searchParams.get('conversation') === 'test:origin');
await page.getByRole('button', { name: '返回记忆' }).click();
await memoryDetail.getByRole('heading', { name: '已保存的记忆', exact: true }).waitFor();
ok(new URL(page.url()).pathname === '/memory', '看完来源可直接返回原来的记忆列表');

await memoryPanel.getByRole('button', { name: /待确认/ }).click();
await memoryDetail.getByText(SAMPLE[2].claim, { exact: true }).click();
await memoryDetail.getByText('这条约定来自项目讨论。').waitFor();
await memoryDetail.getByRole('button', { name: '保存到记忆' }).click();
await memoryDetail.getByText('已保存到记忆', { exact: true }).waitFor();
ok(captured.reviews.length === 1, '查看来源后可保存候选记忆');

await memoryPanel.getByRole('button', { name: '需要处理的冲突' }).click();
await memoryDetail.getByText(CONFLICT.b.claim).waitFor();
await page.screenshot({ path: join(OUT, 'clab-memory-conflict.png') });
await memoryDetail.getByText(CONFLICT.b.claim, { exact: true }).click();
ok(!captured.resolutions.length, '选中冲突中的内容时不会提交');
await memoryDetail.getByRole('button', { name: '确认处理' }).click();
await memoryDetail.getByText('已处理这项冲突').waitFor();
ok(captured.resolutions[0]?.keep === 'b', '明确提交后处理选中的冲突');

await memoryPanel.getByRole('button', { name: /本机 Agent 记忆/ }).click();
await memoryDetail.getByText('本机约定').waitFor();
const projectNav = memoryPanel.locator('[data-memory-projects]');
const openPicker = projectNav.getByRole('button', { name: '查找项目' });
await openPicker.waitFor();
ok(await projectNav.locator('.mem-project-link').count() === 3, '几十个项目在侧栏只占三个快捷入口');
await openPicker.click();
const projectPicker = page.getByRole('dialog', { name: '查找项目' });
const projectQuery = projectPicker.getByRole('textbox', { name: '搜索项目名或路径' });
await projectQuery.waitFor();
await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '搜索项目名或路径', null, { timeout: 5000 });
await page.keyboard.insertText('D:\\workspace\\projects\\sample-36');
const targetProject = projectPicker.getByRole('button', { name: /sample-36/ });
ok(await projectPicker.locator('.mem-project-link').count() === 1, '在项目选择框可按路径搜索列表深处的项目');
await targetProject.click();
await projectPicker.waitFor({ state: 'hidden' });
await memoryDetail.getByRole('heading', { name: 'sample-36', exact: true }).waitFor();
ok(await projectNav.locator('[aria-current="page"]').innerText() === 'sample-36' &&
  await projectNav.locator('.mem-project-link').count() === 3, '当前项目保留在短列表内');
await memoryPanel.getByRole('button', { name: /ProjA/ }).click();
await memoryDetail.getByText('构建统一使用 pnpm。').waitFor();
ok(await memoryDetail.getByRole('button', { name: '全部会话' }).isVisible(), '项目记忆保留项目会话入口');
const archiveSummary = memoryDetail.locator('summary').filter({ hasText: '最近工作' });
ok(captured.projectReferences === 0 && await archiveSummary.count() === 0,
  '项目记忆默认不加载旧 Wiki 和交接');
await memoryDetail.getByRole('button', { name: '展开资料' }).click();
await archiveSummary.waitFor();
ok(captured.projectReferences === 1 && !await memoryDetail.getByText('旧版自动摘录', { exact: true }).isVisible(),
  '展开资料才读取归档，单篇归档默认收起');
await archiveSummary.click();
await memoryDetail.getByText('旧版自动摘录', { exact: true }).waitFor();
await memoryDetail.getByRole('button', { name: '收起资料' }).click();
ok(await memoryDetail.getByText('旧版自动摘录', { exact: true }).count() === 0, '收起后回到精简记忆视图');
await memoryPanel.getByRole('button', { name: /全局记忆/ }).click();
ok(await memoryDetail.locator('pre').textContent() === BASE.core, '可打开全局记忆');
await memoryPanel.getByRole('button', { name: /用户档案/ }).click();
await memoryDetail.getByText(BASE.user, { exact: true }).waitFor();
ok(!(await memoryPanel.innerText()).includes('技能'), '记忆页的入口中无技能');
ok(!(await memoryDetail.innerText()).includes('全局技能'), '记忆详情中无技能');
await memoryDetail.getByRole('button', { name: '编辑' }).click();
await memoryDetail.getByRole('textbox', { name: '用户档案' }).fill('优先使用中文');
await memoryDetail.getByRole('button', { name: '保存', exact: true }).click();
await memoryDetail.getByText('已保存', { exact: true }).waitFor();
ok(captured.put.at(-1)?.user === '优先使用中文', '记忆详情可以直接编辑用户档案');
const navMemoryIcon = page.locator('[data-nav-rail] button[aria-label="记忆"] .lucide-lightbulb');
ok(await navMemoryIcon.isVisible(), '记忆入口显示灯泡图标');

await page.setViewportSize({ width: 430, height: 820 });
await page.goto(`${base}/memory`, { waitUntil: 'networkidle' });
await memoryPanel.getByRole('button', { name: '已保存的记忆' }).click();
await memoryDetail.getByRole('heading', { name: '已保存的记忆', exact: true }).waitFor();
ok(!(await memoryPanel.isVisible()), '窄屏查看内容时只显示详情');
await page.screenshot({ path: join(OUT, 'clab-memory-narrow.png') });
await memoryDetail.getByRole('button', { name: '记忆', exact: true }).click();
await memoryPanel.getByRole('button', { name: '已保存的记忆' }).waitFor();
ok(!(await memoryDetail.isVisible()), '窄屏可从详情返回记忆导航');

console.log('\n[8] 控制台');
const realErrors = errors.filter(e => !/favicon|Download the React DevTools/i.test(e));
ok(realErrors.length === 0, '无控制台错误', realErrors.slice(0, 2).join(' | '));

await ctx.close();
await browser.close();
server.close();

console.log(`\n${failures.length === 0 ? '全部通过' : '有失败'}：${total - failures.length}/${total}`);
if (failures.length) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
