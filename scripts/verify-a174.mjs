/**
 * A174：回答内容分级渲染 + 外链两种打开方式 —— DOM 层闸门与浅/深截图。
 *
 * ## 为什么不用 dist
 *
 * 发布线正在用 `dist/`，这里再 `npm run build` 会互相踩。改成**跑 Vite dev
 * server**（另起端口），`/api/**` 仍然由 Playwright 的 route 拦下来喂夹具 ——
 * 组件是真的、样式是真的、Cherry 的 shadow DOM 也是真的，只是不碰构建产物。
 *
 * ## 这条闸门真正要看的
 *
 * 纯逻辑（切分 / 白名单）在 `verify-a174-answer-render.ts` 里穷举。这里只验
 * **只有真渲染才能看到**的部分：
 *   · 行内链接的图标是不是真的插进了 shadow DOM（11px、单色、跟随 hover）
 *   · 下划线 1px / offset 3px 是不是真的生效（`::part(md_a)` 能不能穿透）
 *   · 悬浮提示里的完整地址与两个次要动作
 *   · 点击走的是哪个通道（system → `externalOpen`，in-app → `browserLoad`）
 *   · 证据块展开后的底色只深一档、正文 12px 等宽
 *   · 「推测」只有标签，没有虚线框
 *
 * 运行：node scripts/verify-a174.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
// 截图目录默认落在项目的 .render-check/a174；允许用 A174_OUT 指到别处，
// 只在磁盘写不进项目盘时用（本机 E 盘曾被别的一条线写满）。
const OUT = process.env.A174_OUT || join(ROOT, '.render-check', 'a174');
const PORT = 5299;
const BASE = `http://127.0.0.1:${PORT}`;
const SYSTEM_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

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

/* ── 夹具：一条把四种分级都覆盖到的回答 ─────────────────────────────── */

const ANSWER = [
  '先看结论：这一版把正文里的外链、命令输出和代码改动分了级，[官方文档](https://example.com/docs) 里有完整说明，[规范草案](https://spec.example.org/v1) 是评审依据。',
  '',
  '[推测] 第四档（批量推荐）可能要到下个迭代才稳定，下面三篇只能当参考。',
  '',
  '三篇延伸阅读：',
  '- [渲染管线笔记](https://blog.example.com/render-pipeline)',
  '- [可访问性清单](https://a11y.example.org/checklist)',
  '- [性能基线](https://perf.example.net/baseline)',
  '',
  '跑一遍闸门：',
  '',
  '```bash',
  '$ npm run verify:a174-answer-render',
  'PASS 88 通过 / 0 失败',
  'ok 0.4s',
  '```',
  '',
  '`src/components/AnswerCards.tsx` L128–L176 +42 −7',
  '',
  '三个阶段的情况如下：',
  '',
  '| 阶段 | 说明 | 耗时 |',
  '| :--- | --- | ---: |',
  '| 解析时按行识别表格的表头和对齐分隔线，校验分隔线和每一行的列数，再把解析好的内容交给表格组件渲染。 | 行级切分 | 12 |',
  '| 渲染 | 卡片组件 | 8 |',
  '| 校验 | 闸门 | 3 |',
  '',
  '基线对比（这张表很宽，用于验证横向滚动）：',
  '',
  '| 指标 | 基线 | 当前 | 变化 | 备注 | 来源 | 负责人 | 复验 | 结论 |',
  '| --- | ---: | ---: | ---: | --- | --- | --- | --- | --- |',
  '| 首屏渲染耗时 | 1280 | 940 | -340 | 去掉重复布局计算与无效的样式重算 | https://perf.example.net/report | 张 | 已复验 | 达标 |',
  '| 交互响应延迟 | 320 | 180 | -140 | 事件委托并把高频回调合并到一次帧内执行 | https://perf.example.net/interact | 李 | 待复验 | 观察 |',
  '',
  '十二行清单（用于验证折叠阈值与吸顶）：',
  '',
  '| 序号 | 检查项 | 结果 |',
  '| --- | --- | --- |',
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(i => `| ${i} | 第 ${i} 项检查 | 通过 |`),
  '',
  '渠道分布（两列数值，用于验证图表卡）：',
  '',
  '| 渠道 | 访问量 |',
  '| --- | ---: |',
  '| 直接访问 | 1820 |',
  '| 搜索引擎 | 940 |',
  '| 社交媒体 | 460 |',
  '',
  '增减明细（含负值，图表卡必须回退成表格）：',
  '',
  '| 变更类型 | 行数 |',
  '| --- | ---: |',
  '| 新增 | 42 |',
  '| 删除 | -7 |',
  '| 净变化 | 35 |',
  '',
  '其余内容保持行内，不做任何转换。',
  '',
  '### 期刊',
  '',
  '![期刊排版](sample (1).png)',
  '',
  '![授权二维码](C:/Users/Test/AppData/Local/Temp/rag-feishu-test/auth-qr.png)',
  '',
  '二维码文件：`C:\\Users\\Test\\AppData\\Local\\Temp\\rag-feishu-test\\auth-qr.png`',
  '',
  '1. **另见 *Nature***',
  '2. ***Heliyon*（Elsevier，2024-06）**',
  '',
  '### 行内代码',
  '',
  '1. **官方 `A\\` 图标精确矢量还原**：尺寸 `24×24`，末尾是反斜杠 `\\`。',
  '2. **官方 `ANTHROP\\C` 几何字标**：字母 `I` 与 `A\\` 的倾角一致。',
].join('\n');

const now = Date.now();
const AGENTS = [
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy',
    description: '通用编码与自动化助手', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.4.1' },
    permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] },
  },
];
const MODELS = [{ modelId: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', description: '快' }];
const SESSIONS = [
  {
    id: 's1', title: 'WorkBuddy', agent_id: 'workbuddy', model: 'claude-haiku-4-5', cwd: ROOT,
    kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString(),
  },
];
const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: '这一版正文怎么分级？', created_at: new Date(now - 6e4).toISOString() },
  {
    id: 'm2', session_id: 's1', role: 'assistant', content: ANSWER, model: 'claude-haiku-4-5',
    author_agent_id: 'workbuddy', created_at: new Date(now).toISOString(),
    blocks: [{ id: 'b1', type: 'text', text: ANSWER, state: 'done' }],
  },
];

