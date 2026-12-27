/**
 * 停止收尾（A122 第四段绳）—— 浏览器层闸门。
 *
 * ## 场景
 *
 * 用户报「点了停止，`⟳ 思考中 已用 144s 47 字` 还在转」（旧形态；2026-11-22
 * 后同一件事在过程流里表现为「处理中 144 秒 / 深度思考中」）。要复现它，夹具必须
 * 做到一件事：**服务端开一个 thinking 块之后既不发 block_close、也不发 run_end**，
 * 把 SSE 挂住。用户点击暂停后，夹具只回 run_end，验证缺少 closes 时前端仍会收口。
 *
 * 所以这里不用 `page.route` 一次性 fulfill 响应，而是自己起一个 HTTP 服务，
 * 用 `res.write()` 写完三帧后不 `res.end()`。
 *
 * ## 断言纪律
 *
 * [1] 是 [2] 的反向探针：同一套探针在**没点停止**时必须看见「处理中 / 思考中」
 * 且时钟在涨、判据为假。否则 [2] 的「不再转圈」很可能只是元素根本没渲染出来。
 * [2] 里「运行圆点消失」「不再有处理中」是**否定式**，必须配「思考块还在、
 * 47 字正文还在」这两条肯定式，防止把整块删掉比改对了更绿。
 *
 * 运行：先 npm run build，再 node scripts/verify-stop-seal-ui.mjs
 */
import fs from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = process.env.CLAB_WEB_DIR || join(ROOT, 'dist');
const SESSION_ID = 's1';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

