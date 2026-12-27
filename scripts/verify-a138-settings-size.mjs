/**
 * A138：设置弹窗尺寸恒定。
 *
 * ## 问题
 *
 * 用户原话：「设置页的每一个具体页面的内容多少不一样，导致现在的设置页的大小
 * 不统一，每打开一个设置页的选项，设置页的窗口大小都会重新变化大小」。
 *
 * 根因很具体：`App.tsx` 里弹窗写的是 `h-auto max-h-[min(700px,100%)]`，
 * 高度跟着内容走。实测 8 个分区里 5 个是 419px、2 个顶到 700px，**极差 281px**；
 * 加上外层是 `items-center`，高度一变 top 也跟着变 —— 整块弹窗在切换分区时
 * 上下同时跳，读起来像「每次都重新开了一个窗口」。
 *
 * 修法：`h-[min(700px,100%)]`，高度恒定，内容多的分区自己滚。
 *
 * ## 为什么单独一个闸门
 *
 * `a37`（设置页结构）、`a115`/`a116`（导航与标题栏）量的都是**某一帧**的样式，
 * 它们看不见「切换分区时尺寸变了」—— 那需要**跨分区比较**。
 * 这类「每个状态单看都正常、连起来才不对」的缺陷，必须专门量一次序列。
 *
 * ## 反向探针
 *
 * `--probe-h-auto` 会在运行时把弹窗退回坏版本（`height:auto` + `max-height`），
 * 不重建 dist 就能验证本脚本的断言真的会红。
 *
 * 运行：node scripts/verify-a138-settings-size.mjs [--probe-h-auto]
 * 需先 npm run build。
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'a138');
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();
const PROBE = process.argv.includes('--probe-h-auto');

/** 修完之后的规格：高度上限 700，与改动前 `max-h` 同一个数（不引入新数字） */
const MAX_H = 700;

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

/** 从计算色里取 alpha：`transparent` → 0，`rgb(...)` → 1，`rgba(...)` → 第 4 位 */
function colorAlpha(color) {
  if (!color) return null;
  if (color === 'transparent') return 0;
  const m = /rgba?\(([^)]+)\)/.exec(color);
  if (!m) return null;
  const parts = m[1].split(',').map(s => s.trim());
  const a = parts.length === 4 ? parseFloat(parts[3]) : 1;
  return Number.isFinite(a) ? a : null;
}

/** 提取 box-shadow 中所有颜色的 alpha，用来拒绝实心品牌色描边。 */
function shadowAlphas(shadow) {
  if (!shadow || shadow === 'none') return [];
  return [...shadow.matchAll(/rgba?\(([^)]+)\)/g)].map(m => {
    const parts = m[1].split(',').map(s => s.trim());
    const a = parts.length === 4 ? parseFloat(parts[3]) : 1;
    return Number.isFinite(a) ? a : null;
  });
}

/**
 * 记忆面板塞 6 条技能。
 *
 * 这不是为了好看：本脚本有一条「切分区后内容区回到顶部」，它需要**至少两个
 * 分区的内容真的比容器高**。只给几行记忆正文时，滚动距离太短，那条断言会
 * 永远绿 —— 典型的空断言。
 */
const CORE_MEMORY = '# 核心记忆\n\n' + Array.from({ length: 14 }, (_, i) => `- 项目约定 ${i + 1}`).join('\n');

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

/**
 * 2026-11-04 追加：关于页三段式布局的 DOM 断言。
 *
 * 只测结构会漏掉「一页三段」真正的失败态 —— 版本条又变成三行、说明正文
 * 又把更新区撑开、隐私卡被折叠。所以在同一份 700px 弹窗里量高度、量实际
 * 占用、量弹层开合，并跑浅/深两套主题确认配色跟着令牌走。
 *
 * 更新区需要「有可用版本」态：浏览器开发态没有 preload，这里注入一个
 * 最小的 `window.clab` 桥（只在本次 section 的 context 里），把状态固定成
 * available，说明正文里刻意混入 `##`、`**` 与转义反斜杠。
 */
const NOTES_FIXTURE = [
  '## 修复',
  '',
  '- **升级失败的红字不再常驻**',
  '  卡片新增「忽略」入口，失败后自动清理残留',
  '- 下载失败**不再**把上一次的错误盖掉',
  '',
  '### 说明',
  '',
  '转义写法 \\*\\*也应还原\\*\\*，行内 `code` 可读。',
].join('\n');

const ABOUT_FIXTURE = {
  appInfo: {
    name: 'Clab',
    version: '1.0.9',
    electron: '44.7.2',
    node: '22.20.0',
    chrome: '144.0.0.0',
    platform: 'win32',
    arch: 'x64',
  },
  updateState: {
    phase: 'available',
    currentVersion: '1.0.8',
    supported: true,
    checkedAt: '2026-11-04T02:00:00.000Z',
    release: { version: '1.0.9', notes: NOTES_FIXTURE, size: 2_100_000, requiresFull: false },
  },
};

/**
 * 更新区需要「有可用版本」态，但浏览器开发态没有 preload。
 *
 * 标题栏、侧栏和关于页共用首次订阅，必须在渲染前提供更新状态。
 * 与 verify-update-notice 一样，同时提供桌面分支初始化用的主题接口。
 */