/* ── 起 dev server ──────────────────────────────────────────────────── */

function killTree(child) {
  if (!child || child.exitCode != null) return;
  spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 }); // 沙箱拦 reg/sc 时别让 spawnSync 永久阻塞
}

let vite = null;
async function startVite() {
  // 已经有一个 dev server 在跑就复用它 —— 反复起服务会让依赖预构建反复
  // 重建（每次都写 .vite/deps_temp），既慢又容易和别的验证线撞车
  try {
    const probe = await fetch(`${BASE}/`);
    if (probe.ok) {
      console.log('  · 复用已运行的 dev server');
      return;
    }
  } catch {
    /* 没有，往下自己起 */
  }
  const bin = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(bin)) throw new Error(`找不到 vite：${bin}`);
  vite = spawn(process.execPath, [bin, '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let log = '';
  vite.stdout?.on('data', d => (log += String(d)));
  vite.stderr?.on('data', d => (log += String(d)));
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (vite.exitCode != null) throw new Error(`vite 退出：\n${log}`);
    try {
      const res = await fetch(`${BASE}/`);
      if (res.ok) return log;
    } catch {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error(`vite 60s 未就绪：\n${log}`);
}

async function resolveChrome() {
  if (existsSync(SYSTEM_CHROME)) return SYSTEM_CHROME;
  const root = join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  const dirs = existsSync(root)
    ? (await readdir(root)).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    : [];
  for (const d of dirs) {
    const exe = join(root, d, 'chrome-win64', 'chrome.exe');
    if (existsSync(exe)) return exe;
  }
  throw new Error('找不到 Chromium：请先安装 Chrome 或 npx playwright install chromium');
}

/* ── 页面：桥桩 + /api 夹具 ─────────────────────────────────────────── */

async function newPage(browser, opts = {}) {
  const ctx = await browser.newContext({
    viewport: { width: opts.touch ? 680 : 1440, height: 900 }, deviceScaleFactor: 2, hasTouch: !!opts.touch,
  });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e)));
  await page.addInitScript(mode => {
    // 桥桩：只记录「走了哪个通道」，不真打开任何东西
    window.__extCalls = [];
    window.__browserCalls = [];
    window.clab = {
      // useTheme 挂载时会同步原生主题，缺这个方法会让整个 AppContent 崩掉
      setTheme: () => {},
      externalOpen: async url => {
        window.__extCalls.push(url);
        return true;
      },
      browserLoad: async url => {
        window.__browserCalls.push(url);
        return true;
      },
      browserState: async () => ({
        url: window.__browserCalls[window.__browserCalls.length - 1] || '',
        title: '',
        canGoBack: false,
        canGoForward: false,
        loading: false,
      }),
      onBrowserState: () => () => {},
      browserRect: () => {},
      browserVisible: () => {},
      openPath: async () => '',
    };
    try {
      localStorage.setItem('clab.link-open-mode', mode);
    } catch {
      /* ignore */
    }
  }, opts.mode || 'system');
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/runs/active')) return json({ runs: [] });
    if (url.includes('/api/chat/image?')) {
      const source = new URL(url).searchParams.get('source') || '';
      const [width, height] = source.endsWith('auth-qr.png') ? [800, 800]
        : source === 'wide.png' ? [1600, 800] : source === 'tall.png' ? [600, 2400] : [120, 45];
      return route.fulfill({ contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#eee"/><text x="8" y="26" font-style="italic">Heliyon</text></svg>` });
    }
    if (url.includes('/api/verify/results?')) return json({ verifications: [], reviewableMessageIds: ['m2'],
      reviewRounds: [{ id: 'm2', roundId: 'sample' }] });
    if (url.endsWith('/turn-records/edits/sample')) return json({ partial: false, files: [
      { id: 'script', path: 'src/answer/renderPlan.ts', added: 47, removed: 8 },
      { id: 'test', path: 'scripts/verify-a174-answer-render.ts', added: 16, removed: 0 },
    ] });
    if (url.includes('/api/chat')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
    if (url.includes('/api/permission-response')) return json({ ok: true });
    if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
    if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: MODELS });
    if (new URL(url).pathname.endsWith('/forwards')) return json({ forwards: [] });
    if (/\/api\/sessions\/[^/?]+(\?|$)/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      return json({
        session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0],
        project: null,
        messages: MESSAGES.filter(m => m.session_id === id),
        dangling: null,
      });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
    return json({});
  });
  return { ctx, page, pageErrors };
}

/**
 * 打开聊天页并等到答案真的渲染出来。
 *
 * 不用 `waitUntil: 'networkidle'`：dev server 首屏要把依赖预构建一遍，还会
 * 因为「依赖变了」触发热重载，`networkidle` 既等不到也等不稳。改成等**业务
 * 信号**（答案容器出现），并在依赖重建触发的整页 reload 上重试一次。
 */
async function openChat(page) {
  page.setDefaultTimeout(120000);
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.goto(`${BASE}/chat/s1`, { waitUntil: 'domcontentloaded', timeout: 120000 });
    try {
      await page.waitForSelector('[data-answer-markdown]', { timeout: 60000 });
      await page.waitForTimeout(900);
      return;
    } catch (e) {
      if (attempt === 2) throw e;
      console.log('  · 页面被 dev server 热重载打断，重试');
      await page.waitForTimeout(3000);
    }
  }
}

