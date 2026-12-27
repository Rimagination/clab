/**
 * A149 验证：消息正文的排版收口；2026-10-30 改版后的口径。
 *
 *   红框1 —— 「原生事件 7 条 sc/system/status · sid=…」不再出现在消息流里
 *   红框2 —— 说明与工具活动按时间交错。只折叠步骤，说明和答案保持同档正文排版。
 *   红框3 —— 答案正文不出现装饰性 emoji，段落左对齐。
 *
 * 全离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具。
 * 运行：node scripts/verify-a149.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = resolve(process.env.CLAB_UI_CHECK_DIST || join(ROOT, 'dist'));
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
];
const MODELS = [{ modelId: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', description: '快' }];
const SESSIONS = [
  {
    id: 's1', title: 'WorkBuddy', agent_id: 'workbuddy', model: 'claude-haiku-4-5',
    kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString(),
  },
];

const now = Date.now();
const NARRATION_1 = '我来帮你搜索 Codex 官方最新的新闻。';
const NARRATION_2 = '搜索结果里有些来自中文媒体、信息比较杂，我去 **OpenAI 官方渠道** 核实一下最新动态。';
const NARRATION_3 = 'OpenAI 官方新闻页已加载，最新的 Codex 相关动态集中在 10 月 26 日。';
/** 答案正文：带 emoji（📰）与多段，用来验净化与两端对齐 */
const ANSWER = [
  '我查了 OpenAI 官方渠道（openai.com/news、openai.com/codex）以及近期媒体报道，整理了 Codex 目前最新的官方动态。注意：以下按时间从新到旧排列。',
  '',
  '📰 最新官方发布（OpenAI News 博客）',
  '',
  '- GPT-6.1 Terra 发布（10/26）：新的 GPT-6.1 系列模型，配套有系统卡附录（deployment safety）。',
  '- GPT-6.1 Sol 应用于代码安全（10/26）：官方以 CodeRabbit 为例，介绍 GPT-6.1 Sol 如何强化复杂代码库的安全审查。',
  '  - 子项含有 `SKILL.md`，保留缩进。',
  '',
  '代码里的表情不该被删：`const mark = "🔍";`',
  '',
  '长路径：`D:/workspace/' + 'nested-folder/'.repeat(22) + 'SKILL.md`',
].join('\n');

const commands = ['Get-ChildItem src', 'Get-Content src/App.tsx', 'rg -n render src'];
const wrappedCommands = commands.map(command => `"C:\\\\Program Files\\\\WindowsApps\\\\Codex\\\\pwsh.exe" -Command ${JSON.stringify(command)}`);
const savedOutput = Array.from({ length: 50 }, (_, i) => `输出行 ${i + 1}`).join('\n');

const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: '查一下 Codex 最新消息', created_at: new Date(now - 6e4).toISOString() },
  {
    id: 'm2', session_id: 's1', role: 'assistant', content: ANSWER, model: 'claude-haiku-4-5',
    author_agent_id: 'workbuddy', created_at: new Date(now).toISOString(),
    duration_ms: 3 * 60 * 1000 + 50 * 1000,
    tokens: 365,
    blocks: [
      // 红框1：适配器没归一化的原生事件（A111 落库，A149 不再展示）
      {
        id: 'r1', type: 'raw', count: 7, omitted: 0,
        entries: [
          { channel: 'sc/system/status', payload: { type: 'system', subtype: 'status', session_id: 'sid=abc123' } },
        ],
      },
      // 红框2：开头的思考（没有父级 → 走 ThinkingView）
      {
        id: 'b1', type: 'thinking', text: NARRATION_1, state: 'done', format: 'raw',
        startedAt: now - 20000, endedAt: now - 20000,
      },
      { id: 'b2', type: 'text', text: NARRATION_1, state: 'done' },
      {
        id: 'b3', type: 'tool', toolId: 't1', name: 'WebSearch', status: 'completed',
        input: { query: 'codex 最新' }, output: '10 条结果',
        startedAt: now - 19000, endedAt: now - 16000,
      },
      { id: 'b4', type: 'text', text: NARRATION_2, state: 'done' },
      {
        id: 'b5', type: 'tool', toolId: 't2', name: 'WebFetch', status: 'completed',
        input: { url: 'https://openai.com/news' }, output: 'ok',
        startedAt: now - 15000, endedAt: now - 12000,
      },
      { id: 'b6', type: 'text', text: NARRATION_3, state: 'done' },
      {
        id: 'b7', type: 'tool', toolId: 't3', name: 'WebFetch', status: 'completed',
        input: { url: 'https://openai.com/codex' }, output: 'ok',
        startedAt: now - 11000, endedAt: now - 10000,
      },
      ...wrappedCommands.map((command, i) => ({
        id: `shell-${i}`, type: 'tool', toolId: `shell-call-${i}`, name: 'Bash', status: 'completed',
        input: { command }, output: savedOutput,
        startedAt: now - 9500 + i * 1000, endedAt: now - 9000 + i * 1000,
      })),
      {
        id: 'failed-shell', type: 'tool', toolId: 'failed-shell-call', name: 'Bash', status: 'failed',
        input: { command: 'git status' }, output: '没有返回结果',
        startedAt: now - 6000, endedAt: now - 5500,
      },
      // 红框3：答案
      { id: 'b8', type: 'text', text: ANSWER, state: 'done' },
    ],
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

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const errors = [];

async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (url.includes('/api/runs/active')) return json({ runs: [] });
    if (url.includes('/api/chat')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
    if (url.includes('/api/permission-response')) return json({ ok: true });
    if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
    if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(url)) return json({ models: MODELS });
    if (/\/api\/sessions\/[^/]+$/.test(url)) {
      const id = url.split('/api/sessions/')[1].split('?')[0];
      return json({ session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0], messages: MESSAGES.filter(m => m.session_id === id) });
    }
    if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
    return json({});
  });
  return { ctx, page };
}

