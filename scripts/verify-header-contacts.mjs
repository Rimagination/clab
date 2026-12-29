/**
 * 头部简化 + 通讯录改版 的 UI 验证。
 *
 * 覆盖两件事：
 *   1. 聊天头部（一对一 / 群聊）：52px 单行、无头像、无模型按钮，
 *      「⋯」菜单显示会话工具，删除从会话列表右键菜单进入；
 *   2. 通讯录：搜索、添加目录和名片配置，群聊统一从聊天进入。
 *
 * 全部离线：静态服务器托管 dist/ + Playwright 拦 /api/** 喂夹具。
 * 运行：node scripts/verify-header-contacts.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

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
  '.json': 'application/json; charset=utf-8',
};

// ── 夹具 ──────────────────────────────────────────────────────────────
// permissionSupport 必须带：ChatPage 的权限缺口提示靠它算，缺了会静默不显示。
const AGENTS = [
  // gemini 故意排在最前且不可用：通讯录按「在线的排最上面」排序，
  // 它必须在列表末尾 —— 顺序断言才有意义（见 [3] 的顺序检查）。
  { id: 'gemini', name: 'Gemini CLI', vendor: 'Google', kind: 'cli', icon: 'gemini', color: '#3186FF', description: '多模态与大规模检索', capabilities: ['chat', 'search', 'image'], status: { availability: 'needs-auth', version: '0.9.2', message: '请先完成登录授权' }, permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] } },
  { id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy', color: '#0EC8A9', description: '通用编码与自动化助手', capabilities: ['chat', 'code', 'tools'], status: { availability: 'ready', version: '2.4.1', lastCanary: { state: 'ok', at: new Date().toISOString() } }, permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] } },
  { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', kind: 'cli', icon: 'claude', color: '#D97757', description: '擅长长上下文重构与代码审查', capabilities: ['chat', 'code', 'write'], status: { availability: 'ready', version: '1.0.44' }, permissionSupport: { enforced: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] } },
  { id: 'cursor', name: 'Cursor Agent', vendor: 'Anysphere', kind: 'acp', icon: 'cursor', color: '#43413C', description: '编辑器内联协作', capabilities: ['chat', 'code', 'write', 'tools'], status: { availability: 'ready', version: '0.42.0' }, permissionSupport: { enforced: ['default'] } },
];
/**
 * A68 用的夹具：带产品族元数据的一份名册。
 *
 * 同厂的 Kimi 开放平台与 Kimi Code 同时注册，通讯录只显示后者。
 * 老夹具 AGENTS 没有这些字段，用于验证「老后端下优雅降级」。
 */
const AGENTS_WITH_FAMILY = [
  {
    id: 'kimicode', name: 'Kimi', vendor: 'Moonshot', kind: 'http', icon: 'kimicode', color: '#0F0F0F',
    description: '开放平台 API', capabilities: ['chat'],
    family: 'kimi', familyName: 'Kimi', surface: 'http', region: 'cn', regionName: '中国站',
    authScope: 'kimi-open-platform', authScopeName: 'Kimi 开放平台 API 密钥',
    endpointHosts: ['api.moonshot.cn'],
    // 双向 peers：真实后端由 registry 按 family 反查生成，两边都会有；
    // 夹具必须照这个形状写，否则「跳过去之后回不去」测不出来。
    familyPeers: [{ id: 'kimicli', name: 'Kimi Code CLI', authScope: 'kimi-code-cn', regionName: '中国站' }],
    status: { availability: 'ready', version: '1.0.0' },
  },
  {
    id: 'kimicli', name: 'Kimi Code CLI', vendor: 'Moonshot', kind: 'cli', icon: 'kimicode', color: '#0F0F0F',
    description: 'Kimi Code 命令行', capabilities: ['chat', 'code', 'tools'],
    family: 'kimi', familyName: 'Kimi', surface: 'cli', region: 'cn', regionName: '中国站',
    authScope: 'kimi-code-cn', authScopeName: 'Kimi Code 账号',
    familyPeers: [{ id: 'kimicode', name: 'Kimi', authScope: 'kimi-open-platform', regionName: '中国站' }],
    status: { availability: 'ready', version: '2.3.0' },
  },
  {
    id: 'gemini', name: 'Gemini', vendor: 'Google', kind: 'cli', icon: 'gemini', color: '#3186FF',
    description: '多模态', capabilities: ['chat', 'search'],
    family: 'google', familyName: 'Google', surface: 'cli', region: 'intl', regionName: '国际站',
    authScope: 'google', authScopeName: 'Google 账号',
    status: { availability: 'needs-auth', version: '0.9.2', message: '请先完成登录授权' },
  },
  { ...AGENTS.find(agent => agent.id === 'cursor'), status: { availability: 'unknown', installed: true } },
  {
    id: 'qoder', name: 'Qoder', kind: 'cli', family: 'qoder', familyName: 'Qoder',
    capabilities: ['chat'], status: { availability: 'ready' },
  },
  {
    id: 'qoder-cn', name: 'Qoder CN', kind: 'cli', family: 'qoder', familyName: 'Qoder',
    capabilities: ['chat'], status: { availability: 'not-installed' },
  },
  {
    id: 'opencode', name: 'OpenCode', vendor: 'SST', kind: 'cli', icon: 'opencode', color: '#1F1F1F',
    description: '跟随 provider', capabilities: ['chat', 'code'],
    family: 'opencode', familyName: 'OpenCode', surface: 'cli', region: 'any', regionName: '跟随模型 provider',
    authScope: 'none', authScopeName: '无自有账号',
    status: { availability: 'ready', version: '0.9.0' },
  },
];

/**
 * 「获取」夹具（A71）。
 *
 * 夹具包括几种边界情形：
 *   - codex  npm + 本机没 Node → 要出现复制按钮**和**「命令会失败」的警告
 *   - antigravity  script → 主按钮是打开安装页，复制是次按钮
 *   - zcode  installer 且**没有 url** → 一个按钮都不该有（宁缺勿假）
 *   - claude  Agent 的 key + needs-auth → 显示「填写 API 密钥」
 *   - doubao  模型 API → 不进入获取 Agent 清单
 *   - gemini  cli + needs-auth + 有 install 元数据 → **必须不出现**获取卡片（反例）
 *
 * 最后一条是关键：没有它的话，「needs-auth 不出现下载按钮」这条规则就没人守着，
 * 而它一崩，用户会被引去重装一个已经装好的东西。
 */