async function installUpdateBridge(page, fixture) {
  await page.addInitScript(f => {
    const state = f.updateState;
    window.clab = {
      setTheme() {},
      appInfo: async () => f.appInfo,
      update: {
        getState: async () => state,
        check: async () => state,
        download: async () => state,
        quitAndInstall: async () => ({ ok: true }),
        dismiss: async () => state,
        onStateChange: () => () => {},
      },
    };
  }, fixture);
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const errors = [];

async function newPage(viewport, opts = {}) {
  const ctx = await browser.newContext({ viewport });
  if (opts.theme) {
    await ctx.addInitScript(t => {
      try {
        localStorage.setItem('theme', t);
      } catch {
        /* 隐私模式下不可写，不因此放弃整轮 */
      }
    }, opts.theme);
  }
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/runs/active')) return json({ runs: [] });
    if (/\/api\/agents\/custom/.test(url)) return json({ agents: [] });
    if (/\/api\/agent-credentials/.test(url)) return json({ credentials: [] });
    if (url.endsWith('/api/shared-providers')) return json({ providers: [], bindings: {} });
    if (url.endsWith('/api/remote-access/hosted')) return json({ configured: false, online: false, origin: '', devices: [] });
    if (url.endsWith('/api/remote-access/ssh-hosts')) return json({ hosts: [] });
    if (url.endsWith('/api/remote-access')) return json({ enabled: false, running: false, origin: '', devices: [] });
    if (url.endsWith('/api/im/wechat/models')) {
      const model = { agentId: 'codex', label: 'Codex' };
      return json({ default: model, options: [model], followsDefault: true });
    }
    if (url.endsWith('/api/im/wechat')) return json({ connected: false });
    if (/\/api\/agents(\/|$)/.test(url) && !/probe/.test(url)) {
      return json({
        agents: [
          { id: 'workbuddy', name: 'WorkBuddy', status: { availability: 'ready' }, capabilities: ['chat'], kind: 'sdk' },
        ],
      });
    }
    if (/\/api\/memory/.test(url)) {
      return json({
        core: CORE_MEMORY,
        user: '# 用户画像\n\n- 在做 Clab\n- 关注设计系统一致性\n- 喜欢先看数据再动手',
        budget: { used: 720, limit: 800 },
      });
    }
    if (/\/api\/permission-rules/.test(url)) return json({ rules: [] });
    if (/\/api\/kb\/status/.test(url)) return json({
      initialized: true, chunkCount: 12, sessionCount: 2, sizeBytes: 2048,
      lastBackfillAt: '2026-12-24T00:00:00.000Z',
      scopePolicy: { allowProject: false, allowAll: false },
      policy: { allowProject: false, allowAll: false },
      optedOut: 0, disabledSessionCount: 0,
      disabledByReason: { user: 0, autoFailure: 0 }, disabledSessions: [],
    });
    if (/\/api\/kb\/tool-policy/.test(url)) return json({
      maxPerTurn: 2,
      agents: [{ id: 'workbuddy', name: 'WorkBuddy', supported: true, enabled: false }],
    });
    if (/\/api\/knowledge\/sources/.test(url)) return json({ sources: [] });
    if (/\/api\/permission-grants/.test(url)) {
      return json({ grants: [{ id: 'g1', agent_id: 'workbuddy', tool_name: 'Bash', created_at: '2026-12-24T08:00:00Z' }] });
    }
    if (/\/api\/a2a\/status/.test(url)) {
      return json({
        config: { enabled: false, host: '127.0.0.1', port: 3100, publicUrl: '', token: 'clab_abcdef1234567890', allowAgents: ['workbuddy'] },
        status: { enabled: false, running: false, host: '127.0.0.1', port: 3100, node: '', endpoint: '', cardUrl: '', startedAt: null, error: null },
      });
    }
    if (/\/api\/a2a\/(peers|tasks|outgoing)/.test(url)) return json({ peers: [], tasks: [] });
    if (/\/api\/sessions/.test(url)) return json({ sessions: [] });
    if (/\/api\/models/.test(url)) return json({ models: [] });
    if (/\/api\/check-login/.test(url)) {
      return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    }
    return json({});
  });
  return { ctx, page };
}

/** 弹窗本体（不是内容区里那个同名的 `data-settings-panel`） */
const DIALOG = '[data-settings-modal] > [data-settings-panel]';

/** 量弹窗矩形 + 内容区的溢出量 */
async function snapshot(page) {
  return page.evaluate(sel => {
    const dlg = document.querySelector(sel);
    if (!dlg) return null;
    const r = dlg.getBoundingClientRect();
    const inner = dlg.querySelector('[data-settings-panel]');
    const scroller = inner && inner.parentElement;
    return {
      top: Math.round(r.top),
      height: Math.round(r.height),
      width: Math.round(r.width),
      bottom: Math.round(r.bottom),
      // 溢出量：内容比容器高多少（<=0 表示没有可滚内容）
      overflow: scroller ? scroller.scrollHeight - scroller.clientHeight : null,
      scrollTop: scroller ? Math.round(scroller.scrollTop) : null,
      fade: scroller ? scroller.getAttribute('data-fade') : null,
    };
  }, DIALOG);
}

/** 打开设置并收集分区 key。`/settings` 本身就是设置路由（渲染成弹窗），
 *  不需要先落到某个会话再点齿轮 —— 少一步就少一个失败点。 */