const AGENTS = [
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy',
    color: '#0EC8A9', description: '通用编码与自动化助手', capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.4.1' },
    permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] },
  },
];
const MODELS = [{ modelId: 'stub-model', name: 'Stub Model', description: '' }];
const SESSIONS = [
  {
    id: SESSION_ID, title: '停止收尾验证', agent_id: 'workbuddy', model: 'stub-model',
    kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString(),
  },
];
/** 与线上 Codex 适配器在 turn.started 时造的 47 字占位思考块同形 */
const THINK_TEXT = '思考中：首事件已到（turn.started），正文未到。Codex 在整段完成后才返回正文。';

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, name, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? `  [${extra}]` : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? `  [${extra}]` : ''}`);
  }
}

let stopCalls = 0;
let chatConnections = 0;
let chatAborts = 0;
const chatResponses = new Set();
let pausedReplies = [];
const pageErrors = [];

const server = createServer(async (req, res) => {
  const p = decodeURIComponent((req.url || '/').split('?')[0]);
  const json = o => {
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify(o));
  };

  if (p.startsWith('/api/')) {
    if (p === '/api/chat' && req.method === 'POST') {
      // 必须把请求体读完，否则某些 Node 版本会在响应写出后提前关连接
      for await (const _ of req) { /* drain */ }
      const started = Date.now() - 144_000;
      const frames = [
        { type: 'run_start', seq: 1, runId: 'r-stop-1', sessionId: SESSION_ID, messageId: 'm2', agentId: 'workbuddy', model: 'stub-model' },
        {
          type: 'block_open', seq: 2, runId: 'r-stop-1',
          block: { id: 'b1', type: 'thinking', text: '', state: 'streaming', format: 'raw', startedAt: started },
        },
        { type: 'block_delta', seq: 3, runId: 'r-stop-1', blockId: 'b1', delta: THINK_TEXT },
      ];
      chatConnections++;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
      chatResponses.add(res);
      res.on('close', () => { chatAborts++; chatResponses.delete(res); });
      // 刻意不 res.end()：没有 block_close，也没有 run_end
      return;
    }
    if (/\/api\/runs\/[^/]+\/stop$/.test(p)) {
      stopCalls++;
      return json({ ok: true });
    }
    if (p === '/api/runs/r-stop-1/pause') {
      stopCalls++;
      const completedAt = Date.now();
      SESSIONS[0].paused_message_id = 'm1';
      pausedReplies = [
        { id: 'm1', role: 'user', content: '继续', created_at: new Date(completedAt - 144_000).toISOString() },
        { id: 'm2', role: 'assistant', content: '', author_agent_id: 'workbuddy', created_at: new Date(completedAt).toISOString(),
          blocks: [{ id: 'b1', type: 'thinking', text: THINK_TEXT, state: 'interrupted', format: 'raw',
            startedAt: completedAt - 144_000, endedAt: completedAt }] },
      ];
      for (const response of chatResponses) {
        response.end('data: ' + JSON.stringify({ type: 'run_end', runId: 'r-stop-1', seq: 4,
          status: 'aborted', pausedMessageId: 'm1' }) + '\n\n');
      }
      return json({ ok: true });
    }
    if (p === '/api/runs/active') return json({ runs: [] });
    if (p === '/api/agents/probe') return json({ agents: AGENTS });
    if (/\/api\/agents(\?|$)/.test(p)) return json({ agents: AGENTS });
    if (/\/api\/models/.test(p)) return json({ models: MODELS });
    if (p === '/api/agents/workbuddy/models') return json({ models: MODELS, defaultModel: MODELS[0].modelId });
    if (p === `/api/sessions/${SESSION_ID}/forwards`) return json({ forwards: [] });
    if (/\/api\/sessions\/[^/]+$/.test(p)) {
      return json({ session: SESSIONS[0], messages: [{ id: 'fixture-history', role: 'assistant',
        content: '夹具会话已打开。', author_agent_id: 'workbuddy', created_at: SESSIONS[0].created_at }, ...pausedReplies] });
    }
    if (/\/api\/sessions/.test(p)) return json({ sessions: SESSIONS });
    if (p === '/api/permission-response') return json({ ok: true });
    return json({});
  }

  try {
    let file = join(DIST, p === '/' ? '/index.html' : p);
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

/** 系统 Chrome 优先；没有就取 ms-playwright 里最新的 chromium */
function resolveChrome() {
  const system = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (fs.existsSync(system)) return system;
  const root = join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  const dirs = fs.existsSync(root)
    ? fs.readdirSync(root).filter(d => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    : [];
  for (const d of dirs) {
    const exe = join(root, d, 'chrome-win64', 'chrome.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

/**
 * 2026-11-22：单聊过程回合整轮交给 ProcessFlow，旧的 `details.tc-thinking`
 * 摘要条不再渲染。同一组判据改钉新的过程流锚点：
 *   · 整轮时钟 `[data-flow-clock]` —— 停止前逐秒涨，停止后定格；
 *   · 状态数据 `[data-flow]@data-flow-pill` —— 停止前的「正在转」（不再画胶囊）；
 *   · 思考行的 `.pf-think-note` —— 肯定式，防止停止把正文一起删掉。
 */
const FLOW_PROBE = `(() => {
  const flow = document.querySelector('[data-flow]');
  const row = document.querySelector('[data-flow-row-kind="thinking"]');
  if (!flow || !row) return [];
  const clockEl = flow.querySelector('[data-flow-clock]');
  const pill = flow.getAttribute('data-flow-pill') || '';
  return [{
    clock: clockEl ? String(clockEl.textContent || '').trim() : '',
    pill,
    text: [clockEl?.textContent, pill].filter(Boolean).join(' · ').trim(),
    live: flow.getAttribute('data-flow-state') === 'running',
    runningRow: row.getAttribute('data-flow-row-state') === 'running',
    bodyLen: String(row.querySelector('.pf-think-note t-chat-md-content')?.shadowRoot?.querySelector('p')?.textContent || '').trim().length,
  }];
})()`;

/** TDesign chat sender 是 open shadow DOM，停止/发送态都在影子里 */
const SENDER_PROBE = `(() => {
  const host = document.querySelector('t-chat-sender');
  const sr = host && host.shadowRoot ? host.shadowRoot : null;
  const pool = sr ? [...sr.querySelectorAll('button, [class*="button"], [role="button"]')] : [];
  const cls = pool.map(e => String(e.className && e.className.baseVal !== undefined ? e.className.baseVal : e.className || ''));
  return { hasShadow: !!sr, buttons: pool.length, hasStopEl: cls.some(c => /stop/i.test(c)) || (sr ? [...sr.querySelectorAll('*')].some(e => /stop/i.test(String(e.className && e.className.baseVal !== undefined ? e.className.baseVal : e.className || ''))) : false) };
})()`;

/** 「已经收干净」的复合判据；[1] 反向探针与 [2] 正样本共用同一个函数 */
async function sealedState(page, sampleGapMs = 2300) {
  const first = (await page.evaluate(FLOW_PROBE))[0];
  if (!first) return { present: false, spinnerGone: false, noLiveLabel: false, clockStopped: false, text: '', bodyLen: 0 };
  await page.waitForTimeout(sampleGapMs);
  const again = (await page.evaluate(FLOW_PROBE))[0];
  return {
    present: true,
    // spinner 在新形态里 = 运行态整轮 + 运行态步骤行；两者都要收
    spinnerGone: !first.live && !first.runningRow,
    noLiveLabel: !/thinking|processing|思考中|处理中/.test(first.text),
    clockStopped: !!again && first.clock === again.clock,
    text: first.text,
    bodyLen: first.bodyLen,
  };
}

const exe = resolveChrome();
console.log('\n停止收尾 · 浏览器层（真点停止键，SSE 挂起不发 closes）');

if (!fs.existsSync(join(DIST, 'index.html'))) {
  console.log('  ⚠️ 没有 dist/index.html —— 先跑 npm run build');
  process.exit(1);
}
if (!exe) {
  ok(false, '找到可用的 Chrome/Chromium');
  server.close();
  process.exit(1);
}

const browser = await chromium.launch({ executablePath: exe, headless: true });
async function newStage() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => pageErrors.push(String(e)));
  await page.goto(`${base}/chat/${SESSION_ID}`, { waitUntil: 'domcontentloaded' });
  try {
    await page.locator('#msg-fixture-history').getByText('夹具会话已打开。', { exact: true }).waitFor({ timeout: 10000 });
  } catch (error) {
    console.error('页面未进入会话:', page.url(), (await page.locator('body').innerText()).slice(0, 450), pageErrors);
    await browser.close();
    server.close();
    throw error;
  }
  return { ctx, page };
}

async function startTurn(page) {
  const textarea = page.locator('t-chat-sender textarea');
  try {
    await textarea.fill('继续');
    await textarea.press('Enter');
  } catch (error) {
    console.error('测试输入框未就绪:', page.url(), (await page.locator('body').textContent()).slice(0, 2400), pageErrors);
    await browser.close();
    server.close();
    throw error;
  }
  const summary = page.locator('[data-flow-pill="thinking"] [data-flow-summary][aria-expanded="false"]');
  await summary.getByText('正在思考').waitFor({ timeout: 15000 });
  await summary.click();
  const f = (await page.evaluate(FLOW_PROBE))[0];
  return !!(f?.live && f.runningRow && f.pill === 'thinking' && f.clock);
}

// ── [1] 反向探针：没点停止时，探针必须看得见「正在转」 ─────────────────
console.log('\n[1] 反向探针（不点停止，判据必须为假）');
{
  const { ctx, page } = await newStage();
  const started = await startTurn(page);
  ok(started, '[1] 正在思考的摘要可展开，步骤与计时可见');
  const probe = await sealedState(page);
  console.log(`      现场摘要条：${probe.text || '(没抓到)'}  body=${probe.bodyLen}`);
  ok(probe.present, '[1] 思考块确实在页面上（肯定式前提）');
  ok(probe.noLiveLabel === false, '[1] 反向探针：未停止时「流式文案已消失」判据为假');
  ok(probe.clockStopped === false, '[1] 反向探针：未停止时秒数确实还在涨');
  ok(probe.spinnerGone === false, '[1] 反向探针：未停止时 spinner 确实在（选择器没瞎）');
  await ctx.close();
}

// ── [2] 正样本：亲手点停止，spinner 与秒表都要收 ─────────────────────────
console.log('\n[2] 用户点停止后的收口');
{
  const { ctx, page } = await newStage();
  const started = await startTurn(page);
  ok(started, '[2] 停止前确实在转（与 [1] 同一个探针）', started ? '已见思考中' : '没渲染出来');

  const pause = page.getByRole('button', { name: '暂停任务', exact: true });
  await pause.waitFor();
  ok(true, '[2] 输入框已进入可暂停状态');

  const stopBefore = stopCalls;
  await pause.click();
  await page.getByRole('button', { name: '继续任务', exact: true }).waitFor();
  await page.waitForTimeout(400);
  // 过程流在回合结束后会把思考正文折起来（旧 details 是 DOM 里仍在、只是
  // 视觉收起；新 pf-think-note 是展开才渲染）。展开同一行再取样，才能守住
  // 「数据没被停止抹掉」这条肯定式，而不是把折叠误判成丢数据。
  const summary = page.locator('[data-flow-summary][aria-expanded="false"]').first();
  if (await summary.count()) await summary.click();
  const thinkHead = page.locator('[data-flow-row-kind="thinking"] .pf-step-head[data-clickable="1"]');
  if (await thinkHead.count()) await thinkHead.first().click();
  await page.waitForTimeout(200);
  const sealed = await sealedState(page);
  console.log(`      停止后摘要条：${sealed.text || '(没抓到)'}  body=${sealed.bodyLen}`);
  ok(sealed.present, '[2] 思考块仍在（否定式断言的前提：不是整块被删掉）');
  ok(sealed.bodyLen >= 40, '[2] 47 字思考正文仍可见（肯定式）', `${sealed.bodyLen} 字`);
  ok(sealed.spinnerGone, '[2] spinner 不再出现');
  ok(sealed.noLiveLabel, '[2] 不再显示「处理中 / 思考中」', sealed.text);
  ok(sealed.clockStopped, '[2] 秒表停住（跨过两次计时刷新后文本不变）');
  ok(stopCalls === stopBefore + 1, '[2] 停止请求真的发到了服务端', `${stopBefore}→${stopCalls}`);
  const sender = await page.evaluate(SENDER_PROBE);
  ok(sender.hasShadow && !sender.hasStopEl, '[2] 发送键已恢复（停止链路生效）');
  await ctx.close();
}

// ── [3] 源码契约：四段绳不许被拆回去 ─────────────────────────────────────
console.log('\n[3] 源码契约');
{
  const chat = fs.readFileSync(join(ROOT, 'src/hooks/useChat.ts'), 'utf8');
  // A227：停止序列收进 stopActiveTurn（停止按钮与「打断并追加」共用），
  // 契约跟着结构走：handleStop 必须委托它，而它必须掐流后立刻调第四段绳——
  // 顺序契约不放宽（掐了流不收口 = spinner 永转，这正是本闸门要守的事）。
  const stopSeg = chat.slice(chat.indexOf('const stopActiveTurn'), chat.indexOf('const handleStop'));
  ok(/turn\.controller\.abort\(\)[\s\S]{0,200}turn\.seal\?\.\(\)/.test(stopSeg), '[3] handleStop 掐流后立刻调第四段绳（经 stopActiveTurn）');
  ok(/const handleStop[\s\S]{0,400}stopActiveTurn\(currentSessionId\)/.test(chat), '[3] 停止按钮与打断追加共用同一停止序列（不许分叉）');
  const finSeg = chat.slice(chat.lastIndexOf('} finally {'));
  ok(/sealOpenBlocks\(blocks\)[\s\S]{0,240}flushNow\(\)/.test(finSeg), '[3] finally 先收口再 flush（覆盖报错/断流出口）');
  ok(/turn\.seal = \(\) =>/.test(chat), '[3] 每轮句柄持有自己的收口函数（不借全局单值）');

  const shared = fs.readFileSync(join(ROOT, 'shared/blocks.ts'), 'utf8');
  ok(/export function sealOpenBlocks/.test(shared), '[3] 收口逻辑是 shared 纯函数（前后端同源）');

  // 无可用流时也经过统一的 projector.finish，先关闭步骤再发 run_end。
  const idx = fs.readFileSync(join(ROOT, 'server/routes/chat.ts'), 'utf8');
  const direct = idx.slice(idx.indexOf('const events = registry.stream'), idx.indexOf('followups.finish('));
  ok(/if \(events\) yield\* events;\s*else \{[^]*?yield \{ type: 'error'/.test(direct), '[3] 单聊无可用流时送出错误事件');
  ok(/const \{ closes, end \} = projector\.finish\([^]*?writeEvents\(closes\);[^]*?writeEvent\(end\.type === 'run_end'/.test(direct),
    '[3] 单聊统一发送 closes 和 run_end');

  const runner = fs.readFileSync(join(ROOT, 'server/turn-runner.ts'), 'utf8');
  const group = runner.slice(runner.indexOf('if (!stream)'));
  ok(/if \(!stream\) \{[^]*?emit\(projector\.push\(\{ type: 'error'[^]*?\}\s*else \{/.test(group),
    '[3] 群聊无可用流时送出错误事件');
  ok(/const \{ closes, end \} = projector\.finish\([^]*?emit\(\[\.\.\.closes, end\.type === 'run_end'/.test(group),
    '[3] 群聊统一发送 closes 和 run_end');
}

ok(chatConnections >= 2, '夹具确实建立过两条挂起的 SSE', String(chatConnections));
ok(chatAborts >= 2, '两条 SSE 都由客户端掐断（模拟停止/关页）', String(chatAborts));
ok(pageErrors.length === 0, '页面没有运行期异常', pageErrors.slice(0, 2).join(' | '));

await browser.close();
server.close();

console.log(`\n${pass}/${pass + fail} 通过`);
if (fail > 0) {
  console.log(`失败：${failures.join(' | ')}`);
  process.exit(1);
}