const AGENTS_FOR_INSTALL = [
  {
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    kind: 'cli',
    icon: 'codex',
    color: '#0F0F0F',
    description: 'OpenAI 命令行',
    capabilities: ['chat', 'code'],
    install: {
      method: 'npm',
      pkg: '@openai/codex',
      command: 'npm i -g @openai/codex',
      url: 'https://github.com/openai/codex',
      requires: 'node',
      note: '装完运行 codex login 登录',
      checkedAt: '2026-10-22',
      checkedFrom: 'npm registry 实查',
    },
    installEnv: { node: { ok: false } },
    status: {
      availability: 'not-installed',
      installed: false,
      message: 'PATH 中未找到命令 `codex`',
      probedAt: new Date().toISOString(),
    },
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    vendor: 'Google',
    kind: 'acp',
    icon: 'antigravity',
    color: '#4285F4',
    description: 'Google 终端 Agent',
    capabilities: ['chat', 'code'],
    install: {
      method: 'script',
      command: 'irm https://antigravity.google/cli/install.ps1 | iex',
      url: 'https://antigravity.google/docs/getting-started?tab=cli',
      requires: 'powershell',
      note: '装完先交互运行一次 agy 完成 Google 登录',
      checkedAt: '2026-10-22',
      checkedFrom: '官方文档实读',
    },
    installEnv: { powershell: { ok: true } },
    status: {
      availability: 'not-installed',
      installed: false,
      message: 'PATH 中未找到命令 `agy`',
      probedAt: new Date().toISOString(),
    },
  },
  {
    id: 'zcode',
    name: 'ZCode',
    vendor: '智谱',
    kind: 'cli',
    icon: 'zcode',
    color: '#0F0F0F',
    description: 'GLM 桌面版引擎',
    capabilities: ['chat', 'code'],
    install: {
      method: 'installer',
      requires: 'none',
      note: '随 ZCode 桌面版分发，没有命令行安装方式；装完把引擎软链到 PATH',
      checkedAt: '2026-10-22',
      checkedFrom: '未找到可核实的独立下载页',
    },
    status: {
      availability: 'not-installed',
      installed: false,
      message: 'PATH 中未找到命令 `zcode`',
      probedAt: new Date().toISOString(),
    },
  },
  {
    id: 'doubao',
    name: '豆包',
    vendor: '字节跳动',
    kind: 'http',
    icon: 'doubao',
    color: '#1E6FFF',
    description: '火山方舟 API',
    capabilities: ['chat'],
    install: {
      method: 'key',
      requires: 'none',
      note: '不需要安装：只缺 ARK_API_KEY（火山方舟控制台获取）',
      checkedAt: '2026-10-22',
      checkedFrom: '后端只需 ARK_API_KEY',
    },
    status: {
      availability: 'needs-auth',
      installed: false,
      message: '未配置 ARK_API_KEY',
      probedAt: new Date().toISOString(),
    },
  },
  {
    ...AGENTS.find(agent => agent.id === 'claude'),
    kind: 'sdk', apiKeyOnly: true,
    install: { method: 'key', requires: 'none', note: '填写 Anthropic API Key' },
    status: { availability: 'needs-auth', installed: true },
  },
  {
    id: 'gemini',
    name: 'Gemini',
    vendor: 'Google',
    kind: 'cli',
    icon: 'gemini',
    color: '#3186FF',
    description: '多模态',
    capabilities: ['chat', 'search'],
    install: {
      method: 'npm',
      pkg: '@google/gemini-cli',
      command: 'npm i -g @google/gemini-cli',
      url: 'https://github.com/google-gemini/gemini-cli',
      requires: 'node',
      note: '装完设置 GEMINI_API_KEY',
      checkedAt: '2026-10-22',
      checkedFrom: 'npm registry 实查',
    },
    status: {
      availability: 'needs-auth',
      installed: true,
      version: '0.65.0',
      message: '请先完成登录授权',
      probedAt: new Date().toISOString(),
    },
  },
];

/** 当前生效的名册夹具：默认用老夹具（无产品族字段），[3c] 段会换成带字段的那份 */
let CURRENT_AGENTS = AGENTS;

const MODELS = [  { modelId: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: '均衡，日常首选' },
  { modelId: 'claude-opus-4-1', name: 'Claude Opus 4.1', description: '最强推理' },
];
// agent_ids 在 DB 里是 JSON 字符串（useSessions.parseAgentIds 只认字符串）
const SESSIONS = [
  { id: 's1', title: 'WorkBuddy', agent_id: 'workbuddy', model: 'claude-sonnet-4-5', kind: 'direct', agent_ids: null, orchestration: null, created_at: new Date().toISOString() },
  { id: 'g1', title: '', agent_id: null, model: null, kind: 'group', agent_ids: JSON.stringify(['workbuddy', 'claude']), orchestration: 'dispatch', created_at: new Date(Date.now() - 36e5).toISOString() },
];
const MESSAGES = [
  { id: 'm1', session_id: 's1', role: 'user', content: '帮我确认一下品牌色', created_at: new Date(Date.now() - 6e4).toISOString() },
  { id: 'm2', session_id: 's1', role: 'assistant', content: '确实有两套品牌蓝。', model: 'claude-sonnet-4-5', author_agent_id: 'workbuddy', created_at: new Date().toISOString() },
  { id: 'm3', session_id: 'g1', role: 'user', content: '拉个群', created_at: new Date(Date.now() - 18e5).toISOString() },
  { id: 'm4', session_id: 'g1', role: 'assistant', content: '好。', model: 'claude-sonnet-4-5', author_agent_id: 'claude', created_at: new Date(Date.now() - 17e5).toISOString() },
];

const failures = [];
const checks = { total: 0 };
/** 记录 POST /api/agents/probe 的次数（[3f] 断言「重新检测」真的发请求） */
let PROBE_HITS = 0;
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
let antigravityDownloads = 0;
let runtimePhase = 'idle';
let loginTarget = null;

await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (url.endsWith('/api/agent-credentials')) return json({ credentials: [{
    agentId:'claude', name:'Claude Code', keyEnv:'ANTHROPIC_API_KEY', keyEnvs:['ANTHROPIC_API_KEY'],
    configured:false, masked:'', baseUrl:'', fromEnv:false,
  }, {
    agentId:'gemini', name:'Gemini', keyEnv:'GEMINI_API_KEY', keyEnvs:['GEMINI_API_KEY','GOOGLE_API_KEY'],
    baseUrlEnv:'GOOGLE_GEMINI_BASE_URL', configured:false, masked:'', baseUrl:'', fromEnv:false,
  }] });
  if (url.endsWith('/api/agents/antigravity?probe=1')) return json({agent: CURRENT_AGENTS.find(a => a.id === 'antigravity')});
  if (url.endsWith('/api/agents/login-terminal/start')) {
    loginTarget = route.request().postDataJSON().agentId;
    return json({ started: true });
  }
  if (url.endsWith('/api/agents/login-terminal/state')) {
    return json({ agentId: loginTarget, running: false, rechecking: false, exitCode: 0, output: '' });
  }
  if (url.includes('/api/agent-runtimes')) {
    if (route.request().method() === 'POST') {
      if (url.endsWith('/antigravity/install')) {
        antigravityDownloads++;
        runtimePhase = 'installing';
      } else if (url.endsWith('/antigravity/cancel')) runtimePhase = 'cancelled';
      else return route.fulfill({ status: 400 });
    }
    return json({ runtimes: [{ id: 'antigravity', source: 'fixture', phase: runtimePhase,
      bytes: runtimePhase === 'installing' ? 45_000_000 : 0, total: 245_000_000 }] });
  }
  if (url.endsWith('/api/agents/codex/probe') && route.request().method() === 'POST') {
    const { status } = CURRENT_AGENTS.find(a => a.id === 'codex');
    return json({ agentId: 'codex', ok: false, status, durationMs: 10, probedAt: status.probedAt });
  }
  if (url.includes('/api/chat')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"type":"done"}\n' });
  if (url.includes('/api/permission-response')) return json({ ok: true });
  if (url.endsWith('/api/agents/probe') && route.request().method() === 'POST') {
    PROBE_HITS++;
    return json({ agents: CURRENT_AGENTS });
  }
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: CURRENT_AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: MODELS });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    const id = url.split('/api/sessions/')[1].split('?')[0];
    return json({ session: SESSIONS.find(s => s.id === id) ?? SESSIONS[0], messages: MESSAGES.filter(m => m.session_id === id) });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: SESSIONS });
  return json({});
});

const page = await ctx.newPage();
const errors = [];
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));
page.on('response', r => {
  if (r.status() >= 500) console.log(`  HTTP ${r.status()} ${new URL(r.url()).pathname}`);
});

