/**
 * A141 验证：① 权限模式菜单图标过大 ② 模型选框宽度自适应 ③ 隐私页重设计 + 遥测删除。
 *
 * ## 为什么这一棒先量再改
 *
 * 用户给的是三张缩小截图，本项目已因此误判过四次（A134 / A136 / P0-2 / A139）。
 * 所以先跑只读探针（`.tmp/probe-icons-chips.mjs`、`.tmp/probe-a141-perm.mjs`、
 * `.tmp/probe-a141-namewidth.mjs`、`.tmp/probe-a141-chevron.mjs`），实测结论：
 *
 *   ① 权限菜单里的 `<svg>` 渲染成 **24×24**（lucide 默认），压在 13px 的标签旁边，
 *      行高被撑到 36px —— 用户说「明显太大」是真的。
 *   ② 模型芯片固定 `w-[140px]`：`Auto` 的名字只占 27.8px（112px 空气），
 *      `DeepSeek-V4.1-Flash (sg)` 只分到 96px 被截断 —— 两头都不对。
 *   ③ 模型浮层 272px 时最长行 `nameTruncated: true`，且倍率被挤到
 *      `multRight: 32`（选中行的 ✓ 与倍率挤在一起）。
 *   ④ 输入区四处 `suffixIcon={<ChevronDown />}` 全是 24px —— 与 ① 同一类问题。
 *   ⑤ 隐私页还在讲「匿名使用统计」并给一个开关，而端点默认是空的：
 *      等于给用户一个**永远不会生效的开关**，比不给更误导。
 *
 * ## 反向探针
 *
 * `--probe-old` 用注入样式/节点把五处改动全部退回旧版（24px 图标、140px 芯片、
 * 272px 浮层、加回统计开关、去掉点星卡），断言必须变红。
 * 源码契约那一段（遥测文件已删）**不可探针**——它读的是磁盘上的文件，
 * 运行时改不动；这一段靠「直接读源码」本身成立，不需要探针。
 *
 * 运行：node scripts/verify-a141-density-and-privacy.mjs [--probe-old]（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir, access } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'a141');
const REPO_URL = 'https://github.com/Rimagination/clab';
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();
const PROBE = process.argv.includes('--probe-old');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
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

const AGENTS = [{
  id: 'a1', name: 'WorkBuddy', vendor: 'v', kind: 'sdk', icon: 'workbuddy',
  color: '#0EC8A9', description: 'x', capabilities: ['chat'],
  status: { availability: 'ready', version: '1' },
}];

/**
 * 三档真实名字 + 一个病态长的名字。
 *
 * 前三个取自 `data/model-catalog.json` 的实测宽度（塞进真实 DOM 量的，不是估算）：
 *   Auto 27.8px / Hy3 22.5px / DeepSeek-V4.1-Flash (sg) 146.2px
 * 芯片固定开销实测 34px（左右内边距 16 + gap 4 + 箭头 14）。
 * 第四个是人造的超长名：真实清单里最宽的是 `DeepSeek V4 Flash Vision Exp`
 * = 170.7px，连它也不该被省略，所以「上限与省略」只能靠人造名字来验。
 */
const MODELS = [
  { modelId: 'm-short', name: 'Auto', providerName: 'Anthropic', multiplier: '0.00x', tag: '免费' },
  { modelId: 'm-mid', name: 'Hy3', providerName: 'Z.AI', multiplier: '0.30x', tag: '限时免费' },
  { modelId: 'm-long', name: 'DeepSeek-V4.1-Flash (sg)', providerName: 'OpenCode', multiplier: '0.03x', tag: '付费' },
];
const OVERFLOW_MODEL = {
  modelId: 'm-overflow',
  name: 'DeepSeek-V4.1-Flash-Vision-Extended-2026-Pro',
  providerName: 'OpenCode', multiplier: '0.05x', tag: '付费',
};

const SESSION = {
  id: 's1', title: '测试会话', agent_id: 'a1', model: 'm-short', kind: 'chat',
  project_id: null, cwd: '', created_at: new Date().toISOString(),
};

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

async function newPage({ models = MODELS } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/runs/active')) return json({ runs: [] });
    if (/\/api\/agents\/custom/.test(url)) return json({ agents: [] });
    if (/\/api\/agent-credentials/.test(url)) return json({ credentials: [] });
    if (/\/api\/agents(\/|$)/.test(url) && !/probe/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/memory/.test(url)) return json({ core: '', user: '', skills: [], budget: { used: 0, limit: 800 } });
    if (/\/api\/kb\/status/.test(url)) return json({
      initialized: true, chunkCount: 12, sessionCount: 2, sizeBytes: 2048,
      lastBackfillAt: '2026-12-24T00:00:00.000Z',
      scopePolicy: { allowProject: false, allowAll: false },
      policy: { allowProject: false, allowAll: false },
      optedOut: 0, disabledSessionCount: 0,
      disabledByReason: { user: 0, autoFailure: 0 }, disabledSessions: [],
    });
    if (/\/api\/kb\/tool-policy/.test(url)) return json({ maxPerTurn: 2, agents: [] });
    if (/\/api\/knowledge\/sources/.test(url)) return json({ sources: [] });
    if (/\/api\/permission-rules/.test(url)) return json({ rules: [] });
    if (/\/api\/models/.test(url)) return json({ models });
    if (/\/api\/user-profile/.test(url)) return json({ nickname: '', avatar: '' });
    if (/\/api\/projects/.test(url)) return json({ projects: [] });
    if (/\/api\/check-login/.test(url)) return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    if (/\/api\/sessions\/[^/]+$/.test(url)) return json({ session: SESSION, messages: [] });
    if (/\/api\/sessions/.test(url)) return json({ sessions: [SESSION] });
    return json({});
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  return { ctx, page, errors };
}

/**
 * 反向探针：把五处改动退回旧版。
 *
 * 用 `!important` 注入样式而不是删节点 —— 芯片宽度、浮层宽度、图标尺寸
 * 都是**计算样式**决定的，删掉 class 不一定回得去；直接钉死旧数值最可靠。
 * 统计开关与点星卡是节点层面的东西，用 MutationObserver 持续补/删，
 * 避免「扫描时还没渲染」的假绿（A139 踩过一次）。
 */
