/**
 * A84 验收 —— 会话标题栏的面板开关与控件底色。
 *   [1] 三个开关固定在窗口按钮左侧，收起和展开后位置相同，箭头指向下一次移动方向。
 *   [2] 权限菜单（默认 / 自动编辑 / 只读 / 全放行）的图标**不要灰底方块**。
 *   [3] 红框里那些控件（工作区徽标 / ⋯ / 搜索按钮 / 加号）也不要底色。
 *   [4] 全局：除了**选中回显态**，任何控件都不该有常驻底色。
 *
 * 这类要求最容易「改了一半」——代码里删了 backgroundColor，可 hover 类名
 * 还在、或者另一个文件里有一份同样的写法没删。所以这里不看截图：
 *   · 用**计算样式**断言 alpha（`transparent` / `rgba(0,0,0,0)` 都算无底色）；
 *   · 用坐标验证按钮始终在原位；
 *   · 用**全站扫描**兜住「还有别的地方漏了」——这一条才是 [4] 的本体，
 *     它不认名单，凡是「只有图标、没有文字、又不是选中态」的按钮，一律要求透明。
 *
 * 反证也留了：hover 之后底色必须出现。否则「删干净」与「把交互反馈一起删了」
 * 在断言层面无法区分 —— 那才是真正的回归。
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { isNearNeutral, NEUTRAL_TOLERANCE } from './lib/neutral-color.mjs';

const ROOT = process.cwd();
const DIST = process.env.CLAB_VERIFY_DIST || join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check');
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const AGENTS = [
  { id: 'wb', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy', color: '#0EC8A9', description: '通用编码与自动化助手', capabilities: ['chat'], status: { availability: 'ready', version: '2.4.1' } },
  { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', kind: 'cli', icon: 'claude', color: '#D97757', description: '擅长长上下文重构与代码审查', capabilities: ['chat'], status: { availability: 'ready', version: '1.0.44' } },
];
const MODELS = [{ modelId: 'm', name: 'Sonnet 4.5' }];
const CWD = 'D:\\work\\demo';
const SESSIONS = [
  { id: 's1', title: 'WorkBuddy', agent_id: 'wb', model: 'm', cwd: CWD, created_at: new Date().toISOString() },
];
const MESSAGES = [
  { id: 'm1', role: 'user', session_id: 's1', created_at: new Date().toISOString(), content: '这段怎么解释？' },
  { id: 'm2', role: 'assistant', session_id: 's1', model: 'm', created_at: new Date().toISOString(), content: '结论：确实存在两套品牌蓝。\n\n[配色表](D:/work/demo/palette.pdf)' },
  ...Array.from({ length: 12 }, (_, i) => ({ id: 'line' + i, session_id: 's1', role: i % 2 ? 'assistant' : 'user',
    created_at: new Date(Date.now() + i + 1).toISOString(), content: '第 ' + (i + 1) + ' 条配色说明' })),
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

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
// 工作区默认收起（App.tsx 读 localStorage）。显式钉成 0，免得本机跑过一次
// 「展开」之后，这个脚本测的其实是展开态 —— 那种失败会非常难查。
await ctx.addInitScript(() => {
  try {
    localStorage.setItem('clab.workspace-open', '0');
  } catch {
    /* 隐私模式下写不进去，默认值本来就是 false */
  }
});
let gitReads = 0;
await ctx.route('**/api/**', route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  // 工作区面板一挂载就会读目录。形状必须对（{root, entries}）——
  // 早先这里落到兜底的 `{}`，WorkspacePanel 的 basename(data.root) 直接抛错，
  // ErrorBoundary 把整个三栏换成错误页，于是「展开工作区」看起来像没反应。
  if (/\/api\/fs\/list/.test(url)) return json({ root: CWD, path: '', entries: [] });
  if (/\/api\/fs\//.test(url)) return json({ ok: true });
  if (url.endsWith('/api/chat')) return route.fulfill({ contentType: 'text/event-stream', body: [
    { type: 'run_start', sessionId: 's1', agentId: 'wb', messageId: 'next', model: 'm' },
    { type: 'snapshot', blocks: [{ type: 'text', id: 'next', state: 'done', text: '可按场景区分。' }] },
    { type: 'run_end', status: 'ok' },
  ].map((event, i) => 'data: ' + JSON.stringify({ ...event, runId: 'next', seq: i + 1 }) + '\n\n').join('') });
  if (url.endsWith('/api/sessions/s1/workspace-git/status')) {
    gitReads++;
    return json({ branch: 'feature/palette', head: 'a43b51b', stagedFiles: ['palette.ts'], unstagedFiles: ['palette.ts', 'colors.css'],
      branches: [], commits: [], conflicted: false, revision: '1' });
  }
  if (url.endsWith('/api/schedules?sessionId=s1')) return json({ tasks: [
    { id: 'weekly', sessionId: 's1', name: '每周检查配色', enabled: false, runtime: { running: false }, prompt: '检查配色', cron: '0 9 * * 1' },
    { id: 'other', sessionId: 's2', name: '其他会话的任务' },
  ] });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    const id = url.split('/api/sessions/')[1].split('?')[0];
    const s = SESSIONS.find(x => x.id === id) ?? SESSIONS[0];
    return json({ session: s, messages: MESSAGES });
  }
  if (/\/api\/agents\/probe/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: MODELS });
  if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
  return json({});
});