async function go(path) {
  await page.goto(base + path, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
}

async function shot(name) {
  await page.screenshot({ path: join(OUT, `${name}.png`) });
}

async function openIdentity(id) {
  await page.locator(`[data-agent-profile="${id}"]`).click();
  await page.waitForURL(url => url.searchParams.get('agent') === id);
  const fold = page.locator('[data-profile-fold="ident"]');
  if (!await fold.evaluate(el => el.open)) await fold.locator('summary').first().click();
  await fold.locator('[data-agent-identity]').waitFor();
}

if (process.argv.includes('--google')) {
  try {
    await verifyGoogleAccess();
    ok(!errors.length, '无控制台错误', errors.join(' | '));
    if (failures.length) throw Error(failures.join('\n'));
    console.log(`${checks.total}/${checks.total} 通过`);
  } finally {
    await browser.close();
    server.close();
  }
  process.exit(0);
}

// ============= [1] 聊天头部（一对一）=============
console.log('\n[1] 一对一聊天头部：52px 单行 / 无 logo / ⋯ 菜单');
await go('/chat/s1');

const header = page.locator('main header').first();
ok((await header.count()) === 1, '会话头部存在');
const headerBox = await header.boundingBox();
ok(!!headerBox && headerBox.height >= 46 && headerBox.height <= 58, '头部高度压到约 52px', headerBox ? `h=${Math.round(headerBox.height)}` : '无 box');
ok((await header.locator('img').count()) === 0, '头部没有头像/logo（不要 logo）');
ok((await header.getByTitle('切换模型').count()) === 0, '头部没有模型选择按钮（已移到输入框底部）');
ok((await header.getByText('WorkBuddy', { exact: true }).count()) >= 1, '标题是 Agent 名');
ok(await header.locator('[data-chat-status]').innerText() === '已验证', '单聊标题旁显示已验证的助手状态');
ok((await page.locator('[data-chat-more] summary').count()) === 1, '有「⋯」更多按钮');

// 顶栏菜单随会话能力变化。整段会话从列表右键转发，单条消息从悬停操作栏转发。
await page.locator('[data-chat-more] summary').click();
await page.waitForTimeout(250);
const moreMenu = page.locator('[data-chat-more-menu]');
const menuAction = name => moreMenu.getByRole('button', { name, exact: true });
for (const name of ['Agent 详情', '定时任务', 'IM 续办']) {
  ok(await menuAction(name).isVisible(), '更多操作保留' + name);
}
ok(await moreMenu.getByText(/转发会话|删除会话|永久删除|访客分享|重命名/).count() === 0, '更多操作不重复会话右键菜单');
ok(await moreMenu.getByText(/多方案对比|引用其他会话|迁移会话/).count() === 0, '更多操作不重复输入框快捷命令');
await shot('verify-header-more');

// 详情 → 弹窗（不再撑高头部），菜单收起
await menuAction('Agent 详情').click();
await page.waitForTimeout(300);
const detail = page.getByRole('dialog');
ok((await detail.count()) === 1, 'Agent 详情以弹窗呈现');
ok((await detail.getByText('擅长领域', { exact: false }).count()) === 1, '弹窗里有擅长领域');
ok((await detail.getByText('接入方式', { exact: false }).count()) === 1, '弹窗里有接入方式');
ok(!(await page.locator('[data-chat-more][open]').count()), '点完菜单项后菜单收起');
{
  // 详情从「抽屉」改成「弹窗」的核心收益：头部高度不再被撑开，
  // 背后的消息区也不会被推走。这条断言就是守这件事。
  const hb = await header.boundingBox();
  ok(!!hb && hb.height >= 46 && hb.height <= 58, '弹窗打开时头部高度不变（没有被撑高）', hb ? `h=${Math.round(hb.height)}` : '无 box');
}
await shot('verify-header-detail');

// 点空白处 → 弹窗消失。
// 坐标选在窗口右侧的消息区（1400,450）：弹窗最宽 440px 且居中，
// 这里一定落在遮罩本身；避开左侧导航条与列表，免得关闭瞬间的
// mouseup 误触一次导航。
await page.mouse.click(1400, 450);
await page.waitForTimeout(250);
ok((await page.getByRole('dialog').count()) === 0, '点空白处弹窗消失');
ok((await header.boundingBox())?.height <= 58, '关闭后头部仍是 52px');

// 列表右键删除需要二次确认，取消后保留当前会话。
const directRow = page.locator('[data-conversation-item="s1"]');
await directRow.click({ button: 'right' });
ok(await page.locator('[data-menu-item="rename"]').isVisible(), '会话右键菜单保留重命名');
await page.locator('[data-menu-item="share"]').click();
await page.locator('[data-menu-item="guest"]').click();
const guestOwner = page.locator('[data-guest-owner]');
await guestOwner.waitFor();
ok(await guestOwner.getByText('访客分享', { exact: true }).isVisible(), '右键分享可以打开访客分享');
await page.keyboard.press('Escape');
await guestOwner.waitFor({ state: 'hidden' });
await directRow.click({ button: 'right' });
await page.getByRole('menuitem', { name: '永久删除', exact: true }).click();
await page.waitForTimeout(250);
const dialog = page.getByRole('dialog');
ok((await dialog.count()) === 1, '删除弹两步确认框');
ok(await dialog.getByText('会话消息和相关记录将被删除，无法恢复').isVisible(), '确认框说明后果');
await dialog.getByRole('button', { name: '取消' }).click();
await page.waitForTimeout(200);
ok((await page.getByRole('dialog').count()) === 0, '取消后确认框关闭');
ok(page.url().endsWith('/chat/s1'), '取消后还在原会话（没被删）');

const forwardDialog = page.locator('[data-handoff-dialog]');
await directRow.click({ button: 'right' });
await page.getByRole('menuitem', { name: '转发会话', exact: true }).click();
await forwardDialog.waitFor();
ok(await forwardDialog.getByText('转发会话', { exact: true }).isVisible() &&
  await forwardDialog.locator('.handoff-source blockquote').count() === 0, '右键转发整段单聊');
await page.keyboard.press('Escape');
await forwardDialog.waitFor({ state: 'hidden' });
const reply = page.locator('#msg-m2');
await reply.locator(':is([data-flow-answer], .tc-bubble-assistant)').last().hover();
await reply.getByRole('button', { name: '转发', exact: true }).click();
await forwardDialog.waitFor();
ok(await forwardDialog.getByText('转发这条消息', { exact: true }).isVisible() &&
  await forwardDialog.locator('.handoff-source blockquote').innerText() === MESSAGES[1].content, '悬停转发单条回复');
await page.keyboard.press('Escape');
await forwardDialog.waitFor({ state: 'hidden' });

// 模型选择仍在输入框底部（回归：从头显移除，不能整个丢掉）
//
// A74：原来这里数的是 `.t-select input.t-input__inner` 的 value —— A73 把模型
// 选择器从 TDesign Select 换成自绘触发器（`[data-model-trigger]`）之后，这条
// 断言就再也拿不到模型名了（它量的是另外两颗下拉）。按「断言用 data-* 钩子」
// 的约定改成直接读触发器的可见文字，断言的**意图**不变：
// 「模型选择还在输入框底部，而且显示的是当前模型」。
{
  const trigger = page.locator('[slot="footer-prefix"] [data-model-trigger]');
  const n = await trigger.count();
  const text = n > 0 ? (await trigger.first().innerText()).trim() : '';
  ok(n === 1, '输入框底部仍能选模型（触发器在位）', `count=${n}`);
  ok(text.includes('Claude Sonnet 4.5'), '触发器上显示的是当前模型', `text=${text || '(空)'}`);
}

const desktop = page.viewportSize();
await page.setViewportSize({ width: 320, height: 740 });
await header.locator('[aria-label="返回消息列表"]').waitFor({ timeout: 5000 });
ok(await header.locator('h1').evaluate(el => el.getBoundingClientRect().width >= 40),
  '窄窗保留单聊标题');
const directDetails = header.locator('[data-thread-panel-toggle]');
await directDetails.click();
const directMenu = page.locator('#conversation-details');
await directMenu.getByRole('searchbox').waitFor();
ok(await directMenu.evaluate(el => {
  const r = el.getBoundingClientRect();
  return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
}), '窄窗能完整看到详情');
await page.keyboard.press('Escape');
await page.setViewportSize(desktop);

// ============= [2] 群聊头部 ==============
console.log('\n[2] 群聊头部：同一 compact 规格');
await go('/chat/g1');
const gHeader = page.locator('main header').first();
const gBox = await gHeader.boundingBox();
ok(!!gBox && gBox.height >= 46 && gBox.height <= 58, '群聊头部同样约 52px', gBox ? `h=${Math.round(gBox.height)}` : '无 box');
ok((await gHeader.locator('img').count()) >= 2, '成员头像堆叠在位（群聊的识别信息）');
ok(await gHeader.locator('.group-chat-name').isVisible() && !await gHeader.locator('[data-chat-status]').count(),
  '群聊保留可编辑群名，移除人数和在线数按钮');
const settingsTrigger = page.locator('[data-titlebar] [data-right-panel-toggle]');
ok((await settingsTrigger.count()) === 1, '群聊设置使用标题栏右侧面板开关');
await settingsTrigger.click();
const groupPanel = page.locator('[data-group-settings]');
await groupPanel.waitFor();
ok(await groupPanel.isVisible() && await settingsTrigger.getAttribute('aria-expanded') === 'true', '右栏显示群聊设置');
await settingsTrigger.click();
await groupPanel.waitFor({ state: 'hidden' });
ok(await gHeader.locator('[data-thread-panel-toggle]').isVisible() &&
  !await gHeader.getByRole('button', { name: '智能体协作', exact: true }).count(), '群聊头部提供详情，协作入口移至输入框');
await page.locator('[data-group-mode-link]').click();
const modePicker = page.getByRole('dialog', { name: '智能体协作' }).getByRole('combobox', { name: '协作方式' });
ok(await modePicker.getAttribute('data-value') === 'dispatch' && !!(await modePicker.innerText()).trim(), '智能体协作显示当前工作模式');
await page.keyboard.press('Escape');
await shot('verify-group-header');

if (process.argv.includes('--headers')) {
  await browser.close();
  server.close();
  ok(!errors.length, '无控制台错误', errors.join(' | '));
  if (failures.length) throw Error(failures.join('\n'));
  console.log(`${checks.total}/${checks.total} 通过`);
  process.exit(0);
}

// ============= [3] 通讯录（QQ 式）=============
console.log('\n[3] 通讯录：Agent 搜索和添加');
await go('/');
await page.locator('nav button[aria-label="通讯录"]').click();
await page.waitForTimeout(1200);

ok((await page.getByRole('heading', { name: '通讯录' }).count()) === 0, '没有「通讯录」大标题（QQ 式无标题）');
ok((await page.getByText('好友管理器').count()) === 0, '没有「好友管理器」行');
ok((await page.getByText('新朋友', { exact: true }).count()) === 0, '没有「新朋友」行');
ok((await page.getByText('新群聊', { exact: true }).count()) === 0, '没有「新群聊」行');

// 顶部 Agent 搜索
const search = page.getByPlaceholder('搜索 Agent', { exact: true });
ok((await search.count()) === 1, '有顶部搜索框');
{
  const radius = await search.evaluate(el => {
    const pill = el.closest('div');
    return pill ? getComputedStyle(pill).borderRadius : '';
  });
  ok(radius === '9999px', '搜索框是全圆胶囊', String(radius));
}
const addAgentButton = page.getByRole('button', { name: '添加 Agent', exact: true });
ok(await addAgentButton.count() === 1, '搜索框旁有添加 Agent 按钮');
await addAgentButton.click();
const addAgentDialog = page.getByRole('dialog', { name: '添加 Agent', exact: true });
await addAgentDialog.waitFor();
ok(await addAgentDialog.getByRole('button', { name: '手动添加 Agent' }).isVisible(), '添加窗口提供手动接入');
ok(await addAgentDialog.getByRole('button', { name: '发起群聊', exact: true }).count() === 0, '添加窗口没有建群入口');
await page.keyboard.press('Escape');
await addAgentDialog.waitFor({ state: 'hidden' });

ok((await page.getByRole('tab', { name: '群聊', exact: true }).count()) === 0, '通讯录没有群聊标签');
ok((await page.getByText(/点右上角.*发起群聊/).count()) === 0, '通讯录空态不再提示建群');

// 联系人列表：**不再分段**（在线 / 待处理 / 未接入），改成一整条平铺名单，
// 在线的排最上面。状态信息没有丢 —— **每一行都有状态词**（A134 起，
// 原先只写不可用的行，于是「三个 Agent 只有绿点」读不出状态），头像角上还有圆点。
for (const title of ['在线', '待处理', '未接入']) {
  ok((await page.getByRole('heading', { name: title, exact: true }).count()) === 0, `没有「${title}」分段标题`);
}
{
  const rows = await page.evaluate(() =>
    [...document.querySelectorAll('.tc-list-item')].map(el => el.innerText.replace(/\n/g, ' ').trim())
  );
  ok(rows.length === 4, '四个 Agent 都在同一条名单里', `rows=${rows.length}`);
  // 夹具里 Gemini（未登录）排在最前，排序后必须落到末尾
  ok(/^WorkBuddy/.test(rows[0] ?? ''), '第一个是在线的 WorkBuddy（在线优先）', rows[0]?.slice(0, 24));
  ok(/^Gemini 需要登录/.test(rows[rows.length - 1] ?? ''), '需要登录的 Gemini 排到最末', rows[rows.length - 1]?.slice(0, 24));
  ok(rows[rows.length - 1]?.includes('需要登录'), '不可用的行标出状态文字（不是只剩颜色）', rows[rows.length - 1]);
  // A134：在线行也必须有词 —— 这条是审查报告 P0-3 的正面证据
  ok(/可用|未验证/.test(rows[0]), '可进入对话的行同样有状态文字', rows[0]);
  const withWord = rows.filter(r => /可用|未验证|需要登录|需修复|网络不通|未安装|不可用|未探测|API 密钥/.test(r)).length;
  ok(withWord === rows.length, '每一行都带状态词（同一列表只有一种表达方式）', `${withWord}/${rows.length}`);
}
await shot('verify-contacts');

// 名册里点可用 Agent 的行打开名片，发起新会话走显式「新对话」入口。
await page.locator('[data-agent-row="workbuddy"]').click();
await page.waitForURL(u => u.pathname === '/contacts' && u.searchParams.get('agent') === 'workbuddy');
await page.locator('[data-agent-detail-page]').waitFor();
ok(true, '可用 Agent 的行点击打开名片（不直接跳历史会话）');
ok((await page.locator('[data-agent-new-chat="workbuddy"]').count()) === 1, '行上保留显式的「新对话」入口');

// ============= [3b] 资料页：没有页标题，只有返回键（A23 用户要求）=============
console.log('\n[3b] 通讯录资料页：去掉「详细资料」标题、资料区上提');
{
  await page.locator('[data-detail-back]').click();
  await page.waitForTimeout(400);
  await page.locator('[data-agent-profile]').first().click();
  await page.waitForTimeout(500);

  ok((await page.getByText('详细资料', { exact: true }).count()) === 0, '页头不再有「详细资料」文案');
  const back = page.locator('[data-detail-back]');
  ok((await back.count()) === 1, '返回键保留');
  ok((await back.getAttribute('aria-label')) === '返回通讯录', '返回键的语义没丢', String(await back.getAttribute('aria-label')));

  const geo = await page.evaluate(() => {
    const bar = document.querySelector('[data-detail-back]')?.parentElement;
    const name = document.querySelector('[data-profile-hero] h1');
    const scroller = document.querySelector('main [class*="overflow-y-auto"]');
    return {
      barH: bar ? bar.getBoundingClientRect().height : 0,
      nameTop: name ? name.getBoundingClientRect().top : 0,
      padTop: scroller ? parseFloat(getComputedStyle(scroller.firstElementChild).paddingTop) : -1,
    };
  });
  // 早先是一条 88px 的 PanelHeader；现在只剩返回键的窄条
  ok(geo.barH > 0 && geo.barH <= 56, '页头收窄成一条（不再是 88px 的标题栏）', `${Math.round(geo.barH)}px`);
  ok(geo.padTop >= 0 && geo.padTop <= 16, '资料区内边距收紧，内容整体上提', `pt=${geo.padTop}px`);
  // 早先：标题栏 40 + PanelHeader 88 + py-8 32 + 头像 80 + mt-4 16 ≈ 256
  // 现在名字和头像并排，定位到名片顶部的主标题。
  ok(geo.nameTop > 0 && geo.nameTop < 215, '大头像/名字确实提上来了', `name.top=${Math.round(geo.nameTop)}（原 ≈256）`);

  await shot('verify-agent-detail');
  await back.click();
  await page.waitForTimeout(400);
  ok((await page.locator('[data-detail-back]').count()) === 0, '点返回键回到通讯录列表');
}

// 已有群聊和建群入口统一在聊天页。
await page.locator('nav button[aria-label="会话"]').click();
await page.locator('[data-conversation-item="g1"] > [role="button"]').click();
await page.waitForURL('**/chat/g1');
ok(page.url().endsWith('/chat/g1'), '从聊天列表打开已有群聊');

await page.getByRole('button', { name: '新建', exact: true }).click();
await page.locator('[data-start-group]').click();
const createGroup = page.locator('[data-new-group-dialog]');
await createGroup.waitFor();
ok(await createGroup.isVisible(), '从聊天页发起群聊');
await createGroup.locator('[data-new-group-agent]').first().click();
ok(await createGroup.locator('[data-new-group-submit]').isEnabled(), '选择成员后可创建群聊');
await createGroup.getByRole('button', { name: '取消', exact: true }).click();
await createGroup.waitFor({ state: 'detached' });

// ============= [3c] 通讯录只显示 Agent =============
console.log('\n[3c] 通讯录只显示 Agent');
CURRENT_AGENTS = AGENTS_WITH_FAMILY;
await go('/');
await page.locator('nav button[aria-label="通讯录"]').click();
await page.waitForTimeout(1200);
{
  ok(await page.locator('[data-agent-row="kimicli"]').isVisible(), '通讯录显示 Kimi Code');
  ok(await page.locator('[data-agent-row="kimicode"]').count() === 0, '通讯录排除 Kimi 开放平台');
  ok(await page.locator('[data-contact-filter]').count() === 0, '通讯录无需连接方式筛选');
  ok(await page.locator('[data-family-group="kimi"], [data-family-group="google"]').count() === 0, '只有一个 Agent 的产品族保持单行');
  const ids = await page.locator('[data-contacts-list] [data-agent-row]').evaluateAll(rows => rows.map(row => row.dataset.agentRow));
  ok(ids.join(',') === 'kimicli,qoder,opencode,cursor,gemini,qoder-cn',
    '在线 Agent 排在待确认和未安装的条目前，同族未安装条目也排在后面', ids.join(','));
  const search = page.getByPlaceholder('搜索 Agent', { exact: true });
  await search.fill('kimicode');
  ok(await page.locator('[data-agent-row]').count() === 0, '搜索结果不列出模型 API');
  await search.clear();

  // 区域信息只留在资料页「身份」小节；列表行不再画 CN / INTL 角标
  const badges = await page.evaluate(() => document.querySelectorAll('[data-region-badge]').length);
  ok(badges === 0, '列表行不再显示区域角标（CN / INTL）', `实际 ${badges} 个`);

}

// 资料页保留 Agent 身份，相关链接只指向 Agent。
{
  await openIdentity('kimicli');
  ok((await page.locator('[data-agent-identity]').count()) === 1, '资料页有「身份」小节');
  const idText = await page.locator('[data-agent-identity]').innerText();
  ok(idText.includes('Kimi'), '身份小节显示产品族', idText.replace(/\n/g, ' ').slice(0, 50));
  ok(idText.includes('中国站'), '身份小节显示区域（厂商官方口径）', idText.replace(/\n/g, ' ').slice(0, 60));
  ok(idText.includes('Kimi Code 账号'), '身份小节显示账号体系的官方叫法');
  ok(await page.locator('[data-family-jump="kimicode"]').count() === 0, 'Agent 资料页不跳转到模型 API');
}
await shot('verify-contacts-family');

// ============= [3d] Google 的 API Key 与个人账号入口 =============
await verifyGoogleAccess();
async function verifyGoogleAccess() {
console.log('\n[3d] Google API Key 与个人账号');
const GEMINI_PAIR = [
  {
    id: 'gemini', name: 'Gemini', vendor: 'Google', kind: 'cli', icon: 'gemini', color: '#3186FF',
    description: '多模态', capabilities: ['chat'],
    family: 'google', familyName: 'Google', surface: 'cli', region: 'intl', regionName: '国际站',
    authScope: 'google-ai-studio', authScopeName: 'Google AI Studio API 密钥', apiKeyOnly: true,
    familyPeers: [{ id: 'antigravity', name: 'Antigravity CLI', authScope: 'google' }],
    status: { availability: 'needs-auth', installed: true, version: '0.9.2' },
  },
  {
    id: 'antigravity', name: 'Antigravity CLI', vendor: 'Google', kind: 'acp', icon: 'gemini', color: '#3186FF',
    description: '智能体优先的编码工具', capabilities: ['code'],
    family: 'google', familyName: 'Google', surface: 'acp', region: 'intl', regionName: '国际站',
    authScope: 'google', authScopeName: 'Google 账号',
    familyPeers: [{ id: 'gemini', name: 'Gemini', authScope: 'google-ai-studio' }],
    login: { command: 'agy', args: ['acp', '--login'] },
    status: { availability: 'needs-auth', installed: true, version: '1.5.18' },
  },
  {
    ...AGENTS.find(agent => agent.id === 'claude'),
    kind: 'sdk', apiKeyOnly: true,
    status: { availability: 'needs-auth', installed: true },
  },
];
CURRENT_AGENTS = GEMINI_PAIR;
await go('/');
await page.locator('nav button[aria-label="通讯录"]').click();
await page.waitForTimeout(1200);
{
  ok((await page.locator('[data-family-group="google"]').count()) === 1, 'Google 两条成组');
  const g = await page.locator('[data-family-group="google"]').innerText();
  ok(g.includes('Antigravity') && g.includes('Gemini'), '组标题下的两个成员都在', g.replace(/\n/g, ' ').slice(0, 80));
  const googleToggle = page.locator('[data-family-group="google"] button').first();
  await googleToggle.click();
  ok(await page.locator('[data-agent-row="gemini"]').count() === 0, '收起同族 Agent');
  await googleToggle.click();
  ok(await page.locator('[data-agent-row="gemini"]').isVisible(), '展开同族 Agent');

  await openIdentity('antigravity');
  const t = await page.locator('[data-agent-identity]').innerText();
  ok(/不互通/.test(t), 'Google 账号与 AI Studio API Key 分开计费', t.replace(/\n/g, ' ').slice(0, 90));
  ok(t.includes('Gemini'), '点名对方是谁', t.replace(/\n/g, ' ').slice(0, 70));

  await page.locator('[data-agent-diag-action="gemini"]').filter({ hasText: '接入方式' }).click();
  const access = page.locator('[data-gemini-access]');
  await access.waitFor();
  await page.locator('[data-credential-key="gemini"]').waitFor();
  await shot('verify-gemini-access');
  ok(/Google AI Studio.*API 密钥.*个人 Google 账号.*Antigravity/.test(await access.innerText()), 'Gemini 名片说明 CLI 密钥和个人账号方式');
  await page.evaluate(() => {
    window.open = (...args) => { window.geminiLink = args; return null; };
  });
  await access.getByRole('button',{name:'打开 Gemini 网页版'}).click();
  const link = await page.evaluate(() => window.geminiLink);
  ok(link[0] === 'https://gemini.google.com/app' && link[2] === 'noopener,noreferrer', '只打开 Gemini 官网，不传入会话信息');
  // 从名片打开接入方式时表单已经展开。收起后测试快捷按钮能否重新定位到密钥输入框。
  await page.locator('[data-profile-fold="conn"][open] summary').first().click();
  await access.getByRole('button',{name:'填写 API 密钥'}).click();
  await page.locator('[data-agent-credential-inline] input[type="password"]:focus').waitFor({timeout:3000});
  ok(await page.locator('[data-agent-credential-inline] input[type="password"]').evaluate(el => el === document.activeElement),
    'Gemini 定位到本机 API Key 输入框');
  const start = page.waitForResponse(r => r.url().endsWith('/api/agents/login-terminal/start'));
  await page.getByRole('button', { name: '用 Google 个人账号登录 Antigravity' }).click();
  await start;
  ok(loginTarget === 'antigravity', 'Gemini 的个人账号按钮启动 Antigravity 授权');
  await page.locator('[data-login-terminal]').getByRole('button', { name: '关闭' }).last().click();
  await page.locator('[data-agent-diag-action="claude"]').filter({ hasText: '填写 API 密钥' }).click();
  ok(await page.locator('[data-agent-credential-inline]').isVisible(), 'Claude Code 打开资料页的 API Key 编辑器');
}
await shot('verify-contacts-family-google');
CURRENT_AGENTS = GEMINI_PAIR.map(a => a.id === 'antigravity' ? { ...a, status:{ ...a.status, availability:'ready' } } : a);
await go('/contacts?agent=gemini');
loginTarget = null;
await page.locator('[data-gemini-access]').getByRole('button',{name:'用 Antigravity 新建对话'}).click();
await page.waitForURL('**/chat/*');
await page.locator('main').getByText(/Antigravity/).first().waitFor();
ok(!loginTarget, '已就绪的 Antigravity 直接新建对话，不再发起登录');
}

// ============= [3e] 同厂其他版本 + 上次请求（A69 / PLAN P2 + P1 剩余）=============
// 这一段的夹具是**受控**的：本机装没装 Qoder CN / 国际版不影响结论，
// 因为探测逻辑本身由 verify:family-hints 用临时 home 单独验过。
// 这里只验「后端给了这些字段时，界面有没有如实、完整地显示」。
console.log('\n[3e] 同厂其他版本（未接入）+ 上次请求');
const HINTS_FIXTURE = [
  {
    id: 'qoder', name: 'Qoder', vendor: 'Qoder', kind: 'cli', icon: 'qoder', color: '#6B4EFF',
    description: '国际版 CLI', capabilities: ['code'],
    family: 'qoder', familyName: 'Qoder', surface: 'cli', region: 'intl', regionName: '国际版',
    authScope: 'qoder.com', authScopeName: 'Qoder 账号',
    localSiblings: [
      {
        id: 'qoder-cn', name: 'Qoder CN', regionName: '国内版',
        detectedPath: 'C:\\Users\\me\\.qoder-cn',
        evidence: '检测到桌面端；~/.qoder-cn/bin 下没有 qodercli（只有 qoder-cn-computer-use）',
        blockedBy: '这个版本只提供桌面端，没有 headless 命令行入口',
      },
    ],
    status: { availability: 'ready', version: '1.2.3' },
  },
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', kind: 'sdk', icon: 'workbuddy', color: '#0052D9',
    description: '腾讯的编码 Agent', capabilities: ['chat', 'code'],
    family: 'tencent-workbuddy', familyName: 'WorkBuddy', surface: 'sdk', region: 'cn', regionName: '国内版',
    authScope: 'tencent-cloud-cn', authScopeName: '腾讯云账号',
    localSiblings: [
      {
        id: 'workbuddy-intl', name: 'WorkBuddy AI', regionName: '国际版',
        detectedPath: 'C:\\Users\\me\\.workbuddy-ai',
        evidence: 'productName=WorkBuddy AI，networkEnvironment=external，endpoint=https://www.workbuddy.ai',
        blockedBy: '国际站是独立账号体系，需要另备一份凭据（一个子进程只能持一份）',
        nextStep: '准备一份国际站凭据后，可用独立的 CODEBUDDY_CONFIG_DIR + CODEBUDDY_BASE_URL 起第二条目',
      },
    ],
    status: { availability: 'ready', version: '5.7.7' },
  },
  {
    id: 'zcode', name: 'ZCode', vendor: '智谱 (Z.AI)', kind: 'cli', icon: 'zcode', color: '#534AB7',
    description: '智谱 GLM 官方 CLI', capabilities: ['code'],
    family: 'zhipu-glm', familyName: '智谱 GLM', surface: 'cli', region: 'any', regionName: '登录时选择',
    authScope: 'bigmodel-or-zai', authScopeName: 'BigModel 或 Z.ai 账号',
    lastRequest: {
      account: 'zai', accountLabel: 'Z.ai 套餐', model: 'GLM-5.3-Flash',
      at: new Date(Date.now() - 3 * 60_000).toISOString(),
      source: '~/.zcode/cli/db 的使用记录（上次实际请求，不是当前设置）',
    },
    status: { availability: 'ready', version: '0.14.5' },
  },
];
CURRENT_AGENTS = HINTS_FIXTURE;
await go('/');
await page.locator('nav button[aria-label="通讯录"]').click();
await page.waitForTimeout(1200);
{
  // ── Qoder CN：只卡死，没有下一步 ──
  await openIdentity('qoder');
  ok((await page.locator('[data-local-siblings]').count()) === 1, '资料页出现「其他版本」区块');
  ok((await page.locator('[data-local-sibling="qoder-cn"]').count()) === 1, '列出的是 Qoder CN');
  const qoderBlock = await page.locator('[data-local-sibling="qoder-cn"]').innerText();
  ok(/国内版/.test(qoderBlock), '版本用厂商官方口径（国内版）', qoderBlock.replace(/\n/g, ' ').slice(0, 40));
  ok(/\.qoder-cn/.test(qoderBlock), '给出探测到的真实路径（用户能自己去看）');
  ok(/未接入/.test(qoderBlock), '明确写「未接入」，不含糊成「可用」');
  ok(/没有 headless/.test(qoderBlock), '说清具体原因，不是一句「不支持」', qoderBlock.replace(/\n/g, ' ').slice(0, 80));
  ok((await page.locator('[data-local-sibling="qoder-cn"] [data-sibling-next-step]').count()) === 0, '卡死时不给下一步（不画空头支票）');
  await shot('verify-contacts-hints-qoder');

  // ── WorkBuddy 国际版：缺什么 + 有了之后怎么做，两行都要有 ──
  await page.locator('[data-detail-back]').click();
  await page.waitForTimeout(500);
  await openIdentity('workbuddy');
  const wbBlock = await page.locator('[data-local-sibling="workbuddy-intl"]').innerText();
  ok(/国际版/.test(wbBlock), 'WorkBuddy 那条写「国际版」', wbBlock.replace(/\n/g, ' ').slice(0, 50));
  ok(/networkEnvironment=external/.test(wbBlock), '把判定依据（external）摆出来，不是空口说国际版');
  ok(/另备一份凭据/.test(wbBlock), '说清缺什么（第二份凭据）');
  ok(
    (await page.locator('[data-local-sibling="workbuddy-intl"] [data-sibling-next-step]').count()) === 1,
    '**同时**给出条件满足后怎么做（两层信息都要有，别只报问题）'
  );
  ok(/CODEBUDDY_CONFIG_DIR/.test(wbBlock), '下一步是具体命令/环境变量，不是「请自行配置」');
  // 断言要**限定在这个区块内**：通讯录栏头的「+ 添加」是合法按钮，
  // 全页数按钮会把正常控件也算进来（第一版就是这么误报的）。
  ok(
    (await page.locator('[data-local-siblings] button').count()) === 0,
    '**提示块里不放接入按钮**（真接入要先有第二份凭据，按钮是假控件）'
  );

  // ── ZCode：上次请求（不是「当前连接」）──
  await page.locator('[data-detail-back]').click();
  await page.waitForTimeout(500);
  await openIdentity('zcode');
  const zText = await page.locator('[data-agent-identity]').innerText();
  ok(/上次请求/.test(zText), '标签是「上次请求」', zText.replace(/\n/g, ' ').slice(0, 60));
  ok(!/当前连接/.test(zText), '**不写**「当前连接」—— 使用记录不能冒充实时状态');
  ok(/Z\.ai 套餐/.test(zText), '账号体系用官方套餐名');
  ok(/GLM-5\.3-Flash/.test(zText), '给出上次用的模型');
  ok(/3 分钟前/.test(zText), '给相对时间（不用自己做减法）', zText.replace(/\n/g, ' ').slice(0, 120));
  ok(/不是当前设置/.test(zText), '来源里保留「不是当前设置」的免责说明');
}
await shot('verify-contacts-hints');