/** 穿透 shadow DOM 读行内链接的真实计算样式 */
const INLINE_LINKS = `(() => {
  const out = [];
  const walk = node => {
    if (node.shadowRoot) {
      for (const a of node.shadowRoot.querySelectorAll('a')) {
        const cs = getComputedStyle(a);
        const svg = a.querySelector('svg');
        out.push({
          href: a.getAttribute('href'),
          file: a.getAttribute('data-clab-file'),
          url: a.getAttribute('data-clab-url'),
          blocked: a.hasAttribute('data-clab-link-blocked'),
          ext: a.hasAttribute('data-clab-extlink'),
          icon: svg ? { width: getComputedStyle(svg).width, height: getComputedStyle(svg).height, stroke: getComputedStyle(svg).color } : null,
          color: cs.color,
          line: cs.textDecorationLine,
          thickness: cs.textDecorationThickness,
          offset: cs.textUnderlineOffset,
          selects: cs.userSelect,
        });
      }
    }
    for (const el of node.querySelectorAll ? node.querySelectorAll('*') : []) {
      if (el.shadowRoot) walk(el);
    }
  };
  walk(document.querySelector('[data-msg-list]') || document.body);
  return out;
})()`;

async function checkPreview(image, label) {
  await image.scrollIntoViewIfNeeded();
  const result = await image.evaluate(async img => {
    await img.decode();
    const box = img.getBoundingClientRect();
    const frame = img.closest('button').getBoundingClientRect();
    const column = img.closest('figure').getBoundingClientRect();
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const scale = Math.min(1, (column.width - 2) / img.naturalWidth, 10 * rem / img.naturalHeight);
    return {
      width: box.width, height: box.height,
      fits: Math.abs(box.width - img.naturalWidth * scale) <= 1 && Math.abs(box.height - img.naturalHeight * scale) <= 1,
      aligned: Math.abs(frame.left - column.left) <= 1 && Math.abs(frame.width - box.width - 2) <= 1 &&
        Math.abs(frame.height - box.height - 2) <= 1 && frame.right <= column.right + 1,
    };
  });
  ok(result.fits && result.aligned, label + '等比完整显示，边框紧贴图片并靠左', JSON.stringify(result));
}

