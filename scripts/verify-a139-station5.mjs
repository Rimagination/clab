/**
 * A139 验证：逐页第 5 站 —— 群聊创建（独立项目页已并入会话筛选，相关断言随之移除）。
 *
 * 守的口径：群聊弹窗「完成」禁用时说明原因、搜出空时给清除搜索出口，
 * 外加「改完别把原来对的东西弄坏」。
 *
 * 运行：node scripts/verify-a139-station5.mjs [--probe-old]（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'a139');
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

const mkAgent = (id, name, availability) => ({
  id, name, vendor: 'v', kind: 'sdk', icon: 'workbuddy',
  color: '#0EC8A9', description: 'x', capabilities: ['chat'],
  status: { availability, version: '1' },
});

const AGENTS = [
  mkAgent('a1', 'WorkBuddy', 'ready'),
  { ...mkAgent('a2', 'Hermes', 'ready'), diagnostic: { class: 'ok', source: 'canary' } },
  mkAgent('a3', 'Gemini', 'needs-auth'),
  { ...mkAgent('a4', 'Claude API', 'needs-setup'), kind: 'http' },
  { ...mkAgent('a5', 'Cerebras Inference', 'ready'), kind: 'http', diagnostic: { class: 'auth_missing', source: 'runtime' } },
  { ...mkAgent('a6', 'Image', 'ready'), capabilities: ['image'] },
  { ...mkAgent('mimo-desktop', 'MiMo', 'ready'), status: { availability: 'ready', groupReady: false } },
  mkAgent('a7', 'Unreachable', 'unreachable'),
  mkAgent('a8', 'Missing', 'not-installed'),
];

/** 长到一定会在 1440 宽下被截断的路径 —— 复制功能的意义就建立在「看不全」上 */
const LONG_PATH = 'd:/work/demo/app/一个非常长的项目目录名用来测试路径是否会被截断';

const PROJECT = {
  id: 'p-a',
  path: LONG_PATH,
  name: 'clab',
  created_at: '2026-10-01T00:00:00.000Z',
  last_opened_at: '2026-10-25T10:00:00.000Z',
  sessionCount: 2,
  memory: { key: 'k', exists: true, coreTokens: 320, coreBudget: 800, skillCount: 3, skillTokens: 900 },
};

const now = Date.now();
const mkSession = (id, title, agentId, kind) => ({
  id, title, agent_id: agentId, model: 'm', kind,
  project_id: 'p-a', cwd: LONG_PATH,
  created_at: new Date(now - 60 * 60000).toISOString(),
});
// 一条群聊：用来验证「有群 + 搜出空」时清除搜索要出现
const SESSIONS = [
  mkSession('s-g1', '产品讨论群', null, 'group'),
  mkSession('s-a1', 'A 里的老会话', 'a1', 'chat'),
];

const server = createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  let file = join(DIST, url === '/' ? 'index.html' : url);
  let body;
  try { body = await readFile(file); }
  catch { file = join(DIST, 'index.html'); body = await readFile(file); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });

async function newPage({ agents = AGENTS, clipboardThrows = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  // 剪贴板打桩：记录实参，顺便让「复制失败」这条路可测
  await ctx.addInitScript(({ throws }) => {
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (t) => {
          if (throws) throw new Error('clipboard denied');
          window.__copied.push(t);
        },
      },
    });
    if (throws) document.execCommand = () => false;
  }, { throws: clipboardThrows });

  await ctx.route('**/api/**', async route => {
    const url = route.request().url();
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (/\/api\/agents(\/probe)?(\?|$)/.test(url)) return json({ agents });
    if (/\/api\/models/.test(url)) return json({ models: [{ modelId: 'm', name: 'Sonnet 4.5' }] });
    if (/\/api\/user-profile/.test(url)) return json({ nickname: '', avatar: '' });
    if (/\/api\/projects$/.test(url)) return json({ projects: [PROJECT] });
    if (/\/api\/projects\/[^/?]+\/tasks/.test(url)) return json({ tasks: [] });
    if (/\/api\/sessions\/[^/]+$/.test(url)) return json({ session: SESSIONS[0], messages: [] });
    if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
    return json({});
  });

  const page = await ctx.newPage();
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  return { ctx, page, errors };
}