// ============= [3f] 获取 Agent（A71）=============
console.log('\n[3f] 添加 Agent、刷新目录、安装、登录和填写密钥');
CURRENT_AGENTS = AGENTS_FOR_INSTALL;
// 拦 window.open：界面上「打开安装页 / 打开项目页」必须走系统浏览器，
// 不能在应用内开新窗口。这里只记录不真开，顺带验证 URL 是不是白名单内那个。
await page.addInitScript(() => {
  window.__opened = [];
  window.open = url => {
    window.__opened.push(String(url));
    return null;
  };
});
await go('/');
// `go()` 是整页重载，导航会回到默认 Tab，得再点一次通讯录
await page.locator('nav button[aria-label="通讯录"]').click();
await page.waitForTimeout(1200);

// ── 全空时的提示条 ──
const banner = page.locator('[data-get-agents-banner]');
ok((await banner.count()) === 1, '一条都没就绪时出现「获取」提示条（新用户第一屏）');
ok(
  /4 个 Agent 还没就绪/.test(await banner.innerText()),
  '提示条写清数量（4 个可获取，needs-auth 的 CLI 不算）',
  (await banner.innerText()).replace(/\n/g, ' ')
);

// 目录只做选择。安装、登录和凭据配置都在所选 Agent 的名片进行。
const getEntry = page.locator('[data-contacts-get-agents]');
const getDialog = page.locator('[data-get-agents]');
const tiles = getDialog.locator('[data-get-agents-row]');
async function openCatalog() {
  await getEntry.click();
  await addAgentDialog.waitFor();
  await getDialog.getByRole('button', { name: '显示更多' }).click();
  await getDialog.getByRole('button', { name: '收起', exact: true }).waitFor();
}
async function chooseAgent(id) {
  await getDialog.locator(`[data-get-agents-row="${id}"]`).click();
  await getDialog.waitFor({ state: 'hidden' });
  await page.waitForURL(url => url.searchParams.get('agent') === id);
  await page.locator('[data-agent-detail-col]').waitFor();
}