async function applyProbe(page) {
  if (!PROBE) return;
  await page.addStyleTag({
    content: `
      [data-permission-mode-select] svg, .permission-select-popup svg { width:24px !important; height:24px !important; }
      [data-model-trigger] { width:140px !important; max-width:140px !important; }
      [data-model-popup] { width:272px !important; }
      [data-model-trigger] svg, [data-permission-mode-select] .t-input__suffix svg { width:24px !important; height:24px !important; }
    `,
  });
  await page.evaluate(() => {
    /* 还原「菜单展开时叠着一块 tooltip」的旧版结果。
       `disabled` 是编译进 bundle 的 JSX 属性，运行时改不回去 ——
       所以这里直接造一块同款浮层（同样 pointer-events:none，与真实实现一致），
       用来证明「可见 tooltip 数 === 0」这条断言确实会因为它的存在而变红，
       而不是一条永远绿的摆设。 */
    const tip = document.createElement('div');
    tip.className = 't-popup t-tooltip';
    tip.style.cssText = 'position:fixed;left:40px;top:40px;width:180px;height:32px;background:#fff;pointer-events:none;z-index:9999;';
    document.body.appendChild(tip);

    const patch = () => {
      document.querySelectorAll('[data-about-star]').forEach(el => el.remove());
      /* 2026-10-29：第三方许可区也一起摘。
         不摘的话，新加的 6 条断言在探针下依然全绿 —— 就证明不了它们有区分力，
         而「区块被顺手删掉」正是这 6 条要防的那种退化。 */
      document.querySelectorAll('[data-about-licenses]').forEach(el => el.remove());
      const host = document.querySelector('[data-about-privacy]');
      if (host && !host.querySelector('.t-switch')) {
        const s = document.createElement('div');
        s.className = 't-switch';
        s.textContent = '允许发送匿名统计';
        host.appendChild(s);
      }
    };
    patch();
    new MutationObserver(patch).observe(document.body, { childList: true, subtree: true });
  });
  console.log('  ⚠️ --probe-old：六处改动已退回旧版，下面的断言应当变红\n');
}

