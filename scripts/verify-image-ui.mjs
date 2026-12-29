/**
 * 生图消息渲染验证（P4-4）。
 *
 * 复用 render-check.mjs 的手法：静态服务器托管 dist/ + Playwright 拦截 /api/**，
 * 无需真实后端、不打真实生图接口。
 *
 * 关键点：夹具里的图片消息是**从 DB 还原的形态**（只有 `images`，没有
 * contentBlocks）—— 这正是刷新后走的那条路径。所以这个用例真正验证的是
 * 「刷新后图片还在、且长得和刚生成时一样」，而不只是「刚生成时能显示」。
 *
 * 断言：
 *   [1] 两条生图消息都渲染出图片气泡
 *   [2] 能加载的图真的加载成功（naturalWidth > 0，不是裂图占位）
 *   [3] 图下的提示词/尺寸/模型说明可见
 *   [4] 加载失败的图走降级界面（提示「图像无法加载」），而不是留个裂图
 *   [5] 生图消息用专属头像（不是会话绑定 Agent 的头像）
 *   [6] 单次生图、失败保留原始输入
 *   [7] 设置页保存 API Key、模型和尺寸
 *   [7] 全程无控制台错误
 *
 * 运行：node scripts/verify-image-ui.mjs（需先 npm run build）
 */
import './lib/test-temp-root.cjs';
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

/** 1x1 透明 PNG —— 真实字节，浏览器会真的解码成功 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const AGENTS = [
  { id: 'qoder', name: 'Qoder', kind: 'cli', icon: 'qoder', color: '#25737c', description: 'Qoder', capabilities: ['chat', 'image', 'video'], status: { availability: 'ready' } },
  { id: 'hermes', name: 'Hermes', kind: 'acp', icon: 'hermes', color: '#5F5E5A', description: 'ACP Agent', capabilities: ['chat', 'image'], status: { availability: 'ready', version: '0.21.6' } },
  { id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy', color: '#0EC8A9', description: '通用助手', capabilities: ['chat', 'tools'], status: { availability: 'ready', version: '2.4.1' } },
];
const MODELS = [{ modelId: 'zai/glm-4.7', name: 'GLM-4.7', description: '默认' }];

const NOW = new Date().toISOString();

/** 普通会话里可以保留历史生图结果。 */
const SESSIONS = [
  {
    id: 'img1',
    title: '生图：一只戴墨镜的橘猫',
    agent_id: 'hermes',
    model: 'zai/glm-4.7',
    kind: 'direct',
    agent_ids: null,
    orchestration: null,
    cwd: null,
    scenario_id: null,
    system_prompt: null,
    created_at: NOW,
    updated_at: NOW,
  },
];

/**
 * 消息夹具：模拟从 DB 读回的形态。
 * 注意没有 contentBlocks —— 只有 images，即「刷新后」的路径。
 */
const MESSAGES = [
  {
    id: 'u1', session_id: 'img1', role: 'user', content: '一只戴墨镜的橘猫，扁平插画风格',
    model: null, author_agent_id: null, created_at: NOW, tool_calls: null, images: null,
  },
  {
    id: 'a1', session_id: 'img1', role: 'assistant', content: '',
    model: 'cogview-3-flash', author_agent_id: 'hermes', created_at: NOW, tool_calls: null,
    images: [{
      url: '/api/images/ok.png',
      sourceUrl: 'https://example.com/original.png?Expires=1',
      prompt: '一只戴墨镜的橘猫，扁平插画风格',
      size: '1344x768',
      model: 'cogview-3-flash',
      provider: 'cogview',
      alt: '一只戴墨镜的橘猫',
    }],
  },
  {
    id: 'u2', session_id: 'img1', role: 'user', content: '再来一张不存在的\n\n[附件]\n' +
      '- /clab/chat-attachments/00000000000000000000000000000001.png\n' +
      '- /clab/chat-attachments/00000000000000000000000000000002.png',
    model: null, author_agent_id: null, created_at: NOW, tool_calls: null, images: null,
  },
  {
    id: 'a2', session_id: 'img1', role: 'assistant', content: '',
    model: 'cogview-3-flash', author_agent_id: 'hermes', created_at: NOW, tool_calls: null,
    images: [{
      url: '/api/images/missing.png',
      sourceUrl: 'https://example.com/gone.png',
      prompt: '这张图已经失效了',
      size: '1024x1024',
      model: 'cogview-3-flash',
      provider: 'cogview',
      alt: '失效的图',
    }],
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
const preview = process.env.CLAB_WEB_PREVIEW_URL;
if (!preview) await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = preview || `http://127.0.0.1:${server.address().port}`;
await mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });

let imageOutcome = 'missing-key';
let imagePrompt = '';
let textPrompt = '';
let imageSettings = {
  provider: '智谱 CogView', keySource: null, model: 'cogview-3-flash', size: '1024x1024',
};
let settingsRequest;
let loginChecks = 0;

await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const pathname = new URL(url).pathname;
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });

  // 图片：一张真图、一张 404（用来验证降级界面）
  if (url.includes('/api/images/ok.png') || /^\/api\/chat\/attachment-image\/[a-f0-9]{32}\.png$/.test(pathname)) {
    return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  }
  if (url.includes('/api/images/missing.png')) {
    return route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
  }

  if (pathname === '/api/shared-providers') return json({ providers: [], bindings: {} });
  if (pathname === '/api/agent-credentials') return json({ credentials: [] });
  if (pathname === '/api/check-login') {
    loginChecks++;
    return json({ isLoggedIn: false, method: 'none' });
  }
  if (pathname === '/api/image/settings') {
    if (route.request().method() === 'PUT') {
      settingsRequest = route.request().postDataJSON();
      imageSettings = { ...imageSettings, keySource: 'settings', model: settingsRequest.model, size: settingsRequest.size };
    }
    return json(imageSettings);
  }
  if (pathname === '/api/image') {
    imagePrompt = route.request().postDataJSON().prompt;
    if (imageOutcome === 'missing-key') {
      return route.fulfill({ status: 400, contentType: 'application/json',
        body: JSON.stringify({ error: '未配置智谱 API Key。请在 Clab「设置 → Agent 账号 → 智谱图像生成」中配置。' }) });
    }
    const events = [{ type: 'init', sessionId: 'img1', assistantMessageId: 'image-' + imageOutcome, model: imageSettings.model }];
    if (imageOutcome === 'failed') events.push({ type: 'error', message: '生图服务不可达' });
    else events.push({ type: 'image', images: [{ url: '/api/images/ok.png', model: imageSettings.model }] }, { type: 'done' });
    return route.fulfill({ status: 200, contentType: 'text/event-stream',
      body: events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') });
  }
  if (pathname === '/api/chat') {
    textPrompt = route.request().postDataJSON().message;
    return route.fulfill({ status: 503, contentType: 'application/json',
      body: JSON.stringify({ error: '会话暂时不可用' }) });
  }
  if (url.includes('/api/permission-response')) return json({ ok: true });
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/agents\/[^/]+\/models$/.test(pathname)) return json({ models: MODELS, selectable: true, defaultModel: MODELS[0].modelId });
  if (/\/api\/models/.test(url)) return json({ models: MODELS });
  if (pathname === '/api/sessions/img1') return json({ session: SESSIONS[0], messages: MESSAGES });
  if (pathname === '/api/sessions') return json({ sessions: SESSIONS });
  if (pathname.endsWith('/forwards')) return json({ forwards: [] });
  if (pathname === '/api/runs/active') return json({ runs: [], researchSessionIds: [] });
  return json({});
});

const page = await ctx.newPage();
page.setDefaultTimeout(8000);
/**
 * 记录控制台错误。
 *
 * 带上 location().url 而不是只留文本：夹具里那张失效图**必然**产生一条
 * 404 控制台错误（这正是我们要验证的降级路径）。只有能按 URL 把这条
 * 预期噪音挑出来，「无控制台错误」才是一条有意义的断言 —— 否则要么
 * 放过真错误，要么因为预期噪音而永远失败。
 */
const errors = [];
page.on('console', m => {
  if (m.type() === 'error') errors.push({ text: m.text(), url: m.location()?.url || '' });
});
page.on('pageerror', e => errors.push({ text: String(e), url: '' }));

async function shot(name) {
  await page.screenshot({ path: join(OUT, `${name}.png`) });
  console.log(`  · 截图 ${name}.png`);
}

await page.goto(base + '/chat/img1', { waitUntil: 'networkidle' });
await page.getByText('图像无法加载', { exact: false }).waitFor();