await getEntry.click();
await addAgentDialog.waitFor();
const catalogIds = () => tiles.evaluateAll(rows => rows.map(row => row.dataset.getAgentsRow));
ok((await catalogIds()).join() === 'codex,claude,antigravity', '添加 Agent 默认只展示常用项');
await getDialog.getByRole('button', { name: '显示更多' }).click();
ok((await catalogIds()).join() === 'codex,claude,antigravity,zcode,gemini', '展开目录列出其他 Agent，排除豆包模型 API');
for (const [id, status] of [
  ['codex', '需要安装运行组件'], ['antigravity', '需要安装运行组件'], ['zcode', '需要安装运行组件'],
  ['claude', '需要 API 密钥'], ['gemini', '需要登录'],
]) {
  const tile = getDialog.locator(`[data-get-agents-row="${id}"]`);
  ok(await tile.isVisible() && (await tile.innerText()).includes(status), `${id} 在目录里提示「${status}」`);
}
ok(await getDialog.locator('[data-install-card], [data-install-reprobe], [data-runtime-action]').count() === 0,
  '目录没有重复的安装卡或单项操作');
ok(await getDialog.locator('[data-get-agents-reprobe]').count() === 1, '目录只有一个刷新入口');
ok(!/一键安装|立即安装/.test(await getDialog.innerText()), '目录不承诺一键安装');
await shot('verify-get-agents');