const page = await ctx.newPage();
const errors = [];
page.on('pageerror', e => errors.push(String(e.message)));
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

async function go(path) {
  await page.goto(base + path, { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);
  await page.mouse.move(5, 5);
  await page.waitForTimeout(120);
}

/** 「有没有底色」——只认 alpha。transparent / rgba(0,0,0,0) / color(srgb … / 0) 全算无 */
const alphaOf = s => {
  if (!s) return 1;
  if (s === 'transparent') return 0;
  const m = s.match(/[\d.]+/g);
  if (!m) return 1;
  if (/^color\(/i.test(s)) return m.length >= 4 ? Number(m[3]) : 1;
  return m.length >= 4 ? Number(m[3]) : 1;
};

/**
 * A115 起「权限图标黑白化」用的是共享的近中性判据（见 lib/neutral-color.mjs）。
 *
 * 原本这里要求 R===G===B 严格相等，把设计系统有意选的石墨灰
 * `rgb(15,17,21)` / 冷白 `rgb(249,250,251)` 判成彩色 —— 产品其实是对的，
 * 是判据过严造成长期假红。判据换成「色度 ≤ 8」后，下面必须配反向探针，
 * 证明真彩色仍然会被抓住（不许借修假红之名放水）。
 */
/** 取某个元素的「自身底色」——不看祖先，只认它自己画的这一层 */
const bgOf = (sel, nth = 0) =>
  page.evaluate(
    ([s, n]) => {
      const els = [...document.querySelectorAll(s)].filter(e => e.getClientRects().length > 0);
      const el = els[n];
      if (!el) return null;
      const cs = getComputedStyle(el);
      return {
        bg: cs.backgroundColor,
        color: cs.color,
        rect: (() => {
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) };
        })(),
      };
    },
    [sel, nth]
  );

// ============= [1] 标题栏控制会话面板 =============
console.log('\n[1] 会话面板开关');
await go('/chat/s1');
const controls = page.locator('[data-titlebar] [data-panel-layout-controls]');
const order = await controls.locator('button').evaluateAll(buttons =>
  buttons.map(button => button.querySelector('svg')?.getAttribute('class')).join(' '));
ok(await controls.locator('button').count() === 2 && /lucide-panel-bottom-open.*lucide-panel-right-open/.test(order),
  '标题栏只保留向上展开终端、向左展开工作区', order);
const expandBtn = await bgOf('[data-workspace-toggle="expand"]');
const caption = await bgOf('[data-caption-group]');
ok(expandBtn && caption && expandBtn.rect.right <= caption.rect.x &&
  caption.rect.x - expandBtn.rect.right <= 16, '右栏按钮紧邻窗口控制键左侧');
ok(!!expandBtn && alphaOf(expandBtn.bg) === 0, '未展开时开关无底色', expandBtn?.bg);
ok(await page.locator('[data-chat-more] > summary').count() === 1, '聊天头部保留更多操作');
const side = page.locator('[data-sidebar-toggle]');
ok(await side.locator('.lucide-panel-left-close').count() === 1, '左栏展开时箭头指向左边');
await side.click();
ok(await side.locator('.lucide-panel-left-open').count() === 1 && await side.getAttribute('aria-expanded') === 'false', '收起后箭头指向右边');
await side.click();
const details = page.locator('.chat-row [data-panel-header-actions] [data-thread-panel-toggle]');
ok(await details.count() === 1 && !await page.locator('[data-titlebar] [data-thread-panel-toggle]').count(),
  '会话详情只在聊天顶栏显示一次');