/** 进入会话（输入区只有选中会话后才渲染） */
async function gotoSession(page) {
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await page.locator('[data-conversation-item="s1"]').click();
  /**
   * 2026-10-29：这里原来是固定 `waitForTimeout(900)`，赌「900ms 内会话页渲染完」。
   *
   * 赌输的形态是 [6] 段两条 `undefinedpx` 假红：`path` 已经是 `/chat/s1`（点击成功了），
   * 但 `document.querySelector('[data-model-trigger]')` 返回 null —— React 还没把
   * 输入区提交上去。用同一段单独跑 6 次全部量到 14px，说明**不是产品缺陷**，
   * 而是「跑完整条脚本时机器更忙，900ms 不够」。
   *
   * 改成等元素真的出现。等不到就照旧红（不能因为等待失败就放行）——
   * 所以 `catch` 里什么都不做，交给后面的断言去判。
   */
  await page.waitForSelector('[data-model-trigger]', { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(200);
  await applyProbe(page);
}

async function gotoAbout(page) {
  await page.goto(base + '/settings', { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-settings-modal]', { timeout: 8000 });
  await page.locator('[data-settings-section="about"]').first().click();
  await page.waitForTimeout(500);
  await applyProbe(page);
}

// ══════════ [1] 源码契约：代码里确实不再收集任何信息 ══════════
console.log('\n[1] 源码契约：遥测链路已整体删除');
{
  const gone = await access(join(ROOT, 'electron/analytics.ts'), FS.F_OK).then(() => false, () => true);
  ok(gone, 'electron/analytics.ts 已不存在（不是留着不引用）');

  const main = await readFile(join(ROOT, 'electron/main.ts'), 'utf8');
  // 先剥注释再判：注释里写「analytics」不构成收集能力，
  // 但把注释里的字当成实现来判会把「已删」误报成「还在」。
  const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const mainCode = strip(main);
  ok(!/analytics/i.test(mainCode), 'main.ts 代码里没有 analytics 引用（注释已剥离）');
  ok(!/TELEMETRY|install_id|session\/start/.test(mainCode), 'main.ts 没有上报端点或安装 ID 的痕迹');
  ok(!/ipcMain\.handle\('clab:analytics/.test(mainCode), 'main.ts 不再注册 clab:analytics-* IPC');

  const preload = await readFile(join(ROOT, 'electron/preload.cjs'), 'utf8');
  const preloadCode = strip(preload);
  ok(!/analytics/i.test(preloadCode), 'preload 不再向前端暴露统计接口');

  // 全仓扫一遍：只要还有一处引用，说明删得不干净
  const { execSync } = await import('node:child_process');
  let hits = '';
  try {
    hits = execSync(
      'grep -rIl "clab:analytics\\|TELEMETRY_ENDPOINT" src electron server 2>/dev/null || true',
      { encoding: 'utf8' }
    ).trim();
  } catch { hits = ''; }
  ok(hits === '', '全仓无 clab:analytics / TELEMETRY_ENDPOINT 残留', hits || '无');
}

// ══════════ [2] 权限菜单：图标回到 14px，与 13px 标签成比例 ══════════
console.log('\n[2] 权限模式菜单：图标 14px，不再压过标签');
{
  const { ctx, page, errors } = await newPage();
  await gotoSession(page);

  const triggerIcon = await page.locator('[data-permission-mode-select] svg').first().evaluate(el => {
    const b = el.getBoundingClientRect();
    return +b.width.toFixed(1);
  });
  ok(triggerIcon === 14, '触发器内的模式图标是 14px', `${triggerIcon}px`);

  await page.locator('[data-permission-mode-select] .t-select').first().click();
  await page.waitForTimeout(600);

  const rows = await page.locator('.permission-select-popup .t-select-option').evaluateAll(els => els.map(el => {
    const svg = el.querySelector('svg');
    const b = el.getBoundingClientRect();
    const label = [...el.querySelectorAll('span')].find(s => s.textContent.trim() && !s.querySelector('svg'));
    const lb = label ? label.getBoundingClientRect() : null;
    const slot = svg ? svg.parentElement.getBoundingClientRect() : null;
    return {
      text: el.textContent.trim().replace(/\s+/g, ' '),
      rowH: +b.height.toFixed(1),
      svgW: svg ? +svg.getBoundingClientRect().width.toFixed(1) : null,
      svgH: svg ? +svg.getBoundingClientRect().height.toFixed(1) : null,
      slotW: slot ? +slot.width.toFixed(1) : null,
      labelPx: label ? parseFloat(getComputedStyle(label).fontSize) : null,
      labelW: lb ? +lb.width.toFixed(1) : null,
    };
  }));

  ok(rows.length === 4, '菜单四档都在（否则下面的逐项断言是空转）', `${rows.length} 行`);
  for (const r of rows) {
    ok(r.svgW === 14 && r.svgH === 14, `「${r.text}」图标 14×14`, `${r.svgW}×${r.svgH}`);
  }
  // 判据不是「等于 14」而是「不比标签大」—— 换字号时这条仍然成立
  const worst = rows.reduce((a, r) => Math.max(a, r.labelPx ? r.svgW / r.labelPx : 0), 0);
  ok(worst <= 1.15, '图标不超过标签字号的 1.15 倍', `最大比值 ${worst.toFixed(2)}`);
  /* 行高这条原先是 `≤40`，但 24px 图标下量出来也是 36（行高由 TDesign 的
     选项内边距决定，不是图标撑的）—— 新旧两版都绿，等于没守。
     换成「图标不许溢出它所在的槽位」：槽位是 `w-5 h-5` = 20px，
     24px 的图标正好溢出 4px，这才是用户看到的「太挤/太大」的直接成因。 */
  const overflow = rows.filter(r => r.slotW && r.svgW > r.slotW + 0.5);
  ok(overflow.length === 0, '图标不溢出所在的 20px 槽位',
    overflow.length ? overflow.map(r => `${r.text}:${r.svgW}>${r.slotW}`).join(',') : '全部在槽内');

  /* 菜单展开时不许叠 tooltip。
     旧版这里是一块「每次操作都需要确认」的浮层，位置与菜单同为「触发器上方」，
     把第四档「全放行」整块盖住。`pointer-events: none` 只保证点得到，
     看不见仍然是缺陷 —— 所以判据是「有没有可见的 tooltip」，不是「点不点得到」。 */
  const tipVisible = await page.evaluate(() => [...document.querySelectorAll('.t-popup.t-tooltip')]
    .filter(el => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return cs.display !== 'none' && cs.visibility !== 'hidden' && +cs.opacity > 0.01 && r.width > 0 && r.height > 0;
    }).length);
  ok(tipVisible === 0, '菜单展开时不叠 tooltip（旧版会盖住第四档）', `${tipVisible} 块可见 tooltip`);

  // 第四档必须真的露出来：量它的矩形有没有被挤出浮层
  const last = await page.locator('.permission-select-popup .t-select-option').last().evaluate(el => {
    const r = el.getBoundingClientRect();
    const popup = el.closest('.t-popup').getBoundingClientRect();
    return {
      text: el.textContent.trim(),
      insidePopup: r.top >= popup.top - 0.5 && r.bottom <= popup.bottom + 0.5,
      h: +r.height.toFixed(1),
    };
  });
  ok(last.insidePopup && last.h > 20, '最后一档「' + last.text + '」完整落在浮层内', `h=${last.h}`);
  const labelsIntact = rows.every(r => r.labelW > 20);
  ok(labelsIntact, '四档标签文字都完整渲染（图标没有挤掉文字）',
    rows.map(r => `${r.text}:${r.labelW}`).join(' / '));

  await page.screenshot({ path: join(OUT, PROBE ? 'probe-perm-menu.png' : 'perm-menu.png') }).catch(() => {});
  ok(errors.length === 0, '控制台无错误', errors.length ? JSON.stringify(errors.slice(0, 2)) : '');
  await ctx.close();
}

// ══════════ [3] 模型芯片：短名收紧、真实长名完整、病态长名才省略 ══════════
console.log('\n[3] 模型芯片宽度随名字自适应');
{
  const { ctx, page } = await newPage({ models: [...MODELS, OVERFLOW_MODEL] });
  await gotoSession(page);

  const measure = () => page.locator('[data-model-trigger]').evaluate(el => {
    const b = el.getBoundingClientRect();
    const nameEl = el.querySelector('span.truncate');
    const nb = nameEl.getBoundingClientRect();
    return {
      w: +b.width.toFixed(1), h: +b.height.toFixed(1),
      nameW: +nb.width.toFixed(1),
      truncated: nameEl.scrollWidth > nameEl.clientWidth + 1,
      text: nameEl.textContent,
      title: el.getAttribute('title'),
    };
  });

  const pick = async id => {
    await page.locator('[data-model-trigger]').click();
    await page.waitForTimeout(350);
    await page.locator(`[data-model-id="${id}"]`).click();
    await page.waitForTimeout(350);
    return measure();
  };

  const auto = await pick('m-short');
  const hy3 = await pick('m-mid');
  const long = await pick('m-long');
  const over = await pick('m-overflow');

  ok(auto.h === 32 && over.h === 32, '芯片高度恒为 32（与右侧选择器同高）', `${auto.h} / ${over.h}`);
  ok(auto.w >= 79 && auto.w <= 105, '短名 `Auto` 和头像使用紧凑宽度', `${auto.w}px`);
  ok(hy3.w >= 79 && hy3.w <= 103, '短名 `Hy3` 和头像使用紧凑宽度', `${hy3.w}px`);
  ok(long.w >= 198 && long.w < 232, '真实长名和头像按内容展开', `${long.w}px`);
  ok(long.truncated === false, '真实长名 `DeepSeek-V4.1-Flash (sg)` 完整显示（旧版 140 时被截断）');
  ok(over.w >= 231 && over.w <= 233, '病态长名顶到 232px 上限', `${over.w}px`);
  ok(over.truncated === true, '病态长名才省略，完整名仍在 title 里', `title=${JSON.stringify(over.title)}`);
  ok(over.title === OVERFLOW_MODEL.name, 'title 是完整模型名（悬停可看全）');
  const footer = page.locator('[slot="footer-prefix"]');
  for (const width of [720, 520, 340]) {
    await footer.evaluate((el, width) => el.closest('.tc-chat-column').style.maxWidth = width + 'px', width);
    const metrics = await footer.evaluate(el => {
      const model = el.querySelector('[data-model-trigger]').getBoundingClientRect();
      const agent = el.querySelector('[data-chat-agent-switch], [data-draft-agent]').getBoundingClientRect();
      return { aligned: agent.top === model.top && agent.right <= model.left, height: el.clientHeight,
        fits: el.scrollWidth <= el.clientWidth && model.right <= el.getBoundingClientRect().right + 1 };
    });
    ok(metrics.aligned && metrics.fits && (width < 520 || metrics.height === 32),
      `${width}px 输入框内助手与超长模型名对齐，无溢出`, JSON.stringify(metrics));
  }
  await footer.evaluate(el => el.closest('.tc-chat-column').style.removeProperty('max-width'));
  ok(over.w - auto.w >= 100, '长短名宽度差 ≥ 100px —— 真的是内容驱动，不是固定值',
    `${auto.w} → ${over.w}`);
  ok(auto.text === 'Auto' && long.text === 'DeepSeek-V4.1-Flash (sg)', '芯片文本就是模型名本身');

  await page.screenshot({ path: join(OUT, PROBE ? 'probe-chip.png' : 'chip.png') }).catch(() => {});
  await ctx.close();
}

// ══════════ [4] 模型浮层：带头像时最长行完整，✓ 与倍率不重叠 ══════════
console.log('\n[4] 模型浮层 328px：最长行完整、倍率右对齐一致');
{
  const { ctx, page } = await newPage();
  await gotoSession(page);

  // 先选中长名那一行，让 ✓ 出现在最长行上 —— 那是最挤的情况
  await page.locator('[data-model-trigger]').click();
  await page.waitForTimeout(350);
  await page.locator('[data-model-id="m-long"]').click();
  await page.waitForTimeout(350);

  await page.locator('[data-model-trigger]').click();
  await page.waitForTimeout(450);
  const panel = await page.locator('[data-model-popup]').boundingBox();
  ok(Math.abs(panel.width - 328) <= 1, '浮层宽 328px', `${panel.width.toFixed(1)}px`);

  const rows = await page.locator('[data-model-popup] [role="option"]').evaluateAll(els => els.map(el => {
    const b = el.getBoundingClientRect();
    const name = el.querySelector('span.truncate');
    const check = el.querySelector(':scope > svg');
    const mult = [...el.querySelectorAll('span')].find(s => /x$/.test(s.textContent.trim()));
    const cb = check ? check.getBoundingClientRect() : null;
    const mb = mult ? mult.getBoundingClientRect() : null;
    return {
      id: el.getAttribute('data-model-id'),
      selected: el.getAttribute('data-model-row') === '1',
      rowW: +b.width.toFixed(1),
      nameTruncated: name ? name.scrollWidth > name.clientWidth + 1 : null,
      hasCheck: !!cb,
      multRight: mb ? +(b.right - mb.right).toFixed(1) : null,
      checkOverlapsMult: cb && mb ? cb.left < mb.right - 0.5 : null,
    };
  }));

  ok(rows.length === 3, '三行都在', `${rows.length} 行`);
  const bad = rows.filter(r => r.nameTruncated);
  ok(bad.length === 0, '所有行模型名完整显示（272px 时最长行是截断的）',
    bad.length ? bad.map(r => r.id).join(',') : '全部完整');

  const selected = rows.find(r => r.selected);
  ok(!!selected, '长名那一行确实处于选中态（否则下面的 ✓ 断言是空转）', selected?.id || '');
  ok(selected?.hasCheck === true, '选中行有 ✓');
  ok(selected?.checkOverlapsMult === false, '✓ 与倍率不重叠', `重叠=${selected?.checkOverlapsMult}`);

  const unselected = rows.filter(r => !r.selected);
  const rights = unselected.map(r => r.multRight);
  const spread = Math.max(...rights) - Math.min(...rights);
  ok(spread <= 0.5, '未选中行的倍率右边界一致（右对齐没被长名字挤歪）',
    rights.map(v => `${v}`).join(' / '));
  ok(unselected.every(r => r.rowW <= panel.width - 8), '行宽不超过面板内宽',
    `${unselected[0]?.rowW} ≤ ${(panel.width - 8).toFixed(1)}`);

  await page.screenshot({ path: join(OUT, PROBE ? 'probe-popup.png' : 'popup.png') }).catch(() => {});
  await ctx.close();
}

// ══════════ [5] 隐私页：不再有开关，说清「不收集」，给出入口与点星 ══════════
console.log('\n[5] 关于与隐私：无统计开关、有承诺、有入口、有点星');
{
  const { ctx, page, errors } = await newPage();
  await gotoAbout(page);

  const panel = page.locator('[data-about-privacy]');
  ok((await panel.count()) === 1, '隐私承诺卡存在');

  const switches = await page.locator('[data-about-privacy] .t-switch').count();
  ok(switches === 0, '隐私卡里没有统计开关（没有可关的东西，就不该给开关）', `${switches} 个`);

  const body = await page.locator('[data-settings-panel]').last().innerText();
  ok(/不收集任何信息/.test(body), '明说「不收集任何信息」');
  ok(!/允许发送匿名统计/.test(body), '旧文案「允许发送匿名统计」已消失');
  /* 2026-10-29：原先这里断言「逐项否认统计/埋点/崩溃上报」那段文案存在。
     用户要求整段删除，原因是它的后半句「全部代码在 GitHub 公开，可自行核验」
     **兑现不了**（本仓远端 private，点进去 404）。
     于是断言从「文案在」翻转成「不实承诺不在」——
     否定式必须配肯定式（本函数上面的 `/不收集任何信息/`、下面的「数据在哪」
     断言，以及 `[data-about-privacy]` 的 count 断言），否则「整张隐私卡被删掉」也会绿。 */
  ok(!/GitHub 公开/.test(body), '不再声称「代码在 GitHub 公开可核验」（仓库 private，兑现不了）');
  ok(/你自己配置的模型服务商/.test(body), '说清了唯一会离开本机的东西是什么');
  /* 中文标点前多一格空白，是 JSX 换行折叠成空格的典型产物 ——
     肉眼在缩略图上根本看不出来，只有取文本才抓得到。 */
  ok(!/服务商\s+，/.test(body), '标点没有被 JSX 换行折叠出的空格顶开');
  /* 2026-11-23：隐私文案去绝对化（法律风险线）——「全部数据只存在本机」
     改成「你的对话内容不会离开本机」（更新检查/组件下载也会联网，旧措辞过度
     承诺）。两种表述都回答了「数据在哪」，断言接受任一；卡片整个删掉仍会红。 */
  ok(/只存在本机|不会离开本机/.test(body), '给「数据在哪」一个明确答案');

  /* 2026-11-04（用户确认）：隐私从「陈述句 + 三段块」改成三张条目卡。
     原期望：`.tc-about-keep li` 与 `.tc-about-block-body` 同字号
     （旧清单继承了 14px，比解释正文更响）。
     新期望：三张卡的标题、正文**各自**同一档，且正文不大于标题 ——
     结构换了，但「同一块说明里不许出现两个层级」的判据原样保留。 */
  const typeScale = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('[data-about-privacy-card]')];
    const size = el => (el ? parseFloat(getComputedStyle(el).fontSize) : null);
    return {
      count: cards.length,
      titles: cards.map(c => size(c.querySelector('.tc-about-privacy-card-title'))),
      bodies: cards.map(c => size(c.querySelector('.tc-about-privacy-card-body'))),
    };
  });
  ok(typeScale.count === 3, '隐私三卡都在（字号取样点存在）', `实测 ${typeScale.count} 张`);
  ok(
    typeScale.titles.every(s => s !== null && s === typeScale.titles[0]) &&
      typeScale.bodies.every(s => s !== null && s === typeScale.bodies[0]),
    '三张卡的标题与正文各自同一档字号',
    `标题 ${typeScale.titles.join('/')} / 正文 ${typeScale.bodies.join('/')}`
  );
  ok(
    typeScale.bodies.every((b, i) => b !== null && typeScale.titles[i] !== null && b <= typeScale.titles[i] + 0.5),
    '★ 卡内只有一个层级：正文不大于标题',
    `标题 ${typeScale.titles.join('/')} / 正文 ${typeScale.bodies.join('/')}`
  );

  /* A2 / E2 / B4（需求）：分区眉标原先 10.5px + placeholder 灰（2.52:1），
     是全页最读不清的一行；且「支持 / 官方入口」两个眉标没有图标。
     新期望：字号 ≥12px、与页面底色对比度 ≥4.5:1、三个眉标都带单色图标。 */
  const eyebrow = await page.evaluate(() => {
    const el = document.querySelector('.tc-about-eyebrow');
    if (!el) return null;
    const toRgb = c => c.match(/[\d.]+/g).slice(0, 3).map(Number);
    const lum = rgb => {
      const v = rgb.map(x => {
        const n = x / 255;
        return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    };
    const fg = toRgb(getComputedStyle(el).color);
    const bg = toRgb(getComputedStyle(document.body).backgroundColor);
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return {
      size: parseFloat(getComputedStyle(el).fontSize),
      contrast: (a + 0.05) / (b + 0.05),
      labels: [...document.querySelectorAll('.tc-about-eyebrow')].map(node => ({
        text: node.textContent.trim(),
        icons: node.querySelectorAll('svg').length,
      })),
    };
  });
  ok(eyebrow && eyebrow.size >= 12, '眉标字号 ≥12px（原 10.5px）', `实测 ${eyebrow?.size}px`);
  ok(eyebrow && eyebrow.contrast >= 4.5, '眉标对比度 ≥4.5:1（原 2.52:1）', `实测 ${eyebrow?.contrast?.toFixed(2)}:1`);
  const wanted = ['隐私', '支持', '官方入口'];
  const labelled = wanted.map(text => ({
    text,
    icons: eyebrow?.labels.find(item => item.text === text)?.icons ?? 0,
  }));
  ok(
    labelled.every(item => item.icons >= 1),
    '分区眉标都带单色图标（支持 / 官方入口 不再只有文字）',
    labelled.map(item => `${item.text}:${item.icons}`).join(' / ')
  );

  /* ── v3 层级（2026-11-10）：一屏一主角 / 三层递减 ──────────────────
     旧版「8 块同级平铺」不报错、也不会有什么功能症状，只有用户说「不分主次」
     才暴露。所以必须把「焦点 / 承诺 / 折叠」这些**观测量**钉成断言，
     不然下一次重构会把层级又抹平，而所有功能断言照旧全绿。 */
  const v3 = await page.evaluate(() => {
    const hero = document.querySelector('.tc-about-hero');
    const promise = document.querySelector('.tc-about-promise');
    const cards = document.querySelector('.tc-about-privacy-cards');
    const body = document.querySelector('.tc-about-privacy-card-body');
    const lic = document.querySelector('[data-about-licenses]');
    const build = document.querySelector('[data-about-build-details]');
    const cta = document.querySelector('[data-about-star-cta]');
    const size = el => (el ? parseFloat(getComputedStyle(el).fontSize) : null);
    return {
      heroFirst: !!hero && hero.parentElement?.firstElementChild === hero,
      heroCentered: hero ? getComputedStyle(hero).textAlign === 'center' : false,
      promiseText: promise?.textContent?.trim() ?? '',
      promiseSize: size(promise),
      bodySize: size(body),
      columns: cards ? getComputedStyle(cards).gridTemplateColumns.trim().split(/\s+/).length : null,
      buildOpen: build ? build.open : null,
      licOpen: lic ? lic.open : null,
      ctaClass: cta ? String(cta.className) : '',
    };
  });
  ok(v3.heroFirst && v3.heroCentered, 'v3：身份焦点是第一个区块且居中（一屏一主角）',
    `first=${v3.heroFirst} / centered=${v3.heroCentered}`);
  ok(/你的数据只留在你这台机器上|Your data stays on this machine/.test(v3.promiseText),
    'v3：隐私区有一句主承诺', v3.promiseText.slice(0, 30));
  ok(v3.promiseSize !== null && v3.bodySize !== null && v3.promiseSize > v3.bodySize,
    'v3：主承诺字号高于要点正文（层级靠字号，不靠加框）',
    `承诺 ${v3.promiseSize}px / 要点 ${v3.bodySize}px`);
  ok(v3.columns === 1, 'v3：三条隐私要点纵向单列（不再三列挤）', `实测 ${v3.columns} 列`);
  ok(v3.buildOpen === false, 'v3：构建信息默认折叠', `open=${v3.buildOpen}`);
  ok(v3.licOpen === false, 'v3：第三方许可默认折叠', `open=${v3.licOpen}`);
  ok(/tc-btn-secondary/.test(v3.ctaClass), 'v3：点星是次要按钮（实心主按钮留给更新）', v3.ctaClass);

  // 入口：href 必须是真地址，不能是占位
  const links = await page.locator('[data-about-link]').evaluateAll(els => els.map(el => ({
    key: el.getAttribute('data-about-link'),
    href: el.getAttribute('href'),
    target: el.getAttribute('target'),
    rel: el.getAttribute('rel'),
  })));
  const gh = links.find(l => l.key === 'github');
  /* 2026-10-30：官网入口整条移除（用户要求把官网域名从代码与远端仓库里暂时清空）。
     原断言是「官网入口指向某域名」，随链接一起删。
     这里换成正面的**精确清单**断言，而不是「不含某字符串」的否定式 ——
     否定式在「整块 LINKS 被删空」时照样为真，精确清单不会。 */
  ok(links.length === 1 && links[0].key === 'github', '外链只剩 GitHub 一条（官网入口已移除）',
    links.map(l => l.key).join(',') || '空');
  ok(!!gh && gh.href === REPO_URL, 'GitHub 入口指向真实仓库', gh?.href || '缺失');
  ok(links.every(l => l.target === '_blank'), '入口都在新窗口打开（交给系统浏览器）');
  ok(links.every(l => (l.rel || '').includes('noreferrer')), '外链带 rel=noreferrer');

  // 点星卡
  const star = page.locator('[data-about-star]');
  ok((await star.count()) === 1, '点星引导卡存在');
  const starText = (await star.count()) ? await star.innerText() : '';
  ok(/点个星|点星/.test(starText), '文案明确引导点星', starText.replace(/\s+/g, ' ').slice(0, 40));
  /* T8-2（UI 优化 2026-11-18）：支持段删掉与隐私卡 3 重复的「不收费/不投放
     广告/不收集数据」前缀，只留一句引导 —— 「为什么值得支持」由隐私组
     第 3 张卡（永久免费且无广告）常驻承载。判据改查同一分区内的整页文本，
     隐私组就渲染在关于组之后。 */
  ok(/不收费|不收集/.test(body), '「为什么值得支持」由隐私卡常驻承载（T8-2 后支持段不再重复）');

  /* 下面每条都先判「在不在」再取值。
     反向探针会把整张点星卡摘掉 —— 直接 getAttribute 会抛 30s 超时，
     脚本崩在半路，后面那些该红的断言根本没机会跑（假绿的另一种形态）。 */
  const cta = page.locator('[data-about-star-cta]');
  const ctaCount = await cta.count();
  ok(ctaCount === 1, '点星主按钮存在');
  const ctaHref = ctaCount ? await cta.getAttribute('href') : null;
  ok(ctaHref === REPO_URL, '主按钮跳到仓库页', ctaHref || '缺失');
  const fb = page.locator('[data-about-feedback]');
  const fbHref = (await fb.count()) ? await fb.getAttribute('href') : null;
  ok(fbHref === `${REPO_URL}/issues`, '反馈按钮跳到 issues', fbHref || '缺失');

  /* 能不能被点到：按项目纪律用真实坐标 + elementFromPoint 自证，
     不许 force:true。点星卡在滚动区底部，必须先滚进视口再量。 */
  let hit = { inViewport: false, hitSelf: false, hitTag: '缺失', size: '缺失' };
  if (ctaCount === 1) {
    await cta.scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    hit = await cta.evaluate(el => {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const top = document.elementFromPoint(x, y);
      return {
        inViewport: r.top >= 0 && r.bottom <= window.innerHeight,
        hitSelf: !!top && (el === top || el.contains(top)),
        hitTag: top ? `${top.tagName.toLowerCase()}.${(top.className || '').toString().split(' ')[0]}` : 'null',
        size: `${r.width.toFixed(0)}×${r.height.toFixed(0)}`,
      };
    });
  }
  ok(hit.inViewport, '点星按钮滚进视口后完整可见');
  ok(hit.hitSelf, '点星按钮中心点真的命中它自己', `命中 ${hit.hitTag}`);
  ok(/^\d+×32$/.test(hit.size), '点星按钮是 32px 高的标准按钮', hit.size);

  // 底部那张（点星卡）单独留一张：评审时「顶部/底部」两张才拼得出整页
  if (ctaCount === 1) {
    await page.screenshot({ path: join(OUT, PROBE ? 'probe-about-bottom.png' : 'about-bottom.png') }).catch(() => {});
  }

  /* 截图前先回到顶部：`scrollIntoViewIfNeeded` 会把内容区滚到底，
     拍出来的图里看不到标题与应用信息卡 —— 评审图缺半页等于没拍。
     ⚠️ 滚动容器**不是** `[data-settings-panel]`（那是内容块本身），
     而是它外面那层 `.tc-scroll-fade`。第一版对着 panel 设 scrollTop=0
     什么也没发生，截图依旧少半页 —— 所以这里按「第一个真的能滚的祖先」找。 */
  await page.evaluate(() => {
    const host = document.querySelector('[data-about-privacy]');
    let el = host?.parentElement;
    while (el && el.scrollHeight <= el.clientHeight + 1) el = el.parentElement;
    if (el) el.scrollTop = 0;
  });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(OUT, PROBE ? 'probe-about.png' : 'about.png') }).catch(() => {});

  /* ── 第三方许可：MIT 署名义务的落点 ──
     这一块删掉不会有任何功能症状，只有法务意义上少了一条声明。
     正因为「删了也不报错」，才必须有断言钉住它 —— 否则下一次重构顺手
     把「关于」页精简掉，没人会发现安装包里的署名义务已经落空。
     判据按**包名**逐个点名，不按条目数量：数量对而内容错是最常见的假绿。 */
  const lic = page.locator('[data-about-licenses]');
  const licCount = await lic.count();
  ok(licCount === 1, '第三方许可区存在');

  // 用 textContent 而非 innerText：<details> 未展开时 innerText 是空串，
  // 拿它判会得到「断言通过」而实际什么都没读到（假绿）。
  const licText = licCount ? await lic.evaluate(el => el.textContent || '') : '';
  ok(/第三方许可/.test(licText), '标题写明「第三方许可」');
  /* v3 把许可默认折叠了：这里额外钉一条「折叠态下正文仍能读到」。
     若哪天有人把清单改成 innerText 读，这条会先红 —— 折叠本身不是问题，
     读不到才是问题（法务署名义务不能因为一次视觉改版静默落空）。 */
  ok(/Electron/.test(licText) && /THIRD-PARTY-LICENSES\.txt/.test(licText),
    'v3：折叠状态下清单正文仍可读');
  ok(/不在本项目的 MIT 范围内/.test(licText), '说明这些组件不在本项目 MIT 范围内');

  /* 两类都要点名（A149）：
     ① `dependencies` —— 原样进 app.asar；
     ② 前端 devDependencies 里被 Vite 内联进 dist 的那些。
     只查第 ① 类曾经是这块的真实缺口：清单和页面都「有」，但漏了
     react / tdesign / lucide 这一大块 —— 而那才是安装包里跑得最多的代码。 */
  const REQUIRED_PKGS = [
    'Electron', '@tencent-ai/agent-sdk', 'express', 'node-pty', 'uuid', 'typescript',
    'react / react-dom', 'tdesign-react', '@tdesign-react/chat',
    'lucide-react', 'react-router-dom', '@xterm/xterm',
    // 2026-10-31：SDK 通道接入后随包分发的三个直接依赖。
    // 其中 claude-agent-sdk 是**专有许可**（© All rights reserved），
    // 漏掉它等于让安装包里的非开源组件没有任何声明。
    '@anthropic-ai/claude-agent-sdk', '@openai/codex-sdk',
    // 内嵌子包：cli/ 重新随包分发后必须点名（2026-10-30 曾因排除打包而删掉这条，
    // 打包配置改回来时漏了这里 —— 清单与页面都会漏掉 109MB 的随包组件）。
    '@tencent-ai/codebuddy-code',
  ];
  const missingPkgs = REQUIRED_PKGS.filter(n => !licText.includes(n));
  ok(missingPkgs.length === 0, '两类随包分发的组件都点名了（后端依赖 + 前端打包）', missingPkgs.join(', ') || `全部 ${REQUIRED_PKGS.length} 个在列`);

  const missingLic = ['MIT', 'Apache-2.0'].filter(l => !licText.includes(l));
  ok(missingLic.length === 0, '标注了实际许可类型（MIT / Apache-2.0）', missingLic.join(', ') || '都有');
  ok(/THIRD-PARTY-LICENSES\.txt/.test(licText), '指向含传递依赖的完整清单文件');

  /* 单独留一张评审图：这一区在页面最底部，about.png（滚回顶部那张）拍不到它。
     展开后再拍 —— 折叠状态下只能看到一个 summary，看不出条目排版是否正常。 */
  if (licCount === 1) {
    await lic.evaluate(el => {
      el.open = true;
      el.scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(300);
    await page
      .screenshot({ path: join(OUT, PROBE ? 'probe-about-licenses.png' : 'about-licenses.png') })
      .catch(() => {});
  }

  ok(errors.length === 0, '控制台无错误', errors.length ? JSON.stringify(errors.slice(0, 2)) : '');
  await ctx.close();
}

// ══════════ [6] 输入区箭头统一 14px ══════════
console.log('\n[6] 输入区四颗选择器的箭头统一 14px');
{
  const { ctx, page } = await newPage();
  await gotoSession(page);

  const sizes = await page.evaluate(() => {
    const out = {};
    const chip = document.querySelector('[data-model-trigger]');
    if (chip) {
      const s = chip.querySelector(':scope > svg');
      out.modelChip = s ? +s.getBoundingClientRect().width.toFixed(1) : null;
    }
    const perm = document.querySelector('[data-permission-mode-select]');
    if (perm) {
      const s = perm.querySelector('.t-input__suffix svg') || perm.querySelectorAll('svg')[1];
      out.permission = s ? +s.getBoundingClientRect().width.toFixed(1) : null;
    }
    return out;
  });
  ok(sizes.modelChip === 14, '模型芯片箭头 14px', `${sizes.modelChip}px`);
  ok(sizes.permission === 14, '权限选择器箭头 14px', `${sizes.permission}px`);

  // 其余两颗（生图模型 / 尺寸、思考强度）只在特定条件下渲染，
  // 用源码契约兜住：这个文件里不允许再出现无 size 的 ChevronDown。
  const src = await readFile(join(ROOT, 'src/components/ChatInput.tsx'), 'utf8');
  const bare = (src.match(/suffixIcon=\{<ChevronDown\s*\/>\}/g) || []).length;
  ok(bare === 0, '源码里没有「无 size 的 suffixIcon 箭头」（24px 默认值）', `${bare} 处`);

  /* C1 / C3（需求，已按真机反馈收回 C3 的文字标签、并两次收窄栏宽）：导航条
     宽度 56px = 按钮 44px + 两侧各 6px 呼吸位；图标下方**不再有文字标签**；
     每个图标仍必须带可访问名称（aria-label 或 title）与悬停提示，不能变成
     无语文的图标墙。
     ⚠️ 断言写死 56 而不是 ≥：放宽成「≥56」等于允许它慢慢长回 64/74。 */
  const rail = await page.evaluate(() => {
    const nav = document.querySelector('[data-nav-rail]');
    if (!nav) return null;
    const buttons = [...nav.querySelectorAll('button')];
    return {
      width: nav.getBoundingClientRect().width,
      items: buttons.map(b => {
        const span = [...b.querySelectorAll('span')].find(node => node.textContent.trim());
        const svg = b.querySelector('svg');
        let icon = null;
        if (svg) {
          const box = svg.getBoundingClientRect();
          const vb = (svg.getAttribute('viewBox') || '').trim().split(/\s+/).map(Number);
          const ctm = svg.getScreenCTM();
          // computed strokeWidth 是用户单位。默认要乘 CTM 才是落屏宽度；
          // 但 non-scaling-stroke 下描边不参与 viewBox 缩放，CSS px 即落屏宽度。
          const pathStyle = getComputedStyle(svg.querySelector('path'));
          const stroke = parseFloat(pathStyle.strokeWidth);
          const vectorEffect = pathStyle.vectorEffect;
          icon = {
            w: box.width,
            h: box.height,
            viewBox: vb[2],
            scale: ctm ? ctm.a : 0,
            stroke,
            vectorEffect,
            effective: vectorEffect === 'non-scaling-stroke' ? stroke : ctm ? stroke * ctm.a : 0,
            leftFrac: box.x - Math.floor(box.x),
            topFrac: box.y - Math.floor(box.y),
          };
        }
        return {
          name: b.getAttribute('aria-label') || b.getAttribute('title') || '',
          hasIcon: !!svg,
          text: span ? span.textContent.trim() : '',
          icon,
        };
      }),
      knowledge: !!nav.querySelector('[data-nav-knowledge]'),
    };
  });
  ok(rail && rail.width === 56, '导航条宽 56px（44px 按钮 + 两侧 6px）', `实测 ${rail?.width}px`);
  ok(rail && rail.knowledge, '导航条有全局知识库入口');
  const requiredNames = ['会话', '需要我', '通讯录', '记忆', '用量与性能', '扩展', '知识库', '设置'];
  ok(rail && rail.items.length === requiredNames.length, '导航条包含八个入口', rail ? `${rail.items.length} 个` : '无');
  ok(
    rail && requiredNames.every(name => rail.items.some(item => item.name === name)),
    '八个入口都有可访问名称（aria-label 或 title）',
    rail ? rail.items.map(item => item.name || '(无)').join(' / ') : '无'
  );
  ok(
    rail && rail.items.every(item => item.hasIcon),
    '每个入口都保留图标',
    rail ? rail.items.map(item => (item.hasIcon ? '有' : '无')).join(' / ') : '无'
  );
  ok(
    rail && rail.items.every(item => item.text === ''),
    '图标下不再有文字标签',
    rail ? rail.items.map(item => item.text || '(空)').join(' / ') : '无'
  );
  // 图标盒为 20px，描边以 1.6 CSS px 绘制，选中和常态使用相同线宽。
  ok(
    rail && rail.items.every(item => item.icon && item.icon.w === 20 && item.icon.h === 20 && item.icon.viewBox === 24),
    '图标按 20px 盒子渲染（viewBox 仍是 24）',
    rail ? rail.items.map(item => (item.icon ? `${item.icon.w}×${item.icon.h}/vb${item.icon.viewBox}` : '无')).join(' / ') : '无'
  );
  ok(
    rail && rail.items.every(item => item.icon && Math.abs(item.icon.scale - 20 / 24) < 0.001),
    '缩放系数为 20/24（0.8333）—— 只允许在这一种缩放下，且必须靠 vector-effect 抵偿',
    rail ? [...new Set(rail.items.map(item => (item.icon ? item.icon.scale : 0)))].map(v => v.toFixed(4)).join(' | ') : '无'
  );
  ok(
    rail && rail.items.every(item => item.icon && item.icon.vectorEffect === 'non-scaling-stroke'),
    '描边锁定 non-scaling-stroke',
    rail ? [...new Set(rail.items.map(item => (item.icon ? item.icon.vectorEffect : '无')))].join(' | ') : '无'
  );
  ok(
    rail && rail.items.every(item => item.icon && item.icon.effective === 1.75),
    '所有导航图标的有效描边均为 1.75 CSS px（--tc-icon-stroke）',
    rail ? [...new Set(rail.items.map(item => (item.icon ? item.icon.effective : 0)))].map(v => v.toFixed(2)).join(' | ') : '无'
  );
  const railSrc = await readFile(join(ROOT, 'src/components/NavRail.tsx'), 'utf8');
  ok(
    // The update shortcut's top-right notification dot is independent of active navigation.
    !/scale-y-100|rounded-full bg-\[var\(--td-brand-color\)\]/.test(railSrc.slice(railSrc.indexOf('export function NavRail'))),
    '源码里没有左侧品牌色指示条'
  );
  ok(
    rail && rail.items.every(item => item.icon && item.icon.leftFrac === 0 && item.icon.topFrac === 0),
    '图标盒落在整数 CSS 像素（不会因为半像素定位被抹开）',
    rail ? [...new Set(rail.items.map(item => `${item.icon?.leftFrac}/${item.icon?.topFrac}`))].join(' | ') : '无'
  );
  // 截图留证：浅 / 深两套下都只剩图标；只切 html 的 dark 类，不动产品状态。
  await page.locator('[data-nav-rail]').screenshot({ path: join(OUT, 'nav-rail-icon-only-light.png') });
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForTimeout(200);
  await page.locator('[data-nav-rail]').screenshot({ path: join(OUT, 'nav-rail-icon-only-dark.png') });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  const knowledgeDisabled = await page.locator('[data-nav-knowledge]').isDisabled();
  ok(!knowledgeDisabled, '有会话时知识库入口可点');
  await page.locator('[data-nav-knowledge]').click();
  await page.waitForSelector('[data-settings-modal]', { timeout: 8000 });
  await page.waitForSelector('[data-settings-panel="knowledge"] [data-kb-index-section]', { timeout: 8000 });
  const knowledgeRoute = await page.evaluate(() => `${location.pathname}${location.search}`);
  ok(
    knowledgeRoute === '/settings?section=knowledge',
    '点击知识库入口直接打开设置的知识库分区',
    knowledgeRoute
  );
  ok(true, '知识库入口进入设置中的资料源与索引设置');
  await page.keyboard.press('Escape');
  await page.locator('[data-settings-modal]').waitFor({ state: 'detached', timeout: 8000 });

  await ctx.close();
}

await browser.close();
server.close();

console.log(`\n${total - failures.length}/${total} 通过${PROBE ? '（反向探针模式）' : ''}`);
if (failures.length) {
  console.log(`失败 ${failures.length} 项：`);
  for (const f of failures) console.log(`  · ${f}`);
}
console.log(`截图目录：${OUT}`);
process.exit(failures.length ? 1 : 0);