/**
 * 消息列表的**全文**（穿透 shadow DOM）。
 *
 * 为什么不能用 `innerText`：答案与旁白都由 `ChatMarkdown` 渲染在 TDesign 的
 * shadow root 里，`innerText` / `textContent` 都不穿 shadow —— 拿它们判
 * 「这段文字在不在屏幕上」，答案永远是「不在」。第一次跑这条闸门时就踩了：
 * 「答案正文可见」假红，同时「旁白不可见」**假绿**（旁白也没被扫到）。
 */
const DEEP_TEXT = `
  (() => {
    const root = document.querySelector('[data-msg-list]');
    if (!root) return '';
    const out = [];
    const walk = node => {
      if (node.shadowRoot) walk(node.shadowRoot);
      for (const child of node.childNodes) {
        if (child.nodeType === 3) out.push(child.nodeValue);
        else if (child.nodeType === 1) walk(child);
      }
    };
    walk(root);
    return out.join('');
  })()
`;

/** 穿透 shadow DOM 收集答案块的所有 <p>：答案正文在 TDesign 的 shadow root 里。
    同一平面后页面上有多个 [data-answer-markdown]（旁白也是），取最后一个 ——
    答案在最后一个工具之后，是消息里的末位文本块。 */
const PICK_PARAGRAPHS = `
  (() => {
    const hosts = [...document.querySelectorAll('[data-answer-markdown]')];
    const host = hosts[hosts.length - 1];
    if (!host) return { missing: true, ps: [] };
    const ps = [];
    const walk = node => {
      if (node.shadowRoot) walk(node.shadowRoot);
      for (const el of node.querySelectorAll('*')) {
        if (el.tagName === 'P') ps.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(host);
    return {
      missing: false,
      ps: ps.map(p => {
        const cs = getComputedStyle(p);
        return { text: p.textContent, align: cs.textAlign, alignLast: cs.textAlignLast, size: cs.fontSize };
      }),
    };
  })()
`;

// ============= [1] 红框1：原生事件不再展示 =============
console.log('\n[1] 红框1：原生事件行不再出现在消息流里');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);

  ok((await page.locator('[data-raw-block]').count()) === 0, '没有 [data-raw-block] 节点');
  const body = await page.evaluate(DEEP_TEXT);
  ok(!body.includes('原生事件'), '消息流里读不到「原生事件」四个字', body.slice(0, 40).replace(/\n/g, ' '));
  ok(!body.includes('sc/system/status'), '渠道名也不漏出来');
  // 肯定式：消息本身渲染出来了，否则上面两条是「整块没渲染」的假绿
  ok(body.includes('Codex'), '消息正文确实渲染出来了（否定式断言的前提）', `${body.length} 字`);

  await ctx.close();
}