const popover = page.locator('#conversation-details');
ok(!gitReads, '打开详情之前不读取 Git 状态');
await details.click();
const branch = popover.getByText('feature/palette');
await branch.waitFor({ timeout: 5000 });
await popover.getByText('每周检查配色').waitFor({ timeout: 5000 });
const content = await popover.innerText();
ok(content.includes('2 个文件有改动') && content.includes('已暂存 1'), '工作区改动按文件去重并单列暂存数', content);
ok(content.includes('已暂停') && !content.includes('其他会话的任务'), '定时任务只显示当前会话的状态');
ok(!content.includes('WorkBuddy') && !content.includes(CWD) && !content.includes('Sonnet'), '不重复会话标题、目录和模型');
ok(content.includes('palette.pdf') && !content.includes('子对话'), '展示文件链接，隐藏空栏目');
await popover.screenshot({ path: join(OUT, 'a84-details.png') });
await page.keyboard.press('Escape');
ok(await details.getAttribute('aria-expanded') === 'false' && await details.evaluate(el => document.activeElement === el),
  'Esc 收起详情并回焦到会话详情按钮');
await details.click();
await popover.getByRole('searchbox').fill('怎么解释');
await popover.getByText('这段怎么解释？').click();
ok(new URL(page.url()).hash === '#msg-m1' && !await popover.isVisible(), '会话内搜索定位原问题');
await details.click();
await popover.getByText('palette.pdf').click({ timeout: 4000 });
ok(new URL(page.url()).hash === '#msg-m2' && !await popover.isVisible(), '文件定位原回复');
await page.locator('[data-jump-latest]').click();
const sender = page.locator('t-chat-sender textarea');
await sender.fill('继续分析配色');
await sender.press('Enter');
await page.getByText('可按场景区分。', { exact: true }).first().waitFor({ timeout: 5000 });
ok(await page.locator('#msg-m2').evaluate(node => node.getBoundingClientRect().bottom < 0),
  '回到最新后，新回复不会把视口拉回之前的定位结果');
const right = controls.locator('[data-right-panel-toggle]');
await right.click();
await page.locator('[data-workspace-mode]').waitFor();
await page.mouse.move(5, 5);
await page.waitForTimeout(220);
const collapseBtn = await bgOf('[data-workspace-toggle="collapse"]');
ok(expandBtn && collapseBtn && expandBtn.rect.x === collapseBtn.rect.x && expandBtn.rect.y === collapseBtn.rect.y,
  '右栏开关在展开后原位不动');
ok(collapseBtn && alphaOf(collapseBtn.bg) > 0 && await right.getAttribute('aria-expanded') === 'true', '展开时按钮高亮');
ok(await right.locator('.lucide-panel-right-close').count() === 1, '收起右栏箭头向右');
ok(await page.locator('[data-workspace-toggle]').count() === 1 && !await page.locator('[data-workspace-mode] .lucide-x').count(),
  '会话和工作区没有重复的收起按钮');
await right.click();
await page.locator('[data-workspace-mode]').waitFor({state: 'hidden'});
ok(await right.locator('.lucide-panel-right-open').count() === 1, '点击后收起面板，展开箭头恢复向左');
await details.click();
await branch.click();
await page.locator('[data-workspace-mode] [role=tab][aria-selected=true]').filter({ hasText: '改动' }).waitFor({ timeout: 5000 });
ok(!await popover.isVisible(), '点击分支直接打开工作区 Git 标签');
await right.click();
await page.locator('[data-workspace-mode]').waitFor({state: 'hidden'});
await page.mouse.move(5, 5);
await page.waitForTimeout(200);

// ============= [2] 权限图标：不要灰底方块 =============
console.log('\n[2] 权限菜单图标：去掉彩色淡底方块');

const permPrefix = await page.evaluate(() => {
  const shell = document.querySelector('[data-permission-mode-select]');
  if (!shell) return null;
  /* TDesign 的 borderless Select 渲染成 `.t-input`，prefixIcon 落在
     `.t-input__prefix.t-input__prefix-icon` 里（不是 `.t-select-input__prefix`）。
     取「带 svg 的那个 span」而不是 firstElementChild —— 组件库自己也会塞 span。 */
  const box = shell.querySelector('.t-input__prefix');
  const svg = box ? box.querySelector('svg') : null;
  const icon = svg ? svg.parentElement : null;
  if (!icon) return null;
  const cs = getComputedStyle(icon);
  return { bg: cs.backgroundColor, color: cs.color, cls: icon.className };
});
ok(!!permPrefix, '找得到权限选择器的前置图标');
ok(!!permPrefix && alphaOf(permPrefix.bg) === 0, '前置图标**没有底色**（原来那层 ${color}15 已去掉）', permPrefix?.bg);