console.log('\n[1] 生图气泡渲染');
const bubbles = await page.locator('[data-image-bubble]').count();
ok(bubbles === 2, '渲染出 2 个图片气泡', `count=${bubbles}`);

console.log('\n[2] 可用的图真的加载成功');
const loaded = await page.evaluate(() => {
  const img = document.querySelector('img[src*="ok.png"]');
  if (!img) return { found: false };
  return { found: true, complete: img.complete, w: img.naturalWidth, h: img.naturalHeight };
});
ok(loaded.found, '找到 ok.png 的 <img>');
ok(loaded.found && loaded.complete && loaded.w > 0, '图片解码成功（naturalWidth > 0）', JSON.stringify(loaded));

console.log('\n[3] 图下说明');
ok((await page.getByText('一只戴墨镜的橘猫，扁平插画风格').count()) >= 1, '显示生成提示词');
ok((await page.getByText('1344x768', { exact: false }).count()) >= 1, '显示尺寸');
ok((await page.getByText('cogview-3-flash', { exact: false }).count()) >= 1, '显示生图模型');

console.log('\n[4] 加载失败降级');
ok((await page.getByText('图像无法加载', { exact: false }).count()) === 1, '失效图走降级界面');
ok((await page.getByText('尝试打开原始链接', { exact: false }).count()) === 1, '降级界面给出原始链接入口');

const attachments = page.locator('[data-user-attachments] [data-chat-image-gallery]');
await attachments.scrollIntoViewIfNeeded();
await attachments.locator('img').last().waitFor();
const decodedAttachments = await attachments.locator('img').evaluateAll(async images => {
  await Promise.all(images.map(image => image.decode()));
  return images.filter(image => image.naturalWidth > 0).length;
});
ok(decodedAttachments === 2, '同一条用户消息里的两张图片都显示缩略图');
await attachments.getByRole('button').first().click();
await page.locator('.tc-chat-image-preview img').last().waitFor();
await page.keyboard.press('Escape');
await page.locator('.tc-chat-image-preview img').last().waitFor({ state: 'detached' });
const originalViewport = page.viewportSize();
await page.setViewportSize({ width: 390, height: 780 });
const narrow = await attachments.boundingBox();
ok(narrow?.width > 0 && narrow.x >= 0 && narrow.x + narrow.width <= 391, '窄窗口中的图片附件保持在会话内');
await page.setViewportSize(originalViewport);

console.log('\n[5] 生图消息专属头像');
const imageAvatars = await page.locator('[data-msg-header] [title="图像生成"]').count();
ok(imageAvatars === 2, '两条生图消息都用专属头像（不是 Hermes 头像）', `count=${imageAvatars}`);

console.log('\n[6] 单次生图与失败恢复');
ok(await page.locator('[data-image-mode-toggle]').count() === 0, '对话区没有生图模式按钮');
ok((await page.locator('[data-model-trigger]').innerText()).includes('GLM-4.7'), '对话区保留文本模型');
const input = page.locator('t-chat-sender textarea');
const send = page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last();
async function submit(draft, endpoint) {
  await input.fill(draft);
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === endpoint),
    send.click(),
  ]);
  await page.locator('[data-send-ready]').waitFor();
}
await input.fill('/视频 旋转的茶壶');
await page.locator('[data-media-route="video"]').getByText(/Qoder/).waitFor();
ok(!imagePrompt && !textPrompt, '未验证的视频能力优先提示切换到已就绪的 Agent');
const missingKeyDraft = '/cogview 海上的日落';
await submit(missingKeyDraft, '/api/image');
ok(imagePrompt === '海上的日落', '命令只把图像描述发给生图接口');
ok(await input.inputValue() === missingKeyDraft, '缺少密钥时保留完整草稿');
imageOutcome = 'failed';
const failingDraft = '/cogview 远山与灯塔';
await submit(failingDraft, '/api/image');
ok(await input.inputValue() === failingDraft, '生成中途失败保留完整草稿');
imageOutcome = 'success';
await Promise.all([
  page.waitForResponse(response => new URL(response.url()).pathname === '/api/image'),
  send.click(),
]);
await page.locator('[data-image-bubble]').last().waitFor();
await page.waitForFunction(() => document.querySelector('t-chat-sender')?.shadowRoot
  ?.querySelector('t-textarea')?.shadowRoot?.querySelector('textarea')?.value === '');
