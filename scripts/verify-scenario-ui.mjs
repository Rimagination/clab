// Verifies composer focus, independent image generation and live permission feedback.
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = process.env.CLAB_WEB_DIR || join(ROOT, 'dist');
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

// P4-5：能力矩阵随 /api/agents 一起下发。夹具必须带上它，
// 否则前端拿不到 permissionSupport，权限差异提示永远不出现（会假绿）。
const AGENTS = [
  { id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy', color: '#0EC8A9', description: '通用助手', capabilities: ['chat', 'code', 'tools'], status: { availability: 'ready', version: '2.4.1' }, permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] } },
  { id: 'opencode', name: 'OpenCode', vendor: 'SST', kind: 'cli', icon: 'opencode', color: '#085041', description: '终端编码 Agent', capabilities: ['chat', 'code', 'tools'], status: { availability: 'ready', version: '2.0.25' }, permissionSupport: { enforced: ['default'], limitation: 'opencode 没有只读或沙箱参数，无法强制只读' } },
  { id: 'hermes', name: 'Hermes', kind: 'acp', icon: 'hermes', color: '#5F5E5A', description: 'ACP Agent', capabilities: ['chat', 'code', 'tools', 'image'], status: { availability: 'ready', version: '0.21.6' }, permissionSupport: { enforced: ['default'], limitation: 'ACP 只有交互式审批，没有只读模式' } },
];
const MODELS = [{ modelId: 'zai/glm-4.7', name: 'GLM-4.7', description: '默认' }];

// One existing direct conversation with no messages.
const SESSIONS = [
  { id: 'new1', title: '新对话', agent_id: 'workbuddy', model: 'zai/glm-4.7', kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString() },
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
const preview = process.env.CLAB_WEB_PREVIEW_URL;
if (!preview) await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = preview || `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });

await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (url.includes('/api/chat')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
  if (url.includes('/api/permission-response')) return json({ ok: true });
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: MODELS });
  if (/\/api\/sessions\/[^/]+$/.test(url)) return json({ session: SESSIONS[0], messages: [] });
  if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
  return json({});
});

const page = await ctx.newPage();
const errors = [];
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));

async function shot(name) {
  await page.screenshot({ path: join(OUT, `${name}.png`) });
  console.log(`  · 截图 ${name}.png`);
}

await page.goto(base + '/chat/new1', { waitUntil: 'domcontentloaded' });
const editor = page.locator('t-chat-sender textarea');
const imageHint = page.locator('[data-media-route="image"]');
const permission = page.locator('[data-permission-mode-select] input').first();
const agent = page.locator('[data-draft-agent]');
await editor.waitFor();
await page.waitForFunction(() => document.activeElement?.matches('t-chat-sender'));
ok(await editor.evaluate(el => el.getRootNode().activeElement === el), 'Composer is focused on entry');
ok((await page.locator('[data-draft-scenario],[data-session-scenario],[data-process-panel]').count()) === 0, 'The composer has no scenario picker or empty process panel');
await page.keyboard.type('hello');
ok((await editor.inputValue()) === 'hello', 'Typing works without opening a menu');

await permission.hover();
await page.locator('.t-tooltip').filter({ hasText: '使用客户端默认的审批策略' }).waitFor();
await permission.click();
await page.locator('.permission-select-popup').getByText('完全访问', { exact: true }).click();
const modeTip = page.locator('.t-tooltip').filter({ hasText: '自动批准本轮允许的操作' });
await modeTip.waitFor({ state: 'visible', timeout: 2000 });
await page.waitForTimeout(3000);
ok(!await modeTip.isVisible() && await permission.inputValue() === '完全访问',
  'The full access tooltip closes within three seconds without another click');
await permission.click();
await page.locator('.permission-select-popup').getByText('只读', { exact: true }).click();
await editor.press('Home');
await page.keyboard.insertText('/生图 ');
await imageHint.waitFor();
ok((await imageHint.innerText()).includes('只读'), 'Image generation respects the selected permission');
await shot('composer-image');
await editor.press('Shift+Home');
await editor.press('Backspace');
await imageHint.waitFor({ state: 'hidden' });
await permission.waitFor();
ok(await permission.inputValue() === '只读', 'Leaving image generation restores the chosen permission');
ok((await agent.innerText()).includes('WorkBuddy'), 'Switching the composer preserves the selected Agent');
ok((await page.locator('[data-permission-gap]').count()) === 0, 'WorkBuddy can enforce read-only');

await agent.click();
await page.locator('button[data-agent="opencode"]').click();
const gap = page.locator('[data-permission-gap="live-permission-gap"]');
await gap.waitFor();
const gapText = await gap.innerText();
ok(gapText.includes('只读'), 'Changing to OpenCode shows the read-only limitation');
const box = await gap.boundingBox();
ok(!!box && box.y >= 0 && box.y + box.height <= page.viewportSize().height, 'The permission notice is visible above the composer');
await shot('composer-permission-gap');
await agent.click();
await page.locator('button[data-agent="workbuddy"]').click();
await gap.waitFor({ state: 'hidden' });
ok((await editor.inputValue()) === 'hello', 'Draft text survives Agent and composer changes');
ok(errors.length === 0, 'No browser errors', errors.slice(0, 3).join(' | ').slice(0, 200));

await browser.close();
if (!preview) server.close();

if (failures.length > 0) {
  console.error(`\n✗ 输入框 UI 断言：${checks.total - failures.length}/${checks.total} 通过，${failures.length} 条失败`);
  process.exit(1);
}
console.log(`\n输入框 UI 断言：${checks.total}/${checks.total} 通过`);