// ============= [2] 红框2：过程与答案同一平面，各自折叠 =============
console.log('\n[2] 红框2：说明与活动按时间交错，工具步骤默认收起');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);

  // 结构上不再有过程流壳
  ok((await page.locator('[data-process-flow]').count()) === 0, '没有过程流总条（data-process-flow）');
  ok((await page.locator('.tc-rail-item').count()) === 0, '没有导轨行（.tc-rail-item）');
  ok((await page.locator('.tc-answer-divider').count()) === 0, '答案前没有分隔线');
  ok((await page.locator('.tc-proc-note').count()) === 0, '旁白不再降档（无 .tc-proc-note）');

  ok((await page.locator('[data-flow]').count()) === 1, '整轮只渲染一个时间流');
  const order = await page.locator('[data-flow]').evaluate(el => Array.from(el.children, child =>
    child.hasAttribute('data-flow-narration') ? '说明' : child.hasAttribute('data-flow-answer') ? '答案' : '活动'));
  ok(order.join(' ') === '活动 说明 活动 说明 活动 说明 活动 答案', '说明、工具活动和答案按原顺序排列', order.join(' '));
  const flowBar = page.locator('[data-flow-summary]').first();
  ok((await flowBar.count()) > 0, '过程流摘要行在 DOM 里');
  ok((await flowBar.getAttribute('aria-expanded')) === 'false', '有答案 → 过程流默认收起');
  ok((await page.locator('[data-flow-steps]').count()) === 0, '完成态默认折叠（无步骤容器）');
  ok((await page.locator('[data-flow-steps] [data-flow-row], [data-flow-think-note], [data-flow-detail]').count()) === 0, '折叠态不挂载步骤和明细');
  ok((await page.locator('[data-flow-clock]').count()) === 1, '一轮只显示一处耗时');
  ok((await page.locator('[data-usage]').textContent())?.trim() === '365 tokens', '用量保留 token 并省去重复耗时');

  const body = await page.evaluate(DEEP_TEXT);
  ok(await page.locator('[data-flow-narration] strong').isVisible(), '工具收起时说明仍可读');
  ok(body.includes('GPT-6.1 Terra'), '答案正文可见', `${body.length} 字`);

  await page.screenshot({ path: join(OUT, 'a149-collapsed.png'), fullPage: false });
  await ctx.close();
}

console.log('\n[3] 红框2：说明与答案同档，点开才看工具和思考明细');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);

  const answerSize = await page.evaluate(() => {
    const hosts = [...document.querySelectorAll('[data-answer-markdown]')];
    const el = hosts[hosts.length - 1];
    return el ? getComputedStyle(el).fontSize : null;
  });
  ok(parseFloat(answerSize) >= 14, '答案正文使用阅读字号', String(answerSize));

  // 新语义：旁白与工具同在 ProcessFlow 内，答案仍走 AnswerMarkdown。
  await page.locator('[data-flow-summary]').first().click();
  await page.waitForTimeout(400);
  const thinkOpened = await page.evaluate(() =>
    document.querySelectorAll('[data-flow-row-kind="thinking"]').length > 0 &&
    document.querySelectorAll('.pf-think-note').length === 1);
  ok(thinkOpened, '一条思考直接展开，后续工具仍收起', String(thinkOpened));
  ok(await page.locator('[data-flow-narration] strong').textContent() === 'OpenAI 官方渠道', '旁白保留 Markdown 加粗');
  const noteSize = await page.evaluate(() => {
    const answer = [...document.querySelectorAll('[data-flow-answer] [data-answer-markdown]')].map(el => getComputedStyle(el).fontSize);
    const narr = [...document.querySelectorAll('[data-flow-narration] [data-answer-markdown]')].map(el => getComputedStyle(el).fontSize);
    return { answer, narr };
  });
  ok(noteSize.answer.length === 1, '有一块最终答案', String(noteSize.answer.length));
  ok(noteSize.narr.length === 3, '三段说明均可读', String(noteSize.narr.length));
  ok(
    [...noteSize.answer, ...noteSize.narr].every(s => s === answerSize),
    '说明与答案字号一致',
    [...noteSize.answer, ...noteSize.narr].join(',')
  );

  // 单条思考已经展开，检查其与答案的视觉区分。
  await page.waitForTimeout(300);
  const thinkCard = await page.evaluate(() => {
    const el = document.querySelector('.pf-think-note');
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      fontSize: cs.fontSize,
      color: cs.color,
      borderLeftWidth: cs.borderLeftWidth,
      borderLeftStyle: cs.borderLeftStyle,
    };
  });
  ok(thinkCard != null, '思考正文展开后可见', JSON.stringify(thinkCard ?? {}).slice(0, 240));
  if (thinkCard) {
    ok(parseFloat(thinkCard.fontSize) >= 12, '思考全文 ≥12px（过程块口径）', `思考 ${thinkCard.fontSize} / 答案 ${answerSize}`);
    // 左细线是参考页的有意设计：它标记过程，而不是把过程伪装成答案。
    ok(
      parseFloat(thinkCard.borderLeftWidth) >= 1 && thinkCard.borderLeftStyle !== 'none',
      '思考正文有过程标记（参考页左细线，不与答案混淆）',
      `${thinkCard.borderLeftWidth} ${thinkCard.borderLeftStyle}`
    );
    ok(!!thinkCard.color && thinkCard.color !== 'rgba(0, 0, 0, 0)', '思考正文有可见文字色', thinkCard.color);
  }

  const summary = page.locator('[data-flow-summary]').last();
  await summary.click();
  const activity = page.locator('.pf-activity').last();
  const commandSteps = activity.locator('[data-flow-row^="shell-"]');
  ok(await commandSteps.count() === commands.length && await commandSteps.first().isVisible(), '一次展开直接显示各个命令');
  ok(await activity.locator('[data-flow-batch]').count() === 0, '工具活动没有重复的分组标题');
  await page.setViewportSize({ width: 480, height: 700 });
  const singleLine = await summary.locator('.pf-trace-summary').first().evaluate(el =>
    getComputedStyle(el).whiteSpace === 'nowrap' && el.offsetHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1);
  ok(singleLine, '窄窗口里步数摘要保持单行');
  ok(await summary.evaluate(el => el.offsetWidth <= el.parentElement.clientWidth), '活动摘要不超出会话列');
  await page.setViewportSize({ width: 1280, height: 860 });
  ok(await page.locator('[data-flow-row-state="error"]').isVisible(), '失败命令保持可见');
  await summary.press('Enter');
  ok(!await commandSteps.first().isVisible(), '活动可独立收起');
  await summary.press('Enter');
  const commandRows = commandSteps.locator('.pf-target');
  ok((await commandRows.allTextContents()).join('|') === commands.join('|'), '命令摘要显示脚本首行');
  await commandSteps.first().locator('.pf-step-head').click();
  ok(await activity.locator('[data-flow-command]').textContent() === wrappedCommands[0], '单步明细保留原始命令');
  ok(await activity.locator('[data-flow-output]').textContent() === savedOutput, '手动展开可看到全部已保存输出');

  await page.screenshot({ path: join(OUT, 'a149-expanded.png'), fullPage: false });
  await ctx.close();
}