async function openSettings(page) {
  await page.goto(base + '/settings', { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-settings-modal]', { timeout: 8000 });
  await page.waitForTimeout(600);
  return page.$$eval('[data-settings-section]', els =>
    els.map(e => e.getAttribute('data-settings-section')).filter(Boolean)
  );
}

/** 反向探针：把弹窗退回坏版本 */
async function applyProbe(page) {
  await page.evaluate(sel => {
    const dlg = document.querySelector(sel);
    if (dlg) {
      dlg.style.height = 'auto';
      dlg.style.maxHeight = 'min(700px, 100%)';
    }
  }, DIALOG);
}

// ============= [1] 切换 8 个分区，弹窗矩形恒定 =============
console.log('\n[1] 切换每个分区，弹窗的位置与尺寸都不许变');
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 });
  const keys = await openSettings(page);
  ok(keys.length >= 7, `分区导航拿到了 ${keys.length} 项`, keys.join(' / '));
  if (PROBE) await applyProbe(page);

  const rows = [];
  for (const key of keys) {
    await page.locator(`[data-settings-section="${key}"]`).first().click();
    await page.waitForTimeout(400);
    const s = await snapshot(page);
    if (!s) {
      ok(false, `分区 ${key} 量不到弹窗`, errors.at(-1));
      continue;
    }
    rows.push({ key, ...s });
    console.log(
      `      ${key.padEnd(11)} top ${String(s.top).padStart(3)}  h ${String(s.height).padStart(3)}  ` +
      `w ${String(s.width).padStart(3)}  溢出 ${String(s.overflow).padStart(4)}  fade=${s.fade}`
    );
  }

  ok(rows.length === keys.length, '每个分区都量到了', `${rows.length}/${keys.length}`);

  /**
   * 钉**三个**维度，不只高度。
   *
   * 只钉高度会漏掉 top：外层是 `items-center`，高度一变 top 就跟着变，
   * 用户看到的是「整块上下跳」，而不是「底边伸缩」。宽度顺手一起钉 ——
   * 万一将来某个分区的内容撑破了宽度，这里也会红。
   */
  const hs = rows.map(r => r.height);
  const ts = rows.map(r => r.top);
  const ws = rows.map(r => r.width);
  const span = a => Math.max(...a) - Math.min(...a);

  ok(span(hs) === 0, '切换分区时弹窗高度不变', `区间 ${Math.min(...hs)}~${Math.max(...hs)}px，极差 ${span(hs)}px`);
  ok(span(ts) === 0, '切换分区时弹窗顶边不动（否则整块上下跳）', `极差 ${span(ts)}px`);
  ok(span(ws) === 0, '切换分区时弹窗宽度不变', `极差 ${span(ws)}px`);

  // 绝对高度：1440×900 下可用高度 900-48=852，所以取 700
  ok(hs.every(h => h === MAX_H), `弹窗高度锁在 ${MAX_H}px`, `实测 ${[...new Set(hs)].join(' / ')}`);

  // 不许顶出视口
  ok(rows.every(r => r.top >= 0 && r.bottom <= 900), '弹窗完整落在视口内',
    rows.filter(r => r.top < 0 || r.bottom > 900).map(r => r.key).join(' ') || '全部在内');

  await page.screenshot({ path: join(OUT, PROBE ? 'probe-settings.png' : 'settings-fixed.png') });
  await ctx.close();
}

// ============= [2] 固定高度后，渐隐信号必须还准 =============
console.log('\n[2] 固定高度后「还有更多」的信号仍按真实溢出量决定');
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 });
  const keys = await openSettings(page);

  const pick = async key => {
    await page.locator(`[data-settings-section="${key}"]`).first().click();
    await page.waitForTimeout(450);
    return snapshot(page);
  };

  // 使用较长的核心记忆正文，覆盖可滚动的设置分区。
  const memory = await pick('memory');
  ok(memory && memory.overflow > 50, '「记忆」分区在固定高度下真的溢出了（否则下一条是空断言）',
    memory ? `溢出 ${memory.overflow}px` : '量不到');
  ok(memory && memory.fade === '1', '溢出时挂了 data-fade=1（A134 硬规矩）', `fade=${memory?.fade}`);

  /**
   * 外观：A154 之前这里内容短，被当成「不溢出 → 不画渐隐」的对照组。
   * A154 加了「关闭窗口时」三选之后它不再必然短于 700px —— 所以不再写死
   * 「外观必须不溢出」，改成**规则断言**：渐隐只由真实溢出量决定。
   * （硬要留一个短分区做对照，会在下一次往那个分区加设置时再次变红。）
   */
  const appearance = await pick('appearance');
  ok(appearance && (appearance.overflow > 2 ? appearance.fade === '1' : appearance.fade === null),
    '「外观」的渐隐与真实溢出量一致',
    appearance ? `溢出 ${appearance.overflow}px, fade=${appearance.fade}` : '量不到');

  const fonts = page.locator('[data-typography]');
  const preview = () => fonts.locator('.settings-font-preview').evaluate(n =>
    [n, n.querySelector('code')].map(el => getComputedStyle(el).fontSize).join('/'));
  ok(await preview() === '14px/12px', '外观预览使用对话和代码默认字号');
  await fonts.locator('[data-font-row="chat"] input[type="number"]').fill('19');
  await fonts.locator('[data-font-row="code"] .settings-font-size button').last().click();
  ok(await preview() === '19px/13px', '分别输入和点按即可实时调整对话与代码字号');
  await fonts.locator('.settings-font-heading button').click();
  ok(await preview() === '14px/12px', '恢复文字默认值同步更新预览');

  /**
   * 切分区要回到顶部。
   *
   * 固定高度之前，短内容分区没有可滚空间，scrollTop 自然是 0；
   * 固定之后每个分区都是同一个 700px 容器，从「记忆」滚到一半切到
   * 「关于与隐私」，浏览器**不会**帮你夹回去 —— 用户会落在半截。
   */
  // 回到长内容分区再滚 —— 无论上一页有没有可滚空间，都要重新量
  await pick('memory');
  const scrolled = await page.evaluate(sel => {
    const inner = document.querySelector(sel)?.querySelector('[data-settings-panel]');
    const scroller = inner && inner.parentElement;
    if (!scroller) return null;
    scroller.scrollTop = scroller.scrollHeight;
    return { top: Math.round(scroller.scrollTop), sh: scroller.scrollHeight, ch: scroller.clientHeight };
  }, DIALOG);
  await page.waitForTimeout(200);
  const scrolledNow = await snapshot(page);
  ok(scrolledNow && scrolledNow.scrollTop > 50, '先把「记忆」滚到底（否则下一条是空断言）',
    `scrollTop=${scrolledNow?.scrollTop}（可滚 ${scrolled ? scrolled.sh - scrolled.ch : '?'}px）`);

  const about = await pick('about');
  ok(about && about.scrollTop === 0, '切到另一个分区后内容区回到顶部', `scrollTop=${about?.scrollTop}`);

  await ctx.close();
}