/**
 * 反向探针：运行时把三处改动退回旧版。
 *
 * ⚠️ 必须用 MutationObserver 持续摘除，**不能只在调用时扫一遍**：
 * 「清除搜索」是输入关键词之后才条件渲染的，一次性扫描时它还不存在 ——
 * 第一版探针就因此漏掉两条断言（照旧全绿）。这正是本项目记过的假绿陷阱：
 * 探针没真把实现退回去，绿的证明力等于零。
 */
async function applyProbe(page) {
  if (!PROBE) return;
  await page.evaluate(() => {
    const revert = () => {
      document.querySelectorAll('[data-new-group-submit]').forEach(el => el.removeAttribute('title'));
      document.querySelectorAll('[data-new-group-dialog] p').forEach(el => {
        if (el.textContent.trim() === '至少 1 名才能发起群聊') el.remove();
      });
      document.querySelectorAll('[data-new-group-clear-search]')
        .forEach(el => el.remove());
    };
    revert();
    new MutationObserver(revert).observe(document.body, { childList: true, subtree: true });
  });
  console.log('  ⚠️ --probe-old：群聊改动已退回旧版，下面的断言应当变红\n');
}

async function openNewGroup(page) {
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  await page.locator('nav button[aria-label="会话"]').click();
  await page.waitForTimeout(500);
  await page.locator('[data-conversation-add]').click();
  await page.waitForTimeout(300);
  await page.locator('[data-start-group]').click();
  await page.waitForTimeout(500);
}

// ══════════ [1] 群聊弹窗：禁用态必须说明为什么 ══════════
console.log('\n[1] 发起群聊：未选成员时「完成」禁用，且说清原因');
{
  const { ctx, page, errors } = await newPage();
  await openNewGroup(page);
  await applyProbe(page);

  const submit = page.locator('[data-new-group-submit]');
  const disabled = await submit.evaluate(el => el.disabled);
  ok(disabled === true, '未选成员时「完成」是 disabled');

  const title = await submit.getAttribute('title');
  ok(!!title && /先勾选/.test(title), '禁用态带 title 说明原因', `title=${JSON.stringify(title)}`);

  // 界面侧的解释：不能只靠 hover
  const emptyText = await page.locator('[data-new-group-dialog]').innerText();
  ok(/从左侧勾选 AGENT/.test(emptyText), '右栏空态仍给出操作指令（没被改坏）');
  ok(/至少\s*1\s*名/.test(emptyText), '右栏空态说明了「不选会怎样」');

  await page.locator('[data-new-group-agent="a1"]').click();
  await page.waitForTimeout(300);
  const after = await submit.evaluate(el => ({ disabled: el.disabled, title: el.getAttribute('title') }));
  ok(after.disabled === false, '勾 1 人后「完成」可用');
  ok(after.title === null, '可用后 title 不再挂提示（否则会误导成还有前置条件）');
  ok(errors.length === 0, '控制台无错误', errors.length ? JSON.stringify(errors.slice(0, 2)) : '');
  await ctx.close();
}

// ══════════ [2] 群聊弹窗：搜出空要有出口 ══════════
console.log('\n[2] 发起群聊：搜出空时给「清除搜索」，且只在搜出空时给');
{
  const { ctx, page } = await newPage();
  await openNewGroup(page);
  await applyProbe(page);

  ok(await page.locator('[data-new-group-clear-search]').count() === 0,
    '没搜索时不出现「清除搜索」（否定式）');

  await page.locator('[data-new-group-search]').fill('Claude API');
  await page.waitForTimeout(300);
  const text = await page.locator('[data-new-group-dialog]').innerText();
  ok(/没有匹配的 AGENT/.test(text), '搜出空时给出空态文案');

  const clear = page.locator('[data-new-group-clear-search]');
  ok(await clear.count() >= 1, '搜出空时出现「清除搜索」', `count=${await clear.count()}`);

  if (await clear.count() > 0) {
    await clear.first().click();
    await page.waitForTimeout(300);
    const kw = await page.locator('[data-new-group-search]').inputValue();
    ok(kw === '', '点「清除搜索」后搜索框清空', `value=${JSON.stringify(kw)}`);
    ok(await page.locator('[data-new-group-agent]').count() > 0,
      '清除后成员列表恢复（证明列表真的回来了，不是只清了个字符串）');
  }
  await ctx.close();
}