// 刷新返回更多条目，同时验证列表是否更新、双列目录溢出时能否滚动到底。
CURRENT_AGENTS = [...AGENTS_FOR_INSTALL, ...Array.from({ length: 12 }, (_, i) => ({
  id: 'extra-' + i, name: 'Agent ' + i, kind: 'cli', capabilities: ['chat'],
  status: { availability: 'ready', installed: true },
}))];
const before = PROBE_HITS;
await getDialog.locator('[data-get-agents-reprobe]').click();
await getDialog.locator('[data-get-agents-row="extra-11"]').waitFor({ state: 'attached' });
ok(PROBE_HITS === before + 1, '刷新列表只发送一次 POST /api/agents/probe');
ok(await tiles.count() === 17, '刷新后目录展示新增条目');
await getDialog.locator('.tc-scroll-fade[data-fade="1"]').waitFor({ timeout: 5000 });

// ── A134：内容溢出时底边渐隐（Windows 的 overlay 滚动条静止时不画）──
{
  const fade = await page.evaluate(() => {
    const sc = document.querySelector('[data-get-agents] .overflow-y-auto');
    if (!sc) return { missing: true };
    const cs = getComputedStyle(sc);
    return {
      missing: false,
      fade: sc.getAttribute('data-fade'),
      scrollHeight: sc.scrollHeight,
      clientHeight: sc.clientHeight,
      mask: cs.maskImage || cs.webkitMaskImage || '',
      padBottom: cs.paddingBottom,
    };
  });
  ok(!fade.missing, '找到清单的滚动容器');
  if (!fade.missing) {
    ok(fade.scrollHeight > fade.clientHeight, '内容确实装不下（这条断言的前提）', `${fade.scrollHeight} > ${fade.clientHeight}`);
    ok(fade.fade === '1', '溢出时挂上渐隐标记', String(fade.fade));
    ok(/gradient/.test(fade.mask), '底边是渐变遮罩（不是硬切在半个字上）', fade.mask.slice(0, 60));
    ok(parseFloat(fade.padBottom) >= 20, '底部留了与渐隐同高的空隙（滚到底时淡掉的是留白）', fade.padBottom);
  }
}