// ============= [3] 矮窗口：退成「铺满可用高度」，仍不许跳 =============
console.log('\n[3] 窗口比 700 矮时，退成铺满可用高度');
{
  const { ctx, page } = await newPage({ width: 1280, height: 600 });
  const keys = await openSettings(page);

  const rows = [];
  for (const key of keys) {
    await page.locator(`[data-settings-section="${key}"]`).first().click();
    await page.waitForTimeout(320);
    const s = await snapshot(page);
    if (s) rows.push({ key, ...s });
  }
  const hs = rows.map(r => r.height);
  const span = Math.max(...hs) - Math.min(...hs);

  ok(span === 0, '矮窗口下切换分区，高度依然不变', `极差 ${span}px`);
  // 600 - 24（p-3 上下各 12）= 576
  ok(hs.every(h => h <= 600), '矮窗口下没顶出视口', `高度 ${[...new Set(hs)].join(' / ')}px`);
  ok(rows.every(r => r.top >= 0 && r.bottom <= 600), '矮窗口下弹窗完整可见',
    `top ${[...new Set(rows.map(r => r.top))].join('/')} bottom ${[...new Set(rows.map(r => r.bottom))].join('/')}`);

  await page.screenshot({ path: join(OUT, 'settings-short-window.png') });
  await ctx.close();
}