ok(await input.inputValue() === '', '收到生成图片后清空原草稿');
const textDraft = '请整理这段文字';
await submit(textDraft, '/api/chat');
ok(textPrompt === textDraft && await input.inputValue() === textDraft, '普通消息仍走对话接口，发送被拒时恢复草稿');
await shot('image-chat');

SESSIONS[0].agent_id = 'qoder';
MESSAGES.push(
  { id: 'u-video', session_id: 'img1', role: 'user', content: '/视频 茶壶', created_at: NOW },
  { id: 'a-video', session_id: 'img1', role: 'assistant', content: '提交成功', author_agent_id: 'qoder',
    created_at: NOW, blocks: [{ type: 'tool', id: 'v', toolId: 'v', name: 'VideoGen', status: 'completed',
      output: 'Video generation submitted! Video ID: video_teapot' }] },
);
await page.reload({ waitUntil: 'networkidle' });
const card = page.locator('[data-video-task="video_teapot"]');
await card.waitFor();
await input.fill('保留的草稿');
await Promise.all([
  page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat'),
  card.getByRole('button', { name: '查询并取回' }).click(),
]);
ok(textPrompt === '/取回视频 video_teapot' && await input.inputValue() === '保留的草稿', '刷新后只查询原视频任务并保留草稿');
for (const command of ['/生图 天青色茶壶', '/video 旋转的茶壶']) {
  await submit(command, '/api/chat');
  ok(textPrompt === command && imagePrompt === '远山与灯塔', command + ' 走 Agent 对话，未触发智谱接口');
}

console.log('\n[7] 设置页配置');
await page.goto(base + '/settings?section=login');
await page.locator('[data-image-service]').waitFor();
ok(await page.locator('[data-settings-section="image"]').count() === 0, '生图不占一级导航');
ok(!await page.locator('[data-image-service]').evaluate(el => el.open), '默认折叠图像服务');
const findSettings = page.getByRole('combobox', { name: '搜索设置' });
await findSettings.fill('生图');
await findSettings.press('Enter');
await page.locator('[data-image-service] #image-api-key').waitFor();
ok(await page.locator('[data-image-service]').evaluate(el => el.open), '搜索能直达智谱图像服务');
ok(loginChecks === 0, '打开生图配置不触发 WorkBuddy CLI 登录探测');
await Promise.all([
  page.waitForResponse('**/api/check-login'),
  page.locator('[data-credential-toggle="workbuddy"]').click(),
]);
ok(loginChecks === 1, '展开 WorkBuddy 时才探测登录状态');
await page.goto(base + '/settings?section=image');
const panel = page.locator('[data-settings-panel="login"] [data-image-service]');
await panel.waitFor();
ok(await panel.evaluate(el => el.open), '兼容旧链接，自动展开智谱图像生成');
const keyInput = panel.locator('input[type="password"]');
await keyInput.fill('fixture-image-key');
await panel.getByRole('combobox', { name: '尺寸' }).click();
await panel.getByRole('option', { name: '竖版 768×1344', exact: true }).click();
await panel.getByRole('button', { name: '保存', exact: true }).click();
await panel.getByText('已保存', { exact: true }).waitFor();
ok(settingsRequest?.apiKey === 'fixture-image-key' && settingsRequest?.size === '768x1344', '设置保存 API Key 与默认尺寸');
await page.reload();
await panel.getByRole('combobox', { name: '尺寸' }).waitFor();
ok(await keyInput.inputValue() === '' && (await panel.getByRole('combobox', { name: '尺寸' }).innerText()).includes('768×1344'),
  '刷新后保留默认尺寸且不回显密钥');

console.log('\n[8] 控制台');
const others = errors.filter(e => !e.url.includes('missing.png') &&
  !(e.text.includes('Failed to load resource') && /\/api\/(image|chat)$/.test(e.url)));
ok(
  errors.some(e => e.url.includes('missing.png')),
  '夹具中的失效图确实走了加载失败路径'
);
ok(others.length === 0, '除模拟的接口与图片加载失败外无其它控制台错误', others.map(e => e.text).slice(0, 3).join(' | ').slice(0, 200));

await browser.close();
if (!preview) server.close();

if (failures.length > 0) {
  console.error(`\n✗ 生图消息渲染断言：${checks.total - failures.length}/${checks.total} 通过，${failures.length} 条失败`);
  process.exit(1);
}
console.log(`\n生图消息渲染断言：${checks.total}/${checks.total} 通过`);