// 滚到底：最后一张卡必须**完整**可见，且不被淡掉（底边距容器底 ≥ 留白高度）
{
  const bottom = await page.evaluate(() => {
    const px = n => Math.round(n * 100) / 100;
    const sc = document.querySelector('[data-get-agents] .overflow-y-auto');
    sc.scrollTop = sc.scrollHeight;
    const sr = sc.getBoundingClientRect();
    const rows = [...document.querySelectorAll('[data-get-agents-row]')];
    const last = rows[rows.length - 1];
    const lr = last.getBoundingClientRect();
    return {
      agent: last.getAttribute('data-get-agents-row'),
      gap: px(sr.bottom - lr.bottom),
      pad: parseFloat(getComputedStyle(sc).paddingBottom),
      scrollTop: sc.scrollTop,
    };
  });
  ok(bottom.scrollTop > 0, '滚动区真的滚动了（否则下面两条是空断言）', `scrollTop=${bottom.scrollTop}`);
  ok(bottom.gap >= 0, '滚到底后最后一张卡完整可见（没被底栏切掉）', `${bottom.agent} 距底 ${bottom.gap}px`);
  ok(bottom.gap >= bottom.pad - 2, '滚到底时最后一张卡落在渐隐区之上（不会永远半虚）', `gap=${bottom.gap} pad=${bottom.pad}`);
  await page.evaluate(() => {
    document.querySelector('[data-get-agents] .overflow-y-auto').scrollTop = 0;
  });
}

