/**
 * 会话滚动：鼠标停在表格、轮次刻度上能滚动会话，输出期间上滑不会被拉回底部。
 * 跑在构建后的真实界面里，接口全部由夹具应答。先执行 npm run build。
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const DIST = join(import.meta.dirname, '..', 'dist');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
let failed = 0;
const ok = (cond, label, detail = '') => { if (!cond) failed++; console.log(`  ${cond ? '✓' : '✗'} ${label}${detail === '' ? '' : ` — ${detail}`}`); };

// 数字列会自动画成图表，这里只用文字。
const table = rows => ['| 名称 | 说明 |', '| --- | --- |', ...Array.from({ length: rows }, (_, i) => `| 第 ${i} 行 | 文字说明 |`)].join('\n');
const filler = Array.from({ length: 12 }, (_, i) => `第 ${i} 段正文。`).join('\n\n');
const created_at = new Date().toISOString();
const agents = [{ id: 'codex', name: 'Codex', kind: 'cli', capabilities: ['chat'], status: { availability: 'ready', version: '1' }, permissionSupport: { enforced: ['default'] } }];
const session = { id: 's1', title: '滚动', agent_id: 'codex', kind: 'direct', created_at };
const messages = Array.from({ length: 6 }, (_, i) => [
  { id: `u${i}`, session_id: 's1', role: 'user', content: `问题 ${i}`, created_at },
  { id: `a${i}`, session_id: 's1', role: 'assistant', agent_id: 'codex', content: `${filler}\n\n${table(i === 4 ? 60 : 3)}\n\n${filler}`, created_at },
]).flat();

const server = createServer(async (req, res) => {
  let file = join(DIST, decodeURIComponent(req.url.split('?')[0]));
  let body;
  try { body = await readFile(file); } catch { file = join(DIST, 'index.html'); body = await readFile(file); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' }).end(body);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route('**/api/**', route => {
    const url = route.request().url();
    const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (/\/api\/agents(\/probe)?(\?|$)/.test(url)) return json({ agents });
    if (/\/api\/sessions\/s1(\?|$)/.test(url)) return json({ session, messages });
    if (/\/api\/sessions(\?|$)/.test(url)) return json({ sessions: [session] });
    return json({});
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/chat/s1`, { waitUntil: 'networkidle' });
  await page.locator('[data-chat-scroll] .tc-answer-table-scroll').first().waitFor({ state: 'attached' });
  await page.waitForTimeout(600);

  const chat = page.locator('[data-chat-scroll]');
  const top = () => chat.evaluate(node => node.scrollTop);
  const gap = () => chat.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
  const wheel = async delta => { await page.mouse.wheel(0, delta); await page.waitForTimeout(350); };
  /** 把鼠标移到元素可见部分的中央 */
  const hover = async locator => {
    const box = await locator.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 150));
    await page.waitForTimeout(500);
  };
  const over = async (locator, delta) => {
    await locator.evaluate(node => node.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await hover(locator);
    const before = await top();
    await wheel(delta);
    return Math.round(await top() - before);
  };

  const long = page.locator('[data-chat-scroll] [data-table-rows="60"]');
  await long.locator('[data-answer-table-fold]').click();
  const short = page.locator('[data-chat-scroll] [data-table-rows="3"] .tc-answer-table-scroll').last();
  let moved = await over(short, -200);
  ok(moved < -50, '鼠标停在短表格上，会话能滚动', moved);

  const longTable = long.locator('.tc-answer-table-scroll');
  ok(await longTable.evaluate(node => node.scrollHeight > node.clientHeight + 200), '夹具里的长表格可以滚动');
  moved = await over(longTable, 100);
  ok(moved === 0 && await longTable.evaluate(node => node.scrollTop) > 0, '长表格没滚到头时，先滚表格', moved);
  await longTable.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await page.waitForTimeout(800);
  moved = await over(longTable, 200);
  ok(moved > 50, '长表格滚到底后，会话接着滚', moved);

  const rail = page.locator('.tc-turn-rail-track');
  ok(await rail.count() === 1, '显示轮次刻度');
  await hover(rail);
  let before = await top();
  await wheel(-200);
  ok(await top() - before < -50, '鼠标停在轮次刻度上，会话能滚动', Math.round(await top() - before));

  // 输出期间：正文持续增高
  const box = await chat.boundingBox();
  await page.mouse.move(box.x + 30, box.y + 100);
  await chat.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    const tail = document.createElement('div');
    document.querySelector('[data-msg-list]').append(tail);
    let height = 0;
    window.growing = setInterval(() => { tail.style.height = `${height += 12}px`; }, 40);
  });
  await page.waitForTimeout(500);
  ok(await gap() < 2, '输出期间跟随最新内容', await gap());
  before = await top();
  await wheel(-30);
  await page.waitForTimeout(500);
  const held = await top();
  ok(held < before + 60 && await gap() > 60, '输出期间小幅上滑后停在原处', `距底 ${Math.round(await gap())}`);
  await page.waitForTimeout(400);
  ok(Math.abs(await top() - held) < 2, '后续内容不再拉回底部');
  await wheel(5000);
  await page.waitForTimeout(500);
  ok(await gap() < 2, '滚回底部后恢复跟随', await gap());
  await page.evaluate(() => clearInterval(window.growing));
} finally {
  await browser.close();
  server.close();
}
console.log(failed ? `会话滚动：${failed} 项失败` : '会话滚动：全部通过');
process.exit(failed ? 1 : 0);