// ══════════ [3] 原来就对的东西，别改坏 ══════════
console.log('\n[3] 回归：这一站本来就达标的部分');
{
  const { ctx, page } = await newPage();
  await openNewGroup(page);
  const dialog = await page.locator('[data-new-group-dialog]').boundingBox();
  // C-1（ui-review 24/25 号图）：880×600 收至 min(720, 100vw-48) × min(600, 100vh-48)。
  // 本闸门视口 1440×900 → 实测 720×600。
  ok(Math.round(dialog.width) === 720 && Math.round(dialog.height) === 600,
    '弹窗尺寸仍是 720×600（C-1 收窄后；没被后续改动带跑）', `${Math.round(dialog.width)}x${Math.round(dialog.height)}`);

  const rowH = await page.locator('[data-new-group-agent]').first().evaluate(el => el.getBoundingClientRect().height);
  ok(rowH >= 44, '成员行仍是整行可点（≥44px）', `${rowH}px`);

  const rows = await page.locator('[data-new-group-agent]').evaluateAll(els => els.map(el => el.dataset.newGroupAgent));
  ok(rows.join() === 'a2,a1', '仅列出支持群聊的可用和已验证成员', rows.join());
  ok(await page.getByRole('button', { name: /^AGENT\s*2$/ }).count() === 1, '人数只统计可选成员');

  const submitBox = await page.locator('[data-new-group-submit]').boundingBox();
  ok(submitBox && submitBox.y + submitBox.height <= 900, '底部操作区仍完整可见');
  await ctx.close();
}

console.log('\n[4] 名册刷新与暂无可选成员');
{
  const agents = [...AGENTS];
  const { ctx, page } = await newPage({ agents });
  await openNewGroup(page);
  const dialog = page.locator('[data-new-group-dialog]');
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('clab:agent-runtime-settled')));
  await dialog.locator('[data-new-group-agent="a1"]').click();
  await dialog.locator('[data-new-group-agent="a2"]').click();
  await dialog.locator('[data-new-group-search]').fill('Hermes');
  ok(await dialog.locator('[data-new-group-selected]').count() === 2, '搜索不改变已选成员');
  agents[0] = mkAgent('a1', 'WorkBuddy', 'needs-auth');
  await refresh();
  await dialog.locator('[data-new-group-selected="a1"]').waitFor({ state: 'detached' });
  ok(await dialog.locator('[data-group-reply-owner]').getByText('Hermes').isVisible(), '失效的协调人退出已选名单，其余成员保留');
  await dialog.locator('[data-new-group-search]').fill('');
  await page.setViewportSize({ width: 900, height: 700 });
  agents[1] = mkAgent('a2', 'Hermes', 'needs-setup');
  await refresh();
  await dialog.getByText('暂无可加入群聊的 Agent').waitFor();
  ok(await dialog.locator('[data-new-group-submit]').isDisabled() && await dialog.locator('[data-new-group-selected]').count() === 0,
    '最后一名成员失效后不能建群');
  ok(await dialog.getByRole('button', { name: '打开通讯录' }).isVisible() &&
    await dialog.getByRole('button', { name: '打开设置' }).isVisible(), '空名单引导前往通讯录或设置');
  await dialog.locator('[data-existing-groups-toggle]').click();
  ok(await dialog.locator('[data-existing-group="s-g1"]').isVisible(), '没有可选成员也能查看已有群');
  agents[0] = AGENTS[0];
  await refresh();
  await dialog.locator('[data-new-group-agent="a1"]').waitFor();
  ok(await dialog.locator('[data-new-group-submit]').isDisabled(), '恢复可用后重新列出，不自动勾选');
  agents[0] = mkAgent('a1', 'WorkBuddy', 'needs-auth');
  await refresh();
  await dialog.getByRole('button', { name: '打开通讯录' }).click();
  await page.waitForURL(base + '/contacts');
  ok(!await dialog.isVisible(), '可从空名单直接打开通讯录');
  await page.setViewportSize({ width: 1440, height: 900 });
  await openNewGroup(page);
  await dialog.getByRole('button', { name: '打开设置' }).click();
  await page.waitForURL(base + '/settings?section=providers&sources=1');
  ok(!await dialog.isVisible(), '可从空名单直接打开模型服务设置');
  await ctx.close();
}

console.log('\n[5] 源码契约');
{
  const { readFile: rf } = await import('node:fs/promises');
  const group = await rf(join(ROOT, 'src/components/NewGroupDialog.tsx'), 'utf8');

  // C 系 i18n：title 文案进 zh/en 键表（newGroup.submitHint），同源条件不变
  ok(/selected\.length === 0 \? t\('newGroup\.submitHint'\)/.test(group), '禁用态 title 与条件同源');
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