let browser = null;
try {
  await mkdir(OUT, { recursive: true });
  console.log('\n[0] 启动 Vite dev server（不碰 dist）');
  await startVite();
  console.log(`  · ${BASE}`);

  const chrome = await resolveChrome();
  browser = await chromium.launch({ executablePath: chrome, headless: true });

  /* ── [1] 渲染：四种分级都出现 ───────────────────────────────────── */
  console.log('\n[1] 分级渲染：链接卡 / 证据块 / 代码改动卡 / 推测标签');
  {
    const { ctx, page, pageErrors } = await newPage(browser);
    await page.route('**/api/chat/image?*auth-qr.png*', route => route.fulfill({ status: 404, body: 'missing' }), { times: 1 });
    await openChat(page);

    ok((await page.locator('[data-answer-markdown]').count()) > 0, '答案容器已渲染');
    ok((await page.locator('[data-answer-links]').count()) === 1, '连续 3 条链接渲染成一个链接卡网格');
    ok(
      (await page.locator('[data-answer-links]').getAttribute('data-answer-links')) === '3',
      '网格里是 3 张卡（不是 1 张也不是 9 张）',
    );
    ok((await page.locator('[data-answer-link-card]').count()) === 3, '3 张链接卡');
    ok((await page.locator('[data-answer-evidence]').count()) === 1, '证据块出现 1 个');
    ok((await page.locator('[data-answer-code-card]').count()) === 1, '代码改动卡出现 1 个');

    const ready = await page.waitForFunction(() => {
      for (const host of document.querySelectorAll('[data-answer-markdown] t-chat-md-content')) {
        const lists = host.shadowRoot?.querySelectorAll('ol') ?? [];
        for (const list of lists) {
          if (!list.textContent.includes('的倾角一致。')) continue;
          return [...list.querySelectorAll('li')].map(row => ({
            strong: row.querySelector('strong')?.textContent,
            code: [...row.querySelectorAll('code')].map(code => code.textContent),
            rawMarkers: row.textContent.includes('**'),
          }));
        }
      }
      return null;
    });
    const items = await ready.jsonValue();
    ok(JSON.stringify(items) === JSON.stringify([
      { strong: '官方 A\\ 图标精确矢量还原', code: ['A\\', '24×24', '\\'], rawMarkers: false },
      { strong: '官方 ANTHROP\\C 几何字标', code: ['ANTHROP\\C', 'I', 'A\\'], rawMarkers: false },
    ]), '反斜杠保留在行内代码，列表的粗体与普通正文不会串位', JSON.stringify(items));

    const journals = page.locator('[data-answer-markdown] t-chat-md-content ol').filter({ hasText: 'Heliyon' });
    const titles = await journals.locator('li').evaluateAll(rows => rows.map(row => {
      const name = row.querySelector('strong em');
      return [row.textContent.trim(), row.querySelector('strong')?.textContent, name?.textContent,
        name && getComputedStyle(name).fontStyle];
    }));
    ok(JSON.stringify(titles) === JSON.stringify([
      ['另见 Nature', '另见 Nature', 'Nature', 'italic'],
      ['Heliyon（Elsevier，2024-06）', 'Heliyon（Elsevier，2024-06）', 'Heliyon', 'italic'],
    ]), '粗体开头和结尾的期刊名显示为斜体，正文不残留星号', JSON.stringify(titles));
    await journals.screenshot({ path: join(OUT, 'a174-journals.png') });
    const figure = page.locator('[data-answer-markdown] .tc-answer-figure img[alt="期刊排版"]');
    await figure.scrollIntoViewIfNeeded();
    await figure.evaluate(img => img.decode());
    ok(await figure.evaluate(img => img.clientWidth === img.naturalWidth && img.clientHeight === img.naturalHeight),
      '小图保持原始尺寸');
    const unavailable = page.locator('.tc-answer-figure-state').filter({ hasText: '当前会话无法读取' });
    ok((await unavailable.innerText({ timeout: 8000 })).includes('拖入输入框'), '本地图片读取失败时告诉用户如何继续');
    await unavailable.getByRole('button', { name: '重试' }).click();
    const qr = page.locator('.tc-answer-figure img[alt="授权二维码"]');
    await qr.evaluate(img => img.decode());
    await checkPreview(qr, '方图');
    const pathLink = page.locator('a[data-clab-file]').filter({ hasText: 'auth-qr.png' });
    ok(await qr.count() === 1 && await pathLink.count() === 1 && !await page.locator('[data-answer-document-card][data-format="PNG"]').count(),
      '嵌入图与反引号中的 Windows 路径保留一张图和一个行内入口，不追加图片文件卡');
    await pathLink.click({ timeout: 5000 });
    const enlarged = page.locator('.tc-chat-image-preview img').last();
    ok(await enlarged.evaluate(async img => { await img.decode(); return img.naturalWidth === 800; }),
      '反引号中的图片路径可打开原图');
    await page.keyboard.press('Escape');
    await enlarged.waitFor({ state: 'detached' });
    await qr.click();
    ok(await enlarged.evaluate(async img => { await img.decode(); return img.naturalWidth === 800 && img.clientWidth > 160; }),
      '缩略图点开后显示原图');
    await page.keyboard.press('Escape');
    await enlarged.waitFor({ state: 'detached' });
    const edits = page.locator('[data-turn-edits="m2"]');
    await edits.waitFor();
    ok((await edits.locator('[data-edit-file]').count()) === 2 && /\+63\s*-8/.test(await edits.innerText()),
      '改动卡列出两个文件，合计取自真实的增删行字段');
    await edits.locator('[data-edit-undo]').click();
    await edits.locator('[data-edit-confirm]').waitFor();
    await page.keyboard.press('Escape');
    ok(await edits.locator('[data-edit-confirm]').count() === 0, '撤销前可用 Escape 取消');

    // —— 链接卡视觉口径：2 列等宽、11px 域名、13px 标题
    const grid = await page.evaluate(() => {
      const g = document.querySelector('[data-answer-links]');
      const card = document.querySelector('[data-answer-link-card]');
      const host = card?.querySelector('.tc-answer-linkcard-host');
      const title = card?.querySelector('.tc-answer-linkcard-title');
      return {
        display: getComputedStyle(g).display,
        cols: getComputedStyle(g).gridTemplateColumns.split(' ').filter(Boolean).length,
        hostSize: host ? getComputedStyle(host).fontSize : null,
        hostMono: host ? getComputedStyle(host).fontFamily : null,
        titleSize: title ? getComputedStyle(title).fontSize : null,
        cardBorder: getComputedStyle(card).borderTopWidth,
      };
    });
    ok(grid.display === 'grid', '链接卡是 grid 布局', grid.display);
    ok(grid.cols === 2, '2×2 网格（两列）', grid.cols);
    ok(grid.hostSize === '11px', '域名 11px', grid.hostSize);
    ok(/mono|Consolas|Menlo|ui-monospace/i.test(grid.hostMono || ''), '域名等宽字体');
    ok(grid.titleSize === '13px', '标题 13px', grid.titleSize);
    ok(grid.cardBorder === '1px', '卡片只有发丝边（1px）', grid.cardBorder);

    // —— 证据块：单行摘要 + 展开
    const ev = await page.evaluate(() => {
      const root = document.querySelector('[data-answer-evidence]');
      const head = root.querySelector('[data-answer-evidence-toggle]');
      return {
        cmd: root.querySelector('.tc-answer-evidence-cmd').textContent,
        meta: root.querySelector('.tc-answer-evidence-meta').textContent,
        open: root.getAttribute('data-open'),
        body: root.querySelector('[data-answer-evidence-body]') !== null,
        headHeight: head.getBoundingClientRect().height,
      };
    });
    ok(ev.cmd === 'npm run verify:a174-answer-render', '摘要里是命令行本身', ev.cmd);
    ok(/^\d{2}:\d{2}\s+\d+\s*行$/.test(ev.meta.trim()), '摘要里带时间与行数', ev.meta);
    ok(ev.open === '0' && !ev.body, '默认折叠，正文不占位');
    ok(ev.headHeight < 40, '折叠时只有一行摘要的高度', `${Math.round(ev.headHeight)}px`);

    await page.locator('[data-answer-evidence-toggle]').click();
    await page.waitForTimeout(200);
    const evOpen = await page.evaluate(() => {
      const root = document.querySelector('[data-answer-evidence]');
      const pre = root.querySelector('[data-answer-evidence-body]');
      const bubble = root.closest('.tc-answer');
      return {
        open: root.getAttribute('data-open'),
        font: pre ? getComputedStyle(pre).fontSize : null,
        mono: pre ? getComputedStyle(pre).fontFamily : null,
        bg: pre ? getComputedStyle(pre).backgroundColor : null,
        surface: bubble ? getComputedStyle(bubble).backgroundColor : null,
      };
    });
    ok(evOpen.open === '1', '点击后展开');
    ok(evOpen.font === '12px', '证据正文 12px', evOpen.font);
    ok(/mono|Consolas|Menlo|ui-monospace/i.test(evOpen.mono || ''), '证据正文等宽');
    ok(evOpen.bg !== evOpen.surface, '证据正文底色比表面深一档（不是同一个色）', `${evOpen.bg} vs ${evOpen.surface}`);

    // —— 代码改动卡
    const code = await page.evaluate(() => {
      const b = document.querySelector('[data-answer-code-card]');
      return {
        path: b.getAttribute('data-code-path'),
        range: b.getAttribute('data-code-range'),
        text: b.textContent.replace(/\s+/g, ' ').trim(),
        tag: b.tagName,
        bg: getComputedStyle(b).boxShadow,
        border: getComputedStyle(b).borderTopWidth,
      };
    });
    ok(code.path === 'src/components/AnswerCards.tsx', '卡片带完整路径', code.path);
    ok(code.range === 'L128–L176', '卡片带行区间', code.range);
    ok(code.text.includes('+42') && code.text.includes('−7'), '卡片带 +42 −7', code.text);
    ok(code.border === '1px' && code.bg === 'none', '不做按钮感（无阴影，只有发丝边）');

    // —— 表格卡：吸顶 / 首列长文换行 / 数值右对齐 / 横向可滚 / 折叠阈值
    const tbl = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('[data-answer-table]')];
      const first = cards[0];
      const th = first.querySelector('thead th');
      const scroll = first.querySelector('[data-answer-table-scroll]');
      const rightCell = first.querySelector('td[data-align="right"]');
      const firstCell = first.querySelector('tbody td');
      const cellRect = firstCell.getBoundingClientRect();
      const textRange = document.createRange();
      textRange.selectNodeContents(firstCell);
      const lines = [...textRange.getClientRects()];
      return {
        count: cards.length,
        sticky: getComputedStyle(th).position,
        headBg: getComputedStyle(th).backgroundColor,
        firstColWraps: new Set(lines.map(line => line.top)).size > 1,
        firstColFits: lines.every(line => line.right <= cellRect.right && line.left >= cellRect.left),
        rightAlign: rightCell ? getComputedStyle(rightCell).textAlign : null,
        rightText: rightCell ? rightCell.textContent.trim() : null,
        overflowX: getComputedStyle(scroll).overflowX,
      };
    });
    ok(tbl.count === 4, '四张结构化表格卡（阶段 / 宽表 / 十二行 / 负值回退）', tbl.count);
    ok(tbl.sticky === 'sticky', '表头 position: sticky（吸顶）', tbl.sticky);
    ok(tbl.firstColWraps && tbl.firstColFits, '首列长文字在单元格内换行');
    ok(tbl.rightAlign === 'right', '数值列右对齐', `${tbl.rightAlign} / ${tbl.rightText}`);
    ok(tbl.overflowX === 'auto', '表格滚动容器可横向滚动', tbl.overflowX);

    const wide = await page.evaluate(() => {
      const card = [...document.querySelectorAll('[data-answer-table]')].find(c => c.textContent.includes('首屏渲染耗时'));
      const sc = card.querySelector('[data-answer-table-scroll]');
      return { scrollWidth: sc.scrollWidth, clientWidth: sc.clientWidth };
    });
    ok(wide.scrollWidth > wide.clientWidth, '宽表内容真的超出容器（横向滚动有实际作用）', `${wide.scrollWidth} > ${wide.clientWidth}`);

    const foldCard = page.locator('[data-answer-table][data-table-rows="12"]');
    ok((await foldCard.count()) === 1, '十二行表格存在');
    const actions = foldCard.locator('[data-answer-table-actions]');
    const copy = actions.getByRole('button').first();
    const actionOpacity = () => copy.evaluate(button => getComputedStyle(button).opacity);
    await foldCard.locator('thead th').first().hover();
    ok((await actionOpacity()) === '0', '鼠标在表头左侧时隐藏表格工具');
    await actions.hover();
    ok((await actionOpacity()) === '1', '移到表格右上角时显示复制和放大');
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async text => { window.__copiedTable = text; } },
    }));
    await copy.click();
    const tableCopy = await page.evaluate(() => window.__copiedTable);
    ok(tableCopy?.split('\n').length === 13 && tableCopy.includes('12\t第 12 项检查\t通过'),
      '复制包含表头和折叠中的所有行，列以制表符分隔');
    await actions.getByRole('button').last().click();
    const tableDialog = foldCard.getByRole('dialog');
    ok((await tableDialog.locator('tbody tr').count()) === 12, '放大后可查看完整表格');
    await tableDialog.getByRole('button', { name: '关闭表格', exact: true }).click();
    await tableDialog.waitFor({ state: 'hidden' });
    await foldCard.locator('thead th').first().hover();
    ok((await actionOpacity()) === '0', '移开后表格工具收起');
    await foldCard.locator('[data-answer-table-scroll]').focus();
    await page.keyboard.press('Shift+Tab');
    ok((await actionOpacity()) === '1', '键盘聚焦时显示表格工具');
    await foldCard.locator('[data-answer-table-scroll]').focus();
    ok((await foldCard.getAttribute('data-table-visible')) === '8', '默认只显示 8 行（折叠阈值生效）');
    ok(/展开全部 12 行/.test(await foldCard.locator('[data-answer-table-fold]').innerText()), '折叠按钮文案是「展开全部 12 行」');
    await foldCard.locator('[data-answer-table-fold]').click();
    await page.waitForTimeout(250);
    ok((await foldCard.getAttribute('data-table-visible')) === '12', '展开后 12 行全部可见');
    ok(/收起/.test(await foldCard.locator('[data-answer-table-fold]').innerText()), '展开后按钮变成「收起」');

    // 展开后纵向滚动，表头必须钉在容器顶部
    const sticky = await page.evaluate(() => {
      const card = [...document.querySelectorAll('[data-answer-table]')].find(c => c.dataset.tableRows === '12');
      const sc = card.querySelector('[data-answer-table-scroll]');
      sc.scrollTop = 60;
      const th = card.querySelector('thead th');
      const a = sc.getBoundingClientRect();
      const b = th.getBoundingClientRect();
      return { scrollable: sc.scrollHeight > sc.clientHeight, delta: Math.round(b.top - a.top), scrollTop: sc.scrollTop };
    });
    ok(sticky.scrollable, '展开后纵向可滚（否则吸顶无从验证）');
    ok(Math.abs(sticky.delta) < 2, '纵向滚动后表头仍贴在容器顶部', `delta=${sticky.delta}px, scrollTop=${sticky.scrollTop}`);
    await foldCard.locator('[data-answer-table-fold]').click();
    await page.waitForTimeout(200);

    // —— 图表卡：两列数值成功；负值/多列/缺行回退表格
    const chart = await page.evaluate(() => {
      const c = document.querySelector('[data-answer-chart]');
      if (!c) return null;
      const bars = [...c.querySelectorAll('[data-chart-bar]')].map(b => ({
        value: Number(b.dataset.chartValue),
        ratio: b.getBoundingClientRect().width / b.parentElement.getBoundingClientRect().width,
        bg: getComputedStyle(b).backgroundColor,
      }));
      return {
        rows: Number(c.dataset.chartRows),
        labelHeader: c.querySelector('[data-chart-label-header]').textContent,
        valueHeader: c.querySelector('[data-chart-value-header]').textContent,
        bars,
        toggle: c.querySelector('[data-answer-chart-toggle]').textContent,
      };
    });
    ok(!!chart && chart.rows === 3, '两列数值表升级成图表卡（3 行条形）');
    ok(!!chart && chart.labelHeader === '渠道' && chart.valueHeader === '访问量', '图卡标题取自表头');
    ok(!!chart && chart.bars.length === 3, '3 根条形');
    ok(!!chart && chart.bars[0].value === 1820 && chart.bars[0].ratio > 0.98, '最大值条形占满轨道', chart?.bars[0]?.ratio);
    ok(
      !!chart && Math.abs(chart.bars[1].ratio - 940 / 1820) < 0.03 && Math.abs(chart.bars[2].ratio - 460 / 1820) < 0.03,
      '条形长度与数值成比例',
      chart?.bars.map(b => b.ratio.toFixed(3)).join(','),
    );
    ok(!!chart && chart.toggle.includes('查看表格'), '图卡保留「查看表格」回退入口', chart?.toggle);

    ok((await page.locator('[data-answer-chart]').count()) === 1, '含负值的两列表没有画图（全页只有 1 个图表卡）');
    const fallback = await page.evaluate(() => {
      const card = [...document.querySelectorAll('[data-answer-table]')].find(c => c.textContent.includes('变更类型'));
      return !!card && Number(card.dataset.tableRows) === 3;
    });
    ok(fallback, '负值表回退成普通表格卡');

    await page.locator('[data-answer-chart-toggle]').click();
    await page.waitForTimeout(250);
    ok((await page.locator('[data-answer-table]').count()) === 5, '图卡展开后能看到原始表格（数据回退路径）');
    await page.locator('[data-answer-chart-toggle]').click();
    await page.waitForTimeout(200);

    // —— 推测标签：只留标签，没有虚线框
    const guess = await page.evaluate(() => {
      const tags = [];
      for (const host of document.querySelectorAll('t-chat-md-content')) {
        const sr = host.shadowRoot;
        if (!sr) continue;
        for (const t of sr.querySelectorAll('[data-guess-tag]')) {
          const cs = getComputedStyle(t);
          tags.push({ text: t.textContent, border: cs.borderTopWidth, style: cs.borderTopStyle, dashed: cs.borderTopStyle === 'dashed' });
        }
      }
      // 标记本身不应再以原文出现
      const plain = [];
      for (const host of document.querySelectorAll('t-chat-md-content')) {
        const sr = host.shadowRoot;
        if (!sr) continue;
        for (const p of sr.querySelectorAll('p')) plain.push(p.textContent);
      }
      return { tags, hasMarker: plain.some(t => t.includes('[推测]')) };
    });
    ok(guess.tags.length >= 1, '「推测」渲染成标签');
    ok(guess.tags.every(t => t.text === '推测'), '标签文字就是「推测」');
    ok(guess.tags.every(t => t.border === '1px' && t.style === 'solid'), '细实线边框（不是虚线框）', guess.tags.map(t => `${t.border}/${t.style}`).join(','));
    ok(!guess.hasMarker, '原文里的 [推测] 标记已被标签替换');

    // —— 行内链接：安全与样式
    const anchors = await page.evaluate(INLINE_LINKS);
    const files = anchors.filter(l => l.file !== null);
    ok(files.length === 1 && files[0].href === '#clab-file-0-png' && files[0].file === '0' && !files[0].ext && !files[0].url,
      '本地路径只使用对应的文件索引，不暴露文件地址或触发外链处理');
    const links = anchors.filter(l => l.file === null);
    ok(links.length >= 2, '段落里的行内链接被装饰', `${links.length} 个 <a>`);
    ok(links.every(l => !l.href || /^https?:\/\//i.test(l.href)), '没有 javascript:/data: 之类的 href');
    ok(links.every(l => l.href === null || l.ext), '所有 http(s) 链接都打了 data-clab-extlink');
    const primary = await page.evaluate(() => {
      const v = getComputedStyle(document.documentElement).getPropertyValue('--td-text-color-primary').trim();
      const probe = document.createElement('span');
      probe.style.color = v;
      document.body.appendChild(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    });
    const docs = links.find(l => (l.url || '').includes('example.com/docs'));
    ok(!!docs, '找得到正文里的目标链接（含前导空白也算）', links.map(l => l.url).join(' | '));
    ok(!!docs && docs.color === primary, '链接用前景色，没有彩色强调', `${docs?.color} vs ${primary}`);
    ok(!!docs && /underline/i.test(docs.line), '有下划线', docs?.line);
    ok(!!docs && docs.thickness === '1px', '下划线 1px', docs?.thickness);
    ok(!!docs && docs.offset === '3px', '下划线 offset 3px', docs?.offset);
    ok(!!docs && docs.icon && docs.icon.width === '11px' && docs.icon.height === '11px', '外链图标 11px', docs?.icon?.width);
    ok(!docs || docs.selects !== 'none', '链接文字仍可选中（没被装饰影响）');

    // —— 悬浮提示：完整地址 + 两个次要动作
    const target = page.locator('t-chat-md-content a[data-clab-extlink]').first();
    await target.hover();
    await page.waitForTimeout(250);
    const tip = await page.evaluate(() => {
      const el = document.querySelector('[data-answer-link-tip]');
      if (!el) return { missing: true };
      return {
        missing: false,
        show: el.getAttribute('data-show'),
        url: el.querySelector('[data-link-tip-url]').textContent,
        actions: [...el.querySelectorAll('[data-link-action]')].map(b => b.getAttribute('data-link-action')),
        visible: el.getBoundingClientRect().width > 0,
      };
    });
    ok(!tip.missing && tip.show === '1' && tip.visible, 'hover 后提示可见');
    ok(!tip.missing && /^https?:\/\//.test(tip.url || ''), '提示里是完整地址', tip.url);
    ok(!tip.missing && tip.actions.includes('in-app') && tip.actions.includes('external'), '提示里有两个打开方式', (tip.actions || []).join(','));

    // —— 点击默认走系统浏览器
    await target.click();
    await page.waitForTimeout(200);
    const ext = await page.evaluate(() => window.__extCalls);
    ok(ext.length === 1 && /^https?:\/\//.test(ext[0]), '默认点击走 shell.openExternal（一条，且是 http(s)）', ext.join(','));

    // —— 次要动作「在应用内打开」走浏览标签页
    await target.hover();
    await page.waitForTimeout(200);
    await page.evaluate(() => document.querySelector('[data-link-action="in-app"]').click());
    await page.waitForTimeout(700);
    const inApp = await page.evaluate(() => ({
      calls: window.__browserCalls,
      panel: document.querySelector('[data-tc-column="workspace"]') !== null,
    }));
    ok(inApp.calls.length >= 1 && /^https?:\/\//.test(inApp.calls[0]), '次要动作走应用内浏览视图（browserLoad）', inApp.calls.join(','));
    ok(inApp.panel, '工作区面板被打开（否则用户看不到标签页）');

    // —— 截图（浅色）
    await page.evaluate(() => {
      const buttons = [...document.querySelectorAll('[data-answer-evidence-toggle]')];
      if (document.querySelector('[data-answer-evidence][data-open="1"]')) return;
      buttons[0]?.click();
    });
    await page.waitForTimeout(300);
    const themeProbe = () =>
      page.evaluate(() => {
        const th = document.querySelector('[data-answer-table] thead th');
        const bar = document.querySelector('[data-chart-bar]');
        const card = document.querySelector('[data-answer-table]');
        return {
          headBg: getComputedStyle(th).backgroundColor,
          headText: getComputedStyle(th).color,
          cardBg: getComputedStyle(card).backgroundColor,
          barBg: getComputedStyle(bar).backgroundColor,
        };
      });
    const themeLight = await themeProbe();

    const shot = page.locator('.tc-bubble-assistant').last();
    await page.screenshot({ path: join(OUT, 'a174-light.png'), fullPage: false });
    await shot.screenshot({ path: join(OUT, 'a174-light-answer.png') });
    await page.locator('[data-answer-table]').first().screenshot({ path: join(OUT, 'a174-light-table.png') });
    await page.locator('[data-answer-chart]').screenshot({ path: join(OUT, 'a174-light-chart.png') });

    // —— 截图（深色）
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(OUT, 'a174-dark.png'), fullPage: false });
    await shot.screenshot({ path: join(OUT, 'a174-dark-answer.png') });
    await page.locator('[data-answer-table]').first().screenshot({ path: join(OUT, 'a174-dark-table.png') });
    await page.locator('[data-answer-chart]').screenshot({ path: join(OUT, 'a174-dark-chart.png') });
    const themeDark = await themeProbe();
    await page.evaluate(() => document.documentElement.classList.remove('dark'));

    // 表格 / 图表必须跟着主题走（不是写死的浅色）
    ok(themeLight.headBg !== themeDark.headBg, '表头底色随主题切换', `${themeLight.headBg} → ${themeDark.headBg}`);
    ok(themeLight.headText !== themeDark.headText, '表头文字色随主题切换', `${themeLight.headText} → ${themeDark.headText}`);
    ok(themeLight.cardBg !== themeDark.cardBg, '表格卡底色随主题切换', `${themeLight.cardBg} → ${themeDark.cardBg}`);
    ok(themeLight.barBg !== themeDark.barBg, '图表条形色随主题切换', `${themeLight.barBg} → ${themeDark.barBg}`);

    // 深色主题下再验一次「没有彩色强调」与对比度
    const darkStyle = await page.evaluate(() => {
      const roots = document.documentElement;
      const cs = getComputedStyle(roots);
      return { fg: cs.getPropertyValue('--td-text-color-primary').trim() };
    });
    ok(darkStyle.fg.length > 0, '深色主题令牌存在', darkStyle.fg);

    ok(pageErrors.length === 0, '没有运行时报错', pageErrors.join(' | '));
    await ctx.close();
  }

  {
    const { ctx, page } = await newPage(browser, { touch: true });
    await openChat(page);
    const card = page.locator('[data-answer-table]').first();
    const expand = card.locator('[data-answer-table-actions] button').last();
    ok(await expand.evaluate(button => matchMedia('(hover: none)').matches && getComputedStyle(button).opacity === '1'),
      '触屏上无需悬停即可使用表格工具');
    await expand.tap();
    ok(await card.getByRole('dialog').isVisible(), '触屏可点开放大的表格');
    await ctx.close();
  }

  {
    const { ctx, page } = await newPage(browser);
    const content = [
      '![横图](wide.png)', '![长截图](tall.png)',
      '![左图](auth-qr.png) ![右图](wide.png)',
      '![一](auth-qr.png)\n![二](auth-qr.png)\n![三](auth-qr.png)',
      '| 原稿 | 定稿 |\n| --- | --- |\n| ![一](auth-qr.png) | ![二](wide.png) |',
      '| A | B | C | D | E |\n| --- | --- | --- | --- | --- |\n| ![一](tall.png) | ![二](wide.png) | ![三](wide.png) | ![四](wide.png) | ![五](wide.png) |',
    ].join('\n\n');
    await page.route('**/api/sessions/s1*', route => route.fulfill({ json: {
      session: SESSIONS[0], messages: [MESSAGES[0], { ...MESSAGES[1], content, blocks: [{ type: 'text', text: content, state: 'done' }] }],
    } }));
    await openChat(page);
    for (const [width, height] of [[1280, 760], [540, 460]]) {
      await page.setViewportSize({ width, height });
      for (const label of ['横图', '长截图']) {
        await checkPreview(page.locator(`.tc-answer-figure img[alt="${label}"]`), width + 'px ' + label);
      }
      const pair = page.locator('[data-image-layout="row"]').first();
      await pair.scrollIntoViewIfNeeded();
      await pair.locator('img').nth(1).waitFor();
      const [left, right] = await pair.locator('img').evaluateAll(async images => {
        await Promise.all(images.map(img => img.decode()));
        return images.map(img => img.closest('button').getBoundingClientRect().toJSON());
      });
      const column = await pair.boundingBox();
      const wraps = column.width < left.width + 12 + right.width;
      ok(Math.abs(left.height - right.height) < 1 && left.width < right.width &&
        (wraps ? Math.abs(right.top - left.bottom - 12) < 1 && right.left === left.left
          : right.top === left.top && Math.abs(right.left - left.right - 12) < 1),
        width + 'px 双图保留各自比例和 12px 间距', wraps ? '换行' : '并排');
      if (width === 1280) {
        await pair.locator('img').first().click();
        const full = page.locator('.tc-chat-image-preview img').last();
        await full.evaluate(img => img.decode());
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(() => Array.from(document.querySelectorAll('.tc-chat-image-preview img'))
          .some(img => img.naturalWidth === 1600), undefined, { timeout: 5000 });
        await page.keyboard.press('Escape');
        await full.waitFor({ state: 'detached' });
        ok(true, '从第一张切换到第二张原图并退出');
      }
      const three = page.locator('[data-image-layout="row"]').nth(1);
      await three.scrollIntoViewIfNeeded();
      await three.locator('img').nth(2).waitFor();
      ok(await three.locator('img').count() === 3, '同段换行的三图共用一个图集');
      for (const [mode, count, max] of [['regular', 2, 200], ['compact', 5, 256]]) {
        const grid = page.locator('[data-image-layout="' + mode + '"]');
        await grid.scrollIntoViewIfNeeded();
        await grid.locator('img').nth(count - 1).waitFor();
        ok(await grid.locator('.tc-chat-image-heading').count() === count &&
          await grid.evaluate(async (el, max) => {
            const images = [...el.querySelectorAll('img')];
            await Promise.all(images.map(img => img.decode()));
            return el.scrollWidth <= el.clientWidth + 1 && images.every(img =>
              img.clientHeight <= max && Math.abs(img.clientHeight - img.clientWidth * img.naturalHeight / img.naturalWidth) <= 2);
          }, max), width + 'px ' + count + ' 列图片表格保留标题和比例，窄窗无溢出');
      }
    }
    await ctx.close();
  }

  /* ── [2] 设置项：两档可切换、会落盘 ─────────────────────────────── */
  console.log('\n[2] 设置：链接默认打开方式');
  {
    const { ctx, page, pageErrors } = await newPage(browser);
    await page.setDefaultTimeout(120000);
    await page.goto(`${BASE}/settings`, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.locator('[data-settings-section="profile"]').click();
    await page.waitForSelector('[data-link-open-setting]', { timeout: 60000 });
    await page.waitForSelector('[data-link-open-select]', { timeout: 60000 });
    ok((await page.locator('[data-link-open-setting]').count()) === 1, '设置页有「链接打开方式」区块');
    ok((await page.locator('[data-link-open-option="system"]').count()) === 1, '有「系统浏览器」选项');
    ok((await page.locator('[data-link-open-option="in-app"]').count()) === 1, '有「应用内打开」选项');
    const beforeSel = await page.evaluate(
      () =>
        document
          .querySelector('[data-link-open-option][aria-selected="true"]')
          ?.getAttribute('data-link-open-option') ?? ''
    );
    ok(beforeSel === 'system', '显示夹具中已选择的系统浏览器', beforeSel);
    // 自绘下拉：点开面板再点选项（原生 selectOption 不再适用）
    await page.locator('[data-link-open-select]').click();
    await page.waitForTimeout(200);
    await page.locator('[data-link-open-option="in-app"]').click();
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => {
      const selected = document.querySelector('[data-link-open-option][aria-selected="true"]');
      return {
        stored: localStorage.getItem('clab.link-open-mode'),
        value: selected?.getAttribute('data-link-open-option') ?? '',
        inApp: document
          .querySelector('[data-link-open-option="in-app"]')
          ?.getAttribute('aria-selected') === 'true',
        system: document
          .querySelector('[data-link-open-option="system"]')
          ?.getAttribute('aria-selected') === 'true',
      };
    });
    ok(after.value === 'in-app' && after.inApp === true && after.system === false, '选中态切换正确', `${after.value}/${after.inApp}/${after.system}`);
    ok(after.stored === 'in-app', '偏好写进 localStorage 镜像（落盘由 A135 链路保证）', after.stored);
    ok(pageErrors.length === 0, '设置页没有运行时报错', pageErrors.join(' | '));
    await ctx.close();
  }

  console.log(`\n截图：${join(OUT, 'a174-light.png')} / ${join(OUT, 'a174-dark.png')}`);
  console.log(`\n${failures.length === 0 ? '全部通过' : '存在失败'}：${total - failures.length} 通过 / ${failures.length} 失败`);
  if (failures.length) console.log(failures.map(f => `  · ${f}`).join('\n'));
} catch (e) {
  console.error('\n闸门执行失败：', e?.stack || e);
  failures.push('闸门执行异常');
} finally {
  if (browser) await browser.close().catch(() => {});
  killTree(vite);
  process.exit(failures.length === 0 ? 0 : 1);
}