// 打开目录、刷新或查看名片，都不应触发安装。
await chooseAgent('codex');
const installCard = page.locator('[data-agent-install] [data-install-card]');
await page.locator('[data-agent-install]:focus').waitFor();
ok(await installCard.isVisible(), '选择 Codex 后聚焦安装指引并显示手动安装卡');
const codexRow = installCard;
ok((await codexRow.count()) === 1, 'codex 有获取卡片');
ok(
  (await codexRow.getAttribute('data-install-method')) === 'npm',
  'codex 的 method 是 npm'
);
const codexCmd = (await codexRow.locator('[data-install-command]').innerText()).trim();
ok(codexCmd === 'npm i -g @openai/codex', '命令逐字正确（含包名）', codexCmd);
ok(
  (await codexRow.locator('[data-install-copy]').count()) === 1,
  'npm 类主按钮是「复制命令」'
);
ok((await codexRow.locator('[data-install-open]').count()) === 1, 'npm 类次按钮是打开项目页');
ok((await codexRow.locator('[data-install-open-settings]').count()) === 0, 'npm 类没有「填 Key」按钮');
ok(
  /没有 Node\.js/.test(await codexRow.locator('[data-install-env-warn]').innerText()),
  '本机没 Node 时**提前说明这条命令会失败**'
);

// ── 复制：剪贴板内容与展示的必须是同一份 ──
await page.evaluate(() => {
  // 隔离系统剪贴板，检查交给浏览器的文本。
  navigator.clipboard.writeText = async text => { window.__copied = text; };
});
await codexRow.locator('[data-install-copy]').click();
await codexRow.getByText('已复制', { exact: true }).waitFor();
const clip = await page.evaluate(() => window.__copied);
ok(clip === codexCmd, '剪贴板内容与屏幕上的命令**逐字一致**', `剪贴板="${clip}"`);
ok(
  /已复制/.test(await codexRow.locator('[data-install-copy]').innerText()),
  '复制后按钮变成「已复制」（有反馈）'
);

// ── 打开官网：URL 必须是白名单里那一个 ──
const opened = await page.evaluate(() => window.__opened);
await codexRow.locator('[data-install-open]').click();
const opened2 = await page.evaluate(() => window.__opened);
ok(
  opened2.length === opened.length + 1 && opened2[opened2.length - 1] === 'https://github.com/openai/codex',
  '「打开项目页」打开的是白名单内的官方 URL',
  opened2.join(',')
);

// 名片上的重新检测只请求当前 Agent。
const priorProbes = PROBE_HITS;
const profileProbe = page.locator('[data-profile-reprobe]');
ok(await profileProbe.isVisible() && !await codexRow.locator('[data-install-reprobe]').count(),
  '重新检测位于名片操作区，手动安装卡不再重复显示');
await Promise.all([
  page.waitForResponse(r => r.url().endsWith('/api/agents/codex/probe') && r.request().method() === 'POST'),
  profileProbe.click(),
]);
ok(PROBE_HITS === priorProbes, '名片只检测 Codex，没有刷新整个目录');
await page.locator('[data-detail-back]').click();
await page.locator('[data-agent-diag-action="codex"]').filter({ hasText: '安装指引' }).click();
await page.locator('[data-agent-install]:focus').waitFor();
ok((await installCard.locator('[data-install-command]').innerText()).trim() === codexCmd,
  '通讯录行尾与添加目录打开同一条安装指引');

await page.locator('[data-detail-back]').click();
await openCatalog();
await chooseAgent('antigravity');
const agyManaged = page.locator('[data-runtime-id="antigravity"]');
ok(!await installCard.isVisible(), '默认收起手动安装说明');
await agyManaged.locator('[data-runtime-manual] summary').click();
const agyRow = installCard;
ok((await agyRow.getAttribute('data-install-method')) === 'script', 'antigravity 的 method 是 script');
const agyOpen = agyRow.locator('[data-install-open]');
ok(
  (await agyOpen.count()) === 1 && /打开安装页/.test(await agyOpen.innerText()),
  'script 类主按钮是「打开安装页」'
);
ok((await agyRow.locator('[data-install-copy]').count()) === 1, 'script 类次按钮是复制命令');
ok((await agyRow.locator('[data-install-env-warn]').count()) === 0, '本机有 PowerShell 时不出现环境警告');

ok(antigravityDownloads === 0, '查看目录、名片及手动安装说明不自动下载');
await agyManaged.locator('[data-runtime-action="install"]').click();
await agyManaged.locator('[data-runtime-action="cancel"]').waitFor();
ok(antigravityDownloads === 1 && (await agyManaged.innerText()).includes('已下载'),
  '明确安装 Antigravity 后只发一次安装请求并显示进度');
await agyManaged.locator('[data-runtime-action="cancel"]').click();
await agyManaged.getByText('已取消', {exact: true}).waitFor();
ok(await agyManaged.locator('[data-runtime-action="install"]').isVisible(), '取消后可重新安装');

await page.locator('[data-detail-back]').click();
await openCatalog();
await chooseAgent('zcode');
const zcRow = installCard;
ok((await zcRow.getAttribute('data-install-method')) === 'installer', 'zcode 的 method 是 installer');
ok(
  (await zcRow
    .locator('[data-install-open], [data-install-copy], [data-install-open-settings]')
    .count()) === 0,
  '**核实不到官方页时不画按钮**（画一个 404 比不画更糟）'
);
ok(/没有命令行安装方式/.test(await zcRow.innerText()), '但把「为什么没有按钮」说清');

ok(await zcRow.locator(':scope > div.mt-3').count() === 0, '没有主操作的卡片不留空按钮行');

await page.locator('[data-detail-back]').click();
await openCatalog();
await chooseAgent('gemini');
await page.locator('[data-agent-login-guide]:focus').waitFor();
ok(
  (await page.locator('[data-agent-install]').count()) === 0,
  '**反例**：已装未登录的 CLI 不出现获取卡片（否则用户会去重装一个没坏的东西）'
);
ok(await page.locator('[data-agent-detail-col] [data-install-open], [data-agent-detail-col] [data-install-copy], [data-agent-detail-col] [data-runtime-action="install"]').count() === 0,
  '已安装的 Gemini 名片不显示下载、复制安装命令或重新安装按钮');
ok(await page.locator('[data-agent-login-guide]').evaluate(el => el === document.activeElement), '登录指引定位到当前 Agent 的登录说明');

await page.locator('[data-detail-back]').click();
await openCatalog();
await chooseAgent('claude');
const claudeEditor = page.locator('[data-agent-credential-inline]');
await claudeEditor.locator('[data-credential-editor="claude"]').waitFor();
ok(await installCard.getAttribute('data-install-method') === 'key', 'Claude Code 名片说明密钥配置方式');
ok(!await installCard.locator('[data-install-copy]').count(), '密钥类没有复制安装命令的按钮');
ok(
  (await page.locator('[data-agent-install] [data-install-open-settings]').count()) === 0,
  '在名片内填写密钥，无需跳转到设置页'
);
ok(await claudeEditor.evaluate(el => el === document.activeElement), '填写 API 密钥时聚焦当前 Agent 的凭据编辑器');
await claudeEditor.getByRole('button', { name: '添加服务商' }).click();
const claudeKey = claudeEditor.locator('[data-credential-key="claude"] input');
await claudeKey.waitFor();
ok(await claudeKey.isEditable() && await claudeKey.getAttribute('type') === 'password',
  '添加服务商后，可在名片中填写密钥且输入内容受遮挡');

// ============= [4] 控制台 ==============
console.log('\n[4] 控制台');
ok(errors.length === 0, '无控制台错误', errors.slice(0, 3).join(' | ').slice(0, 200));

await browser.close();
server.close();

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} 项失败（共 ${checks.total} 项）：`);
  failures.forEach((f, i) => console.error(`  ${i + 1}. ${f}`));
  process.exit(1);
}
console.log(`\n✓ ${checks.total}/${checks.total} 全部通过`);