// ============= [4] 关于页三段式：版本条单行 / 说明进弹层 / 隐私三卡 =============
console.log('\n[4] 关于页三段式：版本条单行、说明进弹层、隐私三卡常驻');
{
  const viewport = { width: 1440, height: 900 };
  const { ctx, page } = await newPage(viewport, { theme: 'light' });
  await installUpdateBridge(page, ABOUT_FIXTURE);
  await openSettings(page);
  await page.locator('[data-settings-section="about"]').first().click();
  await page.waitForTimeout(500);

  /* ── v3 身份焦点：先量「默认收起」的样子，再展开构建信息读运行时 ──
     旧断言钉「版本条高度 ≤40 且单行里就有 Electron/Node」；v3 把构建参数
     收进 details，直接沿用会假红。改成两步：① 收起态证明它是唯一焦点
     （居中 + 默认折叠 + 高度区间）；② 展开后逐字核对运行时信息没丢。
     两步都不能省 —— 只测展开态会漏掉「默认又铺开了」这个退化。 */
  const heroClosed = await page.evaluate(() => {
    const el = document.querySelector('[data-about-version-line]');
    const d = document.querySelector('[data-about-build-details]');
    return {
      exists: !!el,
      height: el ? Math.round(el.getBoundingClientRect().height) : null,
      centered: el ? getComputedStyle(el).textAlign === 'center' : false,
      detailsExists: !!d,
      detailsOpen: d ? d.open : null,
    };
  });
  ok(heroClosed.exists, '身份区有 data-about-version-line 锚点');
  ok(heroClosed.centered, 'v3：身份区居中（一屏一个主角）');
  ok(heroClosed.detailsExists && heroClosed.detailsOpen === false, 'v3：构建信息默认折叠',
    `存在=${heroClosed.detailsExists} / open=${heroClosed.detailsOpen}`);
  ok(
    heroClosed.height !== null && heroClosed.height >= 100 && heroClosed.height <= 240,
    'v3：身份焦点区高度 100–240px（不再是一行细条）',
    `实测 ${heroClosed.height}px`
  );

  await page.evaluate(() => {
    const d = document.querySelector('[data-about-build-details]');
    if (d) d.open = true;
  });
  await page.waitForTimeout(120);
  const version = await page.evaluate(() => {
    const el = document.querySelector('[data-about-version-line]');
    if (!el) return null;
    const build = el.querySelector('[data-about-runtime]');
    const name = el.querySelector('.tc-about-name');
    const size = n => (n ? parseFloat(getComputedStyle(n).fontSize) : null);
    return {
      height: Math.round(el.getBoundingClientRect().height),
      text: el.innerText.replace(/\s+/g, ' ').trim(),
      nameSize: size(name),
      buildSize: size(build),
      buildColor: build ? getComputedStyle(build).color : null,
      nameColor: name ? getComputedStyle(name).color : null,
    };
  });
  ok(version !== null, '展开后身份区仍可量');
  ok(
    version && /Electron 44\.7\.2/.test(version.text) && /Node 22\.20\.0/.test(version.text) && /win32 x64/.test(version.text),
    '展开构建信息后仍能看到 Electron / Node / 平台架构',
    version?.text
  );
  ok(
    version && version.buildSize !== null && version.nameSize !== null && version.buildSize < version.nameSize,
    '运行时信息是次级字号（不抢名称与版本）',
    `运行时 ${version?.buildSize}px / 名称 ${version?.nameSize}px`
  );
  ok(
    version && version.buildColor !== version.nameColor,
    '运行时信息用次级字色（与名称不同色）',
    `${version?.buildColor} vs ${version?.nameColor}`
  );

  /* ── 隐私三卡：常驻、文案命中、一行标题 ── */
  const privacy = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('[data-about-privacy-card]')];
    return {
      count: cards.length,
      titles: cards.map(c => (c.querySelector('.tc-about-privacy-card-title')?.innerText ?? '').trim()),
      bodies: cards.map(c => (c.querySelector('.tc-about-privacy-card-body')?.innerText ?? '').trim()),
      titleHeights: cards.map(c => Math.round((c.querySelector('.tc-about-privacy-card-title')?.getBoundingClientRect().height ?? 0))),
      backgrounds: cards.map(c => getComputedStyle(c).backgroundColor),
      bodyColors: cards.map(c => {
        const body = c.querySelector('.tc-about-privacy-card-body');
        return body ? getComputedStyle(body).color : null;
      }),
      visible: cards.every(c => c.getBoundingClientRect().width > 0 && c.getBoundingClientRect().height > 0),
    };
  });
  ok(privacy.count === 3, '隐私区正好三张条目卡', `实测 ${privacy.count}`);
  ok(privacy.visible, '三张卡默认可见（不折叠、不藏进 ⓘ）');
  ok(
    ['不收集任何信息', '只会发给你自己配置的模型服务商', '永久免费且无广告'].every(t => privacy.titles.includes(t)),
    '三张卡标题命中合规文案',
    privacy.titles.join(' / ')
  );
  ok(privacy.titleHeights.every(h => h > 0 && h <= 24), '每张卡标题都是一行', privacy.titleHeights.join(' / '));
  ok(privacy.bodies.every(t => t.length > 0), '每张卡都有一句说明', privacy.bodies.map(t => t.length).join(' / '));

  /* ── 更新区：available 态不铺开正文 ── */
  const update = await page.evaluate(() => {
    const section = document.querySelector('[data-update-section]');
    const inline = document.querySelectorAll('[data-update-section] [data-update-notes]').length;
    const toggle = document.querySelector('[data-update-notes-toggle]');
    const brand = section?.querySelector('.tc-btn-brand');
    return {
      inline,
      hasToggle: !!toggle,
      toggleText: toggle ? toggle.innerText.trim() : '',
      height: section ? Math.round(section.getBoundingClientRect().height) : null,
      buttonHeight: brand ? Math.round(brand.getBoundingClientRect().height) : null,
      buttonText: brand ? brand.innerText.trim() : '',
    };
  });
  ok(update.inline === 0, 'available 态不把说明正文铺在更新区', `内联正文 ${update.inline} 块`);
  ok(update.hasToggle && /查看更新内容/.test(update.toggleText), '「查看更新内容」入口存在', update.toggleText);
  ok(update.height !== null && update.height <= 260, '更新区只留状态与动作（高度 ≤ 260px）', `实测 ${update.height}px`);
  ok(
    update.buttonHeight !== null && Math.abs(update.buttonHeight - 32) <= 1 && /下载更新/.test(update.buttonText),
    '更新主按钮规格不变（高 32px）',
    `高 ${update.buttonHeight}px / ${update.buttonText}`
  );

  /* ── 弹层：480px、portal、Markdown 渲染、Esc/点外关闭、焦点 ── */
  await page.locator('[data-update-notes-toggle]').click();
  await page.waitForTimeout(250);
  const opened = await page.evaluate(() => {
    const dlg = document.querySelector('[data-update-notes-dialog]');
    if (!dlg) return null;
    const r = dlg.getBoundingClientRect();
    const notes = dlg.querySelector('[data-update-notes]');
    const text = dlg.innerText;
    const active = document.activeElement;
    const overlay = document.querySelector('[data-update-notes-overlay]');
    return {
      width: Math.round(r.width),
      height: Math.round(r.height),
      inBody: dlg.parentElement?.parentElement === document.body,
      insideSettings: !!document.querySelector('[data-settings-modal] [data-update-notes-dialog]'),
      text,
      notesText: notes ? notes.innerText : '',
      notesWidth: notes ? { sw: notes.scrollWidth, cw: notes.clientWidth } : null,
      focusInside: !!active && dlg.contains(active),
      overlayBg: overlay ? getComputedStyle(overlay).backgroundColor : null,
    };
  });
  ok(opened !== null, '点「查看更新内容」打开弹层');
  ok(opened && Math.abs(opened.width - 480) <= 2, '弹层宽约 480px', `实测 ${opened?.width}px`);
  ok(opened && opened.height <= 560, '弹层高度封顶（可在内部滚动）', `实测 ${opened?.height}px`);
  ok(opened && opened.inBody && !opened.insideSettings, '弹层 portal 到 body（不参与设置页排版）');
  ok(
    opened && colorAlpha(opened.overlayBg) === 0,
    '浅色主题不给遮罩（保持轻量感）',
    opened?.overlayBg
  );
  ok(opened && opened.focusInside, '打开后焦点进入弹层');
  ok(
    opened && opened.notesText.includes('升级失败的红字不再常驻'),
    '说明正文确实渲染出来',
    opened?.notesText.slice(0, 40)
  );
  ok(
    opened && !opened.text.includes('**') && !opened.text.includes('##') && !opened.text.includes('\\'),
    '弹层里不再字面出现 `**` / `##` / 转义反斜杠',
    opened?.text.slice(0, 60)
  );
  ok(
    opened && opened.notesWidth && opened.notesWidth.sw <= opened.notesWidth.cw + 1,
    '弹层正文无横向溢出',
    JSON.stringify(opened?.notesWidth)
  );

  await page.screenshot({ path: join(OUT, 'about-notes-dialog.png') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  ok(await page.locator('[data-update-notes-dialog]').count() === 0, 'Esc 关闭弹层');
  ok(
    await page.locator('[data-settings-modal]').count() > 0,
    'Esc 只关弹层，不连带关掉设置弹窗',
  );
  const restored = await page.evaluate(() => {
    const a = document.activeElement;
    return !!a && a.getAttribute('data-update-notes-toggle') !== null;
  });
  ok(restored, '关闭后焦点回到「查看更新内容」入口');

  // 点外关闭：重新打开后点左上角（弹层之外）
  await page.locator('[data-update-notes-toggle]').click();
  await page.waitForTimeout(200);
  await page.mouse.click(20, 20);
  await page.waitForTimeout(200);
  ok(await page.locator('[data-update-notes-dialog]').count() === 0, '点弹层以外关闭');

  /* ── 700px 容器：无横向溢出 ── */
  const overflow = await page.evaluate(() => {
    const inner = document.querySelector('[data-settings-modal] [data-settings-panel]');
    const scroller = inner && inner.parentElement;
    const line = document.querySelector('[data-about-version-line]');
    const cards = document.querySelector('.tc-about-privacy-cards');
    return {
      scroller: scroller ? { sw: scroller.scrollWidth, cw: scroller.clientWidth, w: Math.round(scroller.getBoundingClientRect().width) } : null,
      line: line ? { sw: line.scrollWidth, cw: line.clientWidth } : null,
      cards: cards ? { sw: cards.scrollWidth, cw: cards.clientWidth } : null,
      doc: { sw: document.documentElement.scrollWidth, iw: window.innerWidth },
    };
  });
  ok(overflow.scroller !== null, '量到设置内容区');
  ok(overflow.scroller && overflow.scroller.sw <= overflow.scroller.cw + 1, '内容区无横向溢出',
    `${overflow.scroller?.sw}/${overflow.scroller?.cw}`);
  ok(overflow.line && overflow.line.sw <= overflow.line.cw + 1, '版本条没有横向溢出',
    `${overflow.line?.sw}/${overflow.line?.cw}`);
  ok(overflow.cards && overflow.cards.sw <= overflow.cards.cw + 1, '三张隐私卡没有横向溢出',
    `${overflow.cards?.sw}/${overflow.cards?.cw}`);
  ok(overflow.doc.sw <= overflow.doc.iw, '页面整体没有横向滚动条', `${overflow.doc.sw}/${overflow.doc.iw}`);

  await page.screenshot({ path: join(OUT, 'about-three-zones.png') });

  /* ── 390px 窄屏：展开第三方许可清单不许横向溢出（单列 + 名称省略） ── */
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(350);
  await page.evaluate(() => {
    const d = document.querySelector('[data-about-licenses]');
    if (d) d.open = true;
  });
  await page.waitForTimeout(200);
  const narrowLic = await page.evaluate(() => {
    const inner = document.querySelector('[data-settings-modal] [data-settings-panel]');
    const scroller = inner && inner.parentElement;
    const grid = document.querySelector('.tc-about-lic-grid');
    return {
      scroller: scroller ? { sw: scroller.scrollWidth, cw: scroller.clientWidth } : null,
      columns: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length : null,
      doc: { sw: document.documentElement.scrollWidth, iw: window.innerWidth },
    };
  });
  ok(narrowLic.scroller && narrowLic.scroller.sw <= narrowLic.scroller.cw + 1,
    '390px 窄屏展开许可清单无横向溢出',
    `${narrowLic.scroller?.sw}/${narrowLic.scroller?.cw}`);
  ok(narrowLic.columns === 1, '390px 窄屏许可清单退回单列', `列数 ${narrowLic.columns}`);
  ok(narrowLic.doc.sw <= narrowLic.doc.iw, '390px 页面无横向滚动条', `${narrowLic.doc.sw}/${narrowLic.doc.iw}`);

  /* ── 浅/深主题：配色必须跟着令牌变化 ── */
  const dark = await newPage(viewport, { theme: 'dark' });
  await installUpdateBridge(dark.page, ABOUT_FIXTURE);
  await openSettings(dark.page);
  await dark.page.locator('[data-settings-section="about"]').first().click();
  await dark.page.waitForTimeout(500);
  const darkCard = await dark.page.evaluate(() => {
    const card = document.querySelector('[data-about-privacy-card]');
    const body = card?.querySelector('.tc-about-privacy-card-body');
    const line = document.querySelector('[data-about-version-line]');
    return {
      bg: card ? getComputedStyle(card).backgroundColor : null,
      bodyColor: body ? getComputedStyle(body).color : null,
      theme: line ? getComputedStyle(document.body).color : null,
    };
  });
  ok(
    darkCard.bg !== null && darkCard.bg !== privacy.backgrounds[0],
    '隐私卡背景随浅/深主题变化',
    `浅 ${privacy.backgrounds[0]} / 深 ${darkCard.bg}`
  );
  ok(
    darkCard.bodyColor !== null && darkCard.bodyColor !== privacy.bodyColors[0],
    '隐私卡正文颜色随主题变化',
    `浅 ${privacy.bodyColors[0]} / 深 ${darkCard.bodyColor}`
  );

  /* ── 深色遮罩：存在且极淡，点遮罩能关 ── */
  await dark.page.locator('[data-update-notes-toggle]').click();
  await dark.page.waitForTimeout(250);
  const darkScrim = await dark.page.evaluate(() => {
    const overlay = document.querySelector('[data-update-notes-overlay]');
    return overlay ? getComputedStyle(overlay).backgroundColor : null;
  });
  const darkAlpha = colorAlpha(darkScrim);
  ok(
    darkAlpha !== null && darkAlpha >= 0.1 && darkAlpha <= 0.15,
    '深色主题有 0.10–0.15 的极淡遮罩',
    darkScrim
  );
  await dark.page.locator('[data-update-notes-overlay]').click({ position: { x: 20, y: 20 } });
  await dark.page.waitForTimeout(200);
  ok(
    await dark.page.locator('[data-update-notes-dialog]').count() === 0,
    '深色下点遮罩同样关闭弹层'
  );
  await dark.ctx.close();
  await ctx.close();
}

// ============= [5] 设置控件基线：选中态、输入焦点、命中区 =============
console.log('\n[5] 设置控件基线：选中态、输入焦点、命中区');
{
  const { ctx, page } = await newPage({ width: 1440, height: 900 }, { theme: 'light' });
  await openSettings(page);

  const closeBtn = await page.evaluate(() => {
    const el = document.querySelector('[data-settings-close]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      w: Math.round(r.width),
      h: Math.round(r.height),
      aria: el.getAttribute('aria-label') ?? '',
      title: el.getAttribute('title') ?? '',
    };
  });
  ok(
    closeBtn !== null && closeBtn.w >= 32 && closeBtn.h >= 32 && closeBtn.aria && closeBtn.aria === closeBtn.title,
    '设置关闭按钮有本地化名称/tooltip 且命中区 ≥32px',
    closeBtn ? `${closeBtn.w}×${closeBtn.h} / ${closeBtn.aria}` : '未找到'
  );

  const nav = await page.evaluate(() => {
    const el = document.querySelector('[data-settings-section][aria-current="page"]');
    const cs = el ? getComputedStyle(el) : null;
    return cs ? { shadow: cs.boxShadow, bg: cs.backgroundColor } : null;
  });
  ok(nav !== null, '桌面导航有选中分区');
  const ringAlphas = shadowAlphas(nav?.shadow).filter(a => a !== null);
  ok(
    nav !== null && ringAlphas.every(a => a <= 0.21),
    '选中导航只用淡描边或留白，不画实心品牌色描边',
    nav?.shadow
  );
  ok(nav !== null && colorAlpha(nav.bg) > 0, '选中导航仍保留淡底', nav?.bg);

  await page.locator('[data-settings-section="permission"]').first().click();
  await page.waitForTimeout(450);
  await page.waitForSelector('[data-remote-approval]');
  const remote = await page.evaluate(() => {
    const section = document.querySelector('[data-remote-approval]');
    const controls = [...section.querySelectorAll('[data-remote-kind] button')];
    const url = section.querySelector('[data-remote-url]');
    const ext = section.querySelector('[data-remote-external]');
    const check = section.querySelector('input[type="checkbox"]');
    const labelFor = id => (document.querySelector(`label[for="${id}"]`)?.textContent ?? '').trim();
    return {
      kinds: controls.length,
      kindMinH: Math.round(Math.min(...controls.map(c => c.getBoundingClientRect().height))),
      kindMinFont: Math.min(...controls.map(c => parseFloat(getComputedStyle(c).fontSize))),
      urlClass: url?.className ?? '',
      urlH: url ? Math.round(url.getBoundingClientRect().height) : 0,
      urlLabel: labelFor('remote-webhook-url'),
      extClass: ext?.className ?? '',
      extH: ext ? Math.round(ext.getBoundingClientRect().height) : 0,
      extLabel: labelFor('remote-external-base'),
      checkLabelH: check?.closest('label')?.getBoundingClientRect().height ?? 0,
      emptyPs: [...section.querySelectorAll('p')].filter(p => !p.textContent.trim()).length,
      mgrHint: document.querySelectorAll('[data-permission-mgr-hint]').length,
    };
  });
  ok(
    remote.kinds === 4 && remote.kindMinH >= 32 && remote.kindMinFont >= 12,
    '渠道选项命中区 ≥32px、文字 ≥12px',
    `${remote.kinds} 个 / h ${remote.kindMinH}px / ${remote.kindMinFont}px`
  );
  ok(
    remote.urlClass.includes('tc-input') && remote.urlH >= 32 && remote.urlLabel.length > 0,
    'Webhook 输入绑定标签且使用统一样式',
    `${remote.urlH}px / ${remote.urlLabel}`
  );
  ok(
    remote.extClass.includes('tc-input') && remote.extH >= 32 && remote.extLabel.length > 0,
    '外部访问地址输入绑定标签且使用统一样式',
    `${remote.extH}px / ${remote.extLabel}`
  );
  ok(remote.checkLabelH >= 32, '发送任务进度的复选行命中区 ≥32px', `实测 ${Math.round(remote.checkLabelH)}px`);
  ok(remote.emptyPs === 0, '远程审批区没有留空提示段落', `空段落 ${remote.emptyPs}`);
  ok(remote.mgrHint === 0, '持久授权区不再留下空提示锚点', `${remote.mgrHint} 个`);

  const hints = await page.evaluate(() =>
    [...document.querySelectorAll('[data-settings-modal] [data-info-hint]')].map(el => {
      const r = el.getBoundingClientRect();
      return {
        visible: r.width > 0 && r.height > 0,
        w: Math.round(r.width),
        h: Math.round(r.height),
        aria: el.getAttribute('aria-label') ?? '',
        title: el.getAttribute('title') ?? '',
      };
    }).filter(h => h.visible)
  );
  ok(
    hints.length > 0 && hints.every(h => h.w >= 32 && h.h >= 32 && h.aria && h.aria === h.title),
    '设置内信息提示按钮有名称/tooltip 且命中区 ≥32px',
    hints.length ? `${hints.length} 个 / 最小 ${Math.min(...hints.map(h => Math.min(h.w, h.h)))}px` : '未找到'
  );

  await page.locator('[data-remote-url]').focus();
  await page.waitForTimeout(100);
  const focus = await page.evaluate(() => {
    const el = document.querySelector('[data-remote-url]');
    const cs = el ? getComputedStyle(el) : null;
    return { focused: document.activeElement === el, shadow: cs?.boxShadow ?? 'none' };
  });
  ok(focus.focused && focus.shadow !== 'none', '输入框聚焦时有可见焦点环', `shadow=${focus.shadow}`);

  const revoke = await page.evaluate(() => {
    const el = document.querySelector('[data-permission-revoke]');
    return el ? {
      aria: el.getAttribute('aria-label'),
      title: el.getAttribute('title'),
      h: Math.round(el.getBoundingClientRect().height),
    } : null;
  });
  ok(
    revoke && revoke.aria && revoke.aria === revoke.title && revoke.h >= 32,
    '持久授权撤销按钮有本地化名称且命中区 ≥32px',
    `${revoke?.aria} / ${revoke?.h}px`
  );

  await page.locator('[data-permission-rules-panel] button', { hasText: '添加规则' }).click();
  await page.waitForTimeout(150);
  const ruleRow = await page.evaluate(() => {
    const panel = document.querySelector('[data-permission-rules-panel]');
    const hint = panel?.querySelector('.tc-hint');
    const del = panel?.querySelector('button:has(.lucide-trash-2)');
    const inputs = [...(panel?.querySelectorAll('.t-input') ?? [])].map(el => el.getBoundingClientRect().height);
    return {
      hintPos: hint ? getComputedStyle(hint).position : null,
      hintFont: hint ? parseFloat(getComputedStyle(hint).fontSize) : 0,
      tipCount: panel?.querySelectorAll('.t-input__tips').length ?? -1,
      delAria: del?.getAttribute('aria-label') ?? '',
      delTitle: del?.getAttribute('title') ?? '',
      delH: del ? Math.round(del.getBoundingClientRect().height) : 0,
      minInputH: inputs.length ? Math.round(Math.min(...inputs)) : 0,
    };
  });
  ok(
    ruleRow.hintPos === 'static' && ruleRow.hintFont >= 12 && ruleRow.tipCount === 0,
    '规则通配提示为静态排版（不再用绝对定位 tips 漂浮盖住下方控件）',
    `position=${ruleRow.hintPos} / ${ruleRow.hintFont}px / tips=${ruleRow.tipCount}`
  );
  ok(
    ruleRow.delAria && ruleRow.delAria === ruleRow.delTitle && ruleRow.delH >= 32,
    '删除规则按钮有本地化名称且命中区 ≥32px',
    `${ruleRow.delAria} / ${ruleRow.delH}px`
  );
  ok(ruleRow.minInputH >= 32, '规则输入行命中区 ≥32px', `最小 ${ruleRow.minInputH}px`);

  await page.locator('[data-settings-section="channels"]').first().click();
  await page.waitForTimeout(350);
  await page.locator('details.clab-setting-surface', { hasText: 'Agent 节点互联' }).locator('summary').first().click();
  await page.waitForSelector('[data-a2a-panel]', { timeout: 6000 });
  await page.waitForTimeout(250);
  const collab = await page.evaluate(() => {
    const panel = document.querySelector('[data-a2a-panel]');
    const names = new Set(['不限制', 'WorkBuddy']);
    const btns = [...(panel?.querySelectorAll('button') ?? [])].filter(b => names.has(b.innerText.trim()));
    const active = btns.find(b => b.getAttribute('aria-pressed') === 'true');
    const copies = [...(panel?.querySelectorAll('button[aria-label]') ?? [])]
      .filter(b => (b.getAttribute('aria-label') ?? '').includes('复制'))
      .map(b => {
        const r = b.getBoundingClientRect();
        return {
          w: Math.round(r.width),
          h: Math.round(r.height),
          aria: b.getAttribute('aria-label') ?? '',
          title: b.getAttribute('title') ?? '',
        };
      });
    return {
      count: btns.length,
      minH: btns.length ? Math.round(Math.min(...btns.map(b => b.getBoundingClientRect().height))) : 0,
      minFont: btns.length ? Math.min(...btns.map(b => parseFloat(getComputedStyle(b).fontSize))) : 0,
      allPressed: btns.length > 0 && btns.every(b => b.hasAttribute('aria-pressed')),
      activeBg: active ? getComputedStyle(active).backgroundColor : null,
      copies,
    };
  });
  ok(
    collab.count >= 2 && collab.minH >= 32 && collab.minFont >= 12,
    '协作授权选项命中区 ≥32px、文字 ≥12px',
    `${collab.count} 个 / ${collab.minH}px / ${collab.minFont}px`
  );
  ok(collab.allPressed, '协作授权选项暴露 aria-pressed 状态');
  ok(colorAlpha(collab.activeBg) > 0, '协作授权选中态有淡底反馈', collab.activeBg);
  ok(
    collab.copies.length >= 2 &&
      collab.copies.every(c => c.w >= 32 && c.h >= 32 && c.aria && c.aria === c.title),
    '协作面板复制按钮有本地化名称/tooltip 且命中区 ≥32px',
    collab.copies.length
      ? `${collab.copies.length} 个 / 最小 ${Math.min(...collab.copies.map(c => Math.min(c.w, c.h)))}px`
      : '未找到'
  );
  await page.locator('[data-settings-section="collab"]').click();
  const ssh = await page.locator('[data-ssh-hosts-summary]').evaluate(el => ({
    height: el.getBoundingClientRect().height,
    font: parseFloat(getComputedStyle(el).fontSize),
  }));
  ok(
    ssh.height >= 32 && ssh.font >= 12,
    'SSH 远程工作区折叠入口命中区 ≥32px、文字 ≥12px',
    `${ssh.height}px / ${ssh.font}px`
  );

  await page.locator('[data-settings-section="about"]').first().click();
  await page.waitForTimeout(450);
  const summaries = await page.evaluate(() => {
    const h = sel => {
      const el = document.querySelector(sel);
      return el ? Math.round(el.getBoundingClientRect().height) : 0;
    };
    return {
      build: h('[data-about-build-details] > summary'),
      lic: h('[data-about-licenses] > summary'),
    };
  });
  ok(
    summaries.build >= 32 && summaries.lic >= 32,
    '关于页折叠入口命中区 ≥32px',
    `构建 ${summaries.build}px / 许可 ${summaries.lic}px`
  );
  await ctx.close();

  const dark = await newPage({ width: 1440, height: 900 }, { theme: 'dark' });
  await openSettings(dark.page);
  const darkNav = await dark.page.evaluate(() => {
    const el = document.querySelector('[data-settings-section][aria-current="page"]');
    const cs = el ? getComputedStyle(el) : null;
    return cs ? { shadow: cs.boxShadow, bg: cs.backgroundColor } : null;
  });
  const darkRing = shadowAlphas(darkNav?.shadow).filter(a => a !== null);
  ok(darkNav !== null && darkRing.every(a => a <= 0.21), '深色选中导航不出现亮白实心描边', darkNav?.shadow);
  ok(darkNav !== null && colorAlpha(darkNav.bg) > 0, '深色选中导航保留淡底', darkNav?.bg);
  await dark.ctx.close();
}

// ============= [6] 控制台 =============
console.log('\n[6] 控制台');
ok(errors.length === 0, '全程零控制台错误', errors.slice(0, 2).join(' | ') || '干净');

await browser.close();
server.close();

console.log(`\n${total - failures.length}/${total} 通过${PROBE ? '（反向探针模式）' : ''}`);
if (failures.length) {
  console.log('失败：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