// 展开下拉，逐个检查选项里的图标
await page.locator('[data-permission-mode-select] .t-select').click();
await page.waitForTimeout(450);
const permOptions = await page.evaluate(() => {
  const opts = [...document.querySelectorAll('.permission-select-popup .t-select-option')];
  return opts.map(o => {
    // 取「svg 的父元素」而不是「第一个带 svg 的 span」—— TDesign 的选项外面
    // 还有一层 `.t-select-option__content` span，它同样「含有 svg」，取到它会
    // 量到继承的文字色，四档看起来只剩两种颜色。
    const svg = o.querySelector('svg');
    const icon = svg ? svg.parentElement : null;
    return {
      text: (o.textContent || '').trim(),
      bg: icon ? getComputedStyle(icon).backgroundColor : null,
      color: icon ? getComputedStyle(icon).color : null,
    };
  });
});
ok(permOptions.length >= 4, `权限下拉有 ${permOptions.length} 个选项（默认 / 自动编辑 / 只读 / 全放行）`);
ok(permOptions.every(o => o.bg !== null), '每个选项都有图标');
ok(
  permOptions.every(o => alphaOf(o.bg) === 0),
  '所有选项的图标都没有底色方块',
  permOptions.map(o => `${o.text}:${o.bg}`).join(' | ')
);
/* A115（用户要求）：「权限图标替换为黑白色，不要彩色」。
 * A84 原本在这里断言「四档 4 色分得开」—— 那条要求从 A115 起反过来了：
 * 颜色退出编码，四档只由形状区分。所以这里改成断言「四档全是中性色」。
 *
 * A116 又收紧了一步：用户反馈「暗色模式下……权限选框内的图标……不要灰色」，
 * 于是四档从 primary/secondary/placeholder 三档递减**统一到 primary**，
 * 这里量到的只剩 1 档（本脚本只断言「中性」，具体是不是 primary 由
 * verify-a116-ui [3] 组比对 --td-text-color-primary 的解析值）。
 * 档位从 4 → 3 → 1 都是有意的，不是回归。 */
const permColors = new Set(permOptions.map(o => o.color));
const neutralCount = permOptions.filter(o => isNearNeutral(o.color)).length;
ok(
  neutralCount === permOptions.length && permOptions.length > 0,
  `四档图标全是中性色（${neutralCount}/${permOptions.length}）`,
  `${permColors.size} 档：${[...permColors].join(' / ')}`
);
// 反向探针：判据放宽后仍必须抓得住真彩色，否则这条绿就是放水放出来的。
ok(
  [
    'rgb(14, 200, 169)',   // 品牌绿 #0EC8A9
    'rgb(217, 119, 87)',   // Claude 橙 #D97757
    'rgb(255, 0, 0)',      // 纯红
    'rgb(15, 21, 40)',     // 色度 25：带明显蓝调的「伪灰」
  ].every(c => !isNearNeutral(c)) &&
  isNearNeutral('rgb(15, 17, 21)') && isNearNeutral('rgb(249, 250, 251)'),
  `★ 反向探针：近中性判据仍拒真彩色（阈值 ${NEUTRAL_TOLERANCE}）`
);
await page.keyboard.press('Escape');
await page.waitForTimeout(300);

// ============= [3] 红框控件：工作区徽标 / ⋯ / 搜索按钮 / 加号 =============
console.log('\n[3] 图四那几个控件：常态无底色');

const targets = [
  ['工作区徽标', '[data-workspace-badge] > summary'],
  ['聊天头部 ⋯', '[data-chat-more] > summary'],
  ['会话栏搜索按钮', 'header .tc-sidebar-search button[aria-keyshortcuts]'],
  ['会话栏加号', '[data-conversation-add]'],
];
for (const [label, sel] of targets) {
  const s = await bgOf(sel);
  ok(!!s, `找得到${label}`);
  if (s) ok(alphaOf(s.bg) === 0, `${label}常态没有底色`, s.bg);
}

// 反证：hover 必须浮出底色。否则「删干净」和「把反馈也删了」分不出来。
const badgeSummary = page.locator('[data-workspace-badge] > summary');
const beforeHover = await bgOf('[data-workspace-badge] > summary');
await badgeSummary.hover();
await page.waitForTimeout(320);
const afterHover = await bgOf('[data-workspace-badge] > summary');
ok(
  alphaOf(beforeHover?.bg) === 0 && alphaOf(afterHover?.bg) > 0,
  'hover 之后工作区徽标**浮出**底色（反馈还在，只是不再常驻）',
  `${beforeHover?.bg} → ${afterHover?.bg}`
);
await page.mouse.move(5, 5);
await page.waitForTimeout(200);