// ============= [4] 红框3：emoji 净化 + 两端对齐 =============
console.log('\n[4] 红框3：正文去 emoji、段落左对齐');
{
  const { ctx, page } = await newPage();
  await page.goto(base + '/chat/s1', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);

  const stripped = await page.locator('[data-answer-markdown]').last().getAttribute('data-emoji-stripped');
  ok(stripped === '1', '标记出「这条正文确实做过净化」', String(stripped));

  const dump = await page.evaluate(PICK_PARAGRAPHS);
  ok(!dump.missing, '穿透 shadow 找到了段落');
  ok(dump.ps.length > 0, '答案正文有段落', `${dump.ps.length} 段`);

  const all = dump.ps.map(p => p.text).join('\n');
  ok(!all.includes('📰'), '渲染出的正文里没有 📰', all.includes('📰') ? '仍然存在' : '已清除');
  ok(all.includes('最新官方发布'), '被 emoji 前缀的标题文字还在（不是整行删掉）');
  ok(all.includes('🔍'), '行内 code 里的 🔍 保留（代码不是排版）');

  const target = dump.ps.find(p => p.text.includes('我查了 OpenAI 官方渠道'));
  ok(!!target, '找到第一段正文');
  if (target) {
    ok(['start', 'left'].includes(target.align), '段落左对齐', target.align);
    ok(target.alignLast === 'left', '末行左对齐', target.alignLast);
  }

  await page.setViewportSize({ width: 480, height: 700 });
  const parsed = await page.locator('[data-flow-answer] [data-answer-markdown] t-chat-md-content').evaluate(host => {
    const root = host.shadowRoot;
    const list = root.querySelector('ul');
    const path = [...root.querySelectorAll('p code')].find(code => code.textContent.endsWith('SKILL.md'));
    return {
      nested: !!list?.querySelector('li ul li'),
      technicalAlign: path && getComputedStyle(path.closest('p')).textAlign,
      wrapped: path && path.getBoundingClientRect().right <= host.getBoundingClientRect().right + 1
    };
  });
  ok(parsed.nested, '富文本保留嵌套列表');
  ok(['start', 'left'].includes(parsed.technicalAlign), '含行内技术内容的段落靠左排版', parsed.technicalAlign);
  ok(parsed.wrapped, '窄窗口下长路径在正文列内折行');

  await page.screenshot({ path: join(OUT, 'a149-answer.png'), fullPage: false });
  await ctx.close();
}

// ============= [5] 控制台 =============
console.log('\n[5] 控制台');
ok(errors.length === 0, '无控制台错误', errors.slice(0, 3).join(' | '));

await browser.close();
server.close();

console.log(`\n${checks.total - failures.length}/${checks.total} 通过`);
if (failures.length) {
  console.log('失败：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