// ============= [4] 全局扫描：非选中态的图标按钮一律无底色 =============
console.log('\n[4] 全局扫描：除了选中回显态，图标按钮都不许有底色');

/**
 * 判定口径（写清楚，免得以后有人放宽标准把这条断言变成摆设）：
 *   · 只看**可见**的 button / summary；
 *   · 只看**图标按钮**：去掉空白后没有文字（`⋯` 这种符号算文字，所以
 *     `⋯` 按钮若用了字符会被排除 —— 我们这里用的是 svg，命中）；
 *   · 排除**选中回显态**：aria-pressed/expanded/selected/checked 为 true、
 *     aria-current 存在（导航当前栏）、带 .is-active、或 role 是
 *     switch/checkbox/radio/tab（那是状态机）；
 *   · 排除 `data-allow-fill`：目前只有头像占位与开关轨道这类「图片替身 /
 *     状态轨道」会用到，且必须在代码里显式标注 —— 白名单是**逐点**的，
 *     不是按文件或按前缀。
 */
const auditPages = ['/chat/s1', '/', '/settings'];
const violations = [];

/** 在当前页面上扫一遍，返回违例 */
const scanPage = () =>
  page.evaluate(() => {
    const isActive = el =>
      el.getAttribute('aria-pressed') === 'true' ||
      el.getAttribute('aria-expanded') === 'true' ||
      el.getAttribute('aria-selected') === 'true' ||
      el.getAttribute('aria-checked') === 'true' ||
      el.hasAttribute('aria-current') ||
      el.classList.contains('is-active') ||
      el.hasAttribute('data-active') ||
      ['switch', 'checkbox', 'radio', 'tab'].includes(el.getAttribute('role') || '') ||
      el.hasAttribute('data-allow-fill');
    const alpha = s => {
      if (!s) return 1;
      if (s === 'transparent') return 0;
      const m = s.match(/[\d.]+/g);
      if (!m) return 1;
      return m.length >= 4 ? Number(m[3]) : 1;
    };
    const out = [];
    for (const el of document.querySelectorAll('button, summary, [role="button"]')) {
      if (!el.getClientRects().length) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      if (alpha(cs.backgroundColor) === 0) continue;
      if (isActive(el)) continue;
      const text = (el.textContent || '').replace(/\s+/g, '');
      if (text) continue; // 有文字的按钮（主按钮 / 胶囊标签）不在本条范围内
      if (!el.querySelector('svg')) continue; // 没有图标也不是「图标按钮」
      out.push({
        label: el.getAttribute('aria-label') || el.getAttribute('title') || String(el.className).trim().slice(0, 30),
        bg: cs.backgroundColor,
        html: el.outerHTML.slice(0, 120).replace(/\s+/g, ' '),
      });
    }
    return out;
  });

let audited = 0;
for (const p of auditPages) {
  await go(p);
  violations.push(...(await scanPage()).map(v => ({ ...v, page: p })));
  audited++;
  // `/` 是会话列表 / 通讯录两栏共用的路由，只扫一次会漏掉通讯录那一栏
  if (p === '/') {
    const contactsNav = page.locator('button[aria-label="通讯录"]');
    if (await contactsNav.count()) {
      await contactsNav.first().click();
      await page.waitForTimeout(700);
      await page.mouse.move(5, 5);
      await page.waitForTimeout(150);
      violations.push(...(await scanPage()).map(v => ({ ...v, page: '/ 通讯录' })));
      audited++;
    }
  }
}

ok(
  violations.length === 0,
  `全站「非选中态的图标按钮」都没有底色（扫描 ${audited} 个视图）`,
  violations.length
    ? violations.slice(0, 6).map(v => `${v.page} ${v.label}=${v.bg}`).join(' ; ')
    : '0 处'
);

// ============= 收尾 =============
ok(errors.length === 0, '全程没有 JS 报错', errors.slice(0, 3).join(' | '));

await page.screenshot({ path: join(OUT, 'a84.png') });
await browser.close();
server.close();

console.log(`\n${failures.length ? '✗' : '✓'} A84  ${checks.total - failures.length}/${checks.total}`);
if (failures.length) {
  console.log('失败项：\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
