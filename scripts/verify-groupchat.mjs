/**
 * 群聊房间 UI 验证（稳定回归，不打真实后端、不碰真实 Agent）。
 *
 * 覆盖四块：
 *   [1] 群聊头部：PanelHeader 规格 + 成员头像堆叠 + 可编辑群名 + 群设置入口
 *   [2] 多作者气泡：两个 Agent 各按自己的头像与作者名渲染（夹具数据）
 *   [3] 输入框：@ 成员候选、按键插入、指定模型与发送
 *   [4] 真 SSE 流：伪造 /api/group-chat 事件流驱动 useGroupChat，验证
 *       turn 气泡归位、group_note 居中弱化渲染、流式状态收尾
 *
 * ## 三条探针铁律（都是踩过的坑，别改回去）
 *
 * 1. **读正文必须穿透 shadow DOM**。ChatMarkdown 是 web component，气泡
 *    正文在它的 shadowRoot 里，`document.body.innerText` 看不到 —— 拿
 *    innerText 断言气泡内容会全数假失败。用 deepText() 递归走 shadowRoot。
 *
 * 2. **头像不能按 src 正则 `/hermes|opencode/` 找**。Vite 会把 < 4KB 的
 *    资源内联成 data URI（opencode.svg 只有 577B），文件式 URL 只剩
 *    hermes/qoder/workbuddy 这几个大块头。断言「两个作者用了各自的官方
 *    logo」应该比对 img 的 src 值互异，而不是匹配文件名。
 *
 * 3. **group_note 只能用假 SSE 流测**。叙述行只进前端内存不落库，夹具
 *    数据永远造不出 note 行；刷新后重放也不会出现。唯一诚实的测法是
 *    伪造一条带 group_note 的事件流，真的走一遍 useGroupChat。
 */
import { createServer } from 'node:http';
import { readFile, access } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DIST = process.env.CLAB_VERIFY_DIST || join(ROOT, 'dist');
import { resolveChromePath } from './lib/chrome.mjs';
import { pickEnum } from './lib/enum-select.mjs';
const CHROME = resolveChromePath();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
try {
  await access(join(DIST, 'index.html'));
} catch {
  console.error('缺少 dist/index.html，先 npm run build');
  process.exit(2);
}

// ── 夹具 ────────────────────────────────────────────────────────────
const AGENTS = [
  {
    id: 'hermes', name: 'Hermes', vendor: 'Nous Research', kind: 'acp', icon: 'hermes',
    color: '#5F5E5A', description: '多 provider 网关型 Agent',
    capabilities: ['chat', 'code', 'tools', 'image', 'search'],
    status: { availability: 'ready', version: '0.21.6', lastCanary: { state: 'ok', at: new Date().toISOString() } },
  },
  {
    id: 'opencode', name: 'OpenCode', vendor: 'SST', kind: 'cli', icon: 'opencode',
    color: '#10A37F', description: '多 provider CLI',
    capabilities: ['chat', 'code'],
    status: { availability: 'ready', version: '2.0.25' },
  },
];
const GID = 'grp-e2e-1';
const SESSION = {
  id: GID, title: 'Hermes、OpenCode', agent_id: null, kind: 'group',
  // 旧主机仍可能返回已并入智能协作的模式名。
  agent_ids: JSON.stringify(['hermes', 'opencode']), orchestration: 'mention',
  model: '', created_at: new Date().toISOString(),
};
const MESSAGES = [
  {
    id: 'u1', role: 'user', content: '用一句话说明什么是多智能体协作',
    author_agent_id: null, created_at: new Date(Date.now() - 6e4).toISOString(),
  },
  {
    id: 'a1', role: 'assistant', content: '多智能体协作是多个自主 Agent 分工协同完成复杂任务。',
    author_agent_id: 'opencode', model: 'zai/glm-4.7', tokens: 1024,
    created_at: new Date(Date.now() - 4e4).toISOString(),
    blocks: [
      { id: 'skill-run', type: 'tool', toolId: 'read-skill', name: 'Read',
        input: { file_path: 'D:/skills/evidence-check/SKILL.md' }, status: 'completed', startedAt: 1, endedAt: 2 },
      { id: 'skill-failed', type: 'tool', toolId: 'missing-skill', name: 'Skill',
        input: { skill: 'unavailable-skill' }, status: 'failed', startedAt: 2, endedAt: 3, isError: true },
      { id: 'a1-text', type: 'text', text: '多智能体协作是多个自主 Agent 分工协同完成复杂任务。', state: 'done' },
    ],
  },
  {
    id: 'a2', role: 'assistant', content: '补充上一个维度：还可以按层级式、对等式、流水线式分类。',
    author_agent_id: 'hermes', model: null, created_at: new Date().toISOString(),
  },
];

/**
 * 伪造的群聊 SSE 流。
 *
 * 事件形状严格对齐 server/index.ts 的 /api/group-chat 与 useGroupChat 的
 * 消费契约：text/group_note 的载荷字段名分别是 content 和 text（不是
 * delta），turn_done 必须带 messageId 否则前端只做兜底收尾。
 *
 * 场景选 dispatch：同一段流里 hermes 先产出路由判断、随后 opencode 产出
 * 执行正文 —— 正好验证「同一 Agent 多个 turn 按当前 turn 归位」以及
 * group_note 的居中弱化渲染。
 */
const SSE_BODY = [
  { type: 'group_init', sessionId: GID, orchestration: 'dispatch', members: AGENTS, userMessageId: 'u2' },

  // 第一棒：hermes 路由判断
  { type: 'run_start', seq: 1, runId: 'r-h1', sessionId: GID, messageId: 'sse-h1', agentId: 'hermes', model: 'm', phase: 'route' },
  { type: 'block_open', seq: 2, runId: 'r-h1', block: { id: 'h1-b1', type: 'text', text: '', state: 'streaming' } },
  { type: 'block_delta', seq: 3, runId: 'r-h1', blockId: 'h1-b1', channel: 'text', delta: '主控正在判断该交给谁' },
  { type: 'block_close', seq: 4, runId: 'r-h1', blockId: 'h1-b1', state: 'done' },
  { type: 'turn_done', agentId: 'hermes', messageId: 'sse-h1', runId: 'r-h1' },

  { type: 'group_note', text: '路由判断：交给 OpenCode 处理代码问题' },

  // 第二棒：opencode 执行
  { type: 'run_start', seq: 1, runId: 'r-o1', sessionId: GID, messageId: 'sse-o1', agentId: 'opencode', model: 'm', phase: 'work' },
  { type: 'block_open', seq: 2, runId: 'r-o1', block: { id: 'o1-b1', type: 'text', text: '', state: 'streaming' } },
  { type: 'block_delta', seq: 3, runId: 'r-o1', blockId: 'o1-b1', channel: 'text', delta: 'SSE 流式正文渲染成功。' },
  { type: 'block_close', seq: 4, runId: 'r-o1', blockId: 'o1-b1', state: 'done' },
  { type: 'block_open', seq: 5, runId: 'r-o1', block: {
    id: 'o1-skill', type: 'tool', toolId: 'o1-read', name: 'Bash',
    input: { command: 'pwsh -Command "Get-Content D:/skills/source-review/SKILL.md"' },
    output: 'Source review instructions', status: 'completed', startedAt: 1, endedAt: 2,
  } },
  { type: 'turn_done', agentId: 'opencode', messageId: 'sse-o1', runId: 'r-o1', tokens: 1024 },

  { type: 'done' },
].map(e => `data: ${JSON.stringify(e)}\n\n`).join('');

const QUESTION = '请说明什么是多智能体协作';
const RESEARCH_URL = 'https://example.org/original-study';
const RESEARCH_SSE = [
  { type: 'group_init', sessionId: GID, orchestration: 'research', members: AGENTS, userMessageId: 'u3' },
  { type: 'run_start', seq: 1, runId: 'r-report', sessionId: GID, messageId: 'research-report', agentId: 'hermes', phase: 'research-report' },
  { type: 'block_open', seq: 2, runId: 'r-report', block: { id: 'report-text', type: 'text', text: `研究报告已生成。\n\n- [S1 · 原文](${RESEARCH_URL})`, state: 'streaming' } },
  { type: 'block_close', seq: 3, runId: 'r-report', blockId: 'report-text', state: 'done' },
  { type: 'turn_done', agentId: 'hermes', messageId: 'research-report', runId: 'r-report' },
  { type: 'done' },
].map(e => `data: ${JSON.stringify(e)}\n\n`).join('');

const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const f = p === '/' ? 'index.html' : p;
  let file = join(DIST, f), body;
  try {
    body = await readFile(file);
  } catch {
    // SPA 回退：/chat/:id 这类前端路由必须落到 index.html
    file = join(DIST, 'index.html');
    body = await readFile(file);
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });

let chatCalls = 0;
let modeWrites = 0;
let sentReplyTarget;
let sentPermission;
let savedPermission;
const permissionPatch = Promise.withResolvers();
let panelWidth;
let usageRequests = 0;
let researchSent = false;
let researchSaved = false;
let researchContinued = false;
let proposal = null;
let acceptedProposal = '';
let bindings = [
  { key: 'search', label: '检索', agent: 'codex', name: 'Codex', scope: 'default' },
  { key: 'search', label: '检索', agent: 'gemini', name: 'Gemini', scope: 'once' },
];
let groupMemory = '';
const groupFolder = 'D:/fixtures/research-project';
await ctx.route('**/api/**', async route => {
  const url = route.request().url();
  const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
  if (url.endsWith('/api/preferences') && route.request().method() === 'PATCH') {
    panelWidth = route.request().postDataJSON().groupSettingsWidth;
    return json({ ok: true });
  }
  if (url.endsWith('/api/projects')) return json({ projects: [{ name: 'Research', path: groupFolder }] });
  if (url.endsWith('/forwards')) return json({ forwards: [] });
  // 假 SSE 流：完整事件体一次性交付，客户端按 \n\n 分帧消费
  if (url.includes('/api/group-chat/recovery?')) return json(null);
  if (url.includes('/api/group-chat') && route.request().method() === 'POST') {
    chatCalls++;
    const request = route.request().postDataJSON();
    sentReplyTarget = request.replyTarget;
    sentPermission = request.permissionMode;
    researchSent = request.orchestration === 'research';
    return route.fulfill({ status: 200, contentType: 'text/event-stream; charset=utf-8', body: researchSent ? RESEARCH_SSE : SSE_BODY });
  }
  if (url.endsWith('/turn-records/usage')) {
    usageRequests++;
    return json({ rounds: [] });
  }
  if (url.includes('/api/blackboard?')) return json({ state: {
    plan: '核查关键出处', progress: [{ agentId: 'hermes', status: 'done', summary: '已定位原文' }],
    decisions: [], open_questions: [], notes: [], stall_count: 0,
  } });
  if (url.endsWith('/team')) return json({ readiness: { codex: true, gemini: true }, batches: [] });
  if (url.includes('/api/research/')) {
    if (url.endsWith('/assignments')) return json({ proposal, bindings });
    if (url.endsWith('/assignments/remove') && route.request().method() === 'POST') {
      const { scope, key, agent } = route.request().postDataJSON();
      bindings = bindings.filter(binding => binding.scope !== scope || binding.key !== key || binding.agent !== agent);
      return json({ proposal, bindings });
    }
    if (proposal && url.endsWith('/assignments/' + proposal.id + '/accept') && route.request().method() === 'POST') {
      acceptedProposal = proposal.id;
      proposal = null;
      return json({ proposal });
    }
    if (url.endsWith('/task/u3/continue')) researchContinued = route.request().method() === 'POST';
    return json({ active: false, steering: false, paused: false, revision: null, items: [], proposal, task: researchSent ? {
      id: 'u3', goal: '请研究一个可查证的问题', status: researchContinued ? 'complete' : 'partial',
      plan: [{ agentId: 'hermes', subtask: '核查原始数据', acceptance: '证据须注明样本范围' }],
      lanes: [{ agentId: 'hermes', scope: '核查原始数据', evidence: { sources: [{
        url: RESEARCH_URL, title: '原始研究', locator: '表 1', excerpt: '样本范围', finding: '数据来源',
      }], gaps: '' } }],
      review: { assessment: '一份数据', followUp: '核对独立数据', reason: '核验外部一致性', through: 1 },
      reportMessageId: 'research-report',
    } : null });
  }
  if (/\/api\/team-blueprints\/[^/]+\/models$/.test(url)) return json({ defaults: {} });
  if (url.endsWith('/api/agents/opencode/models?refresh=1')) return json({ selectable: true, source: 'manual', models: [] });
  if (url.endsWith('/api/agents/opencode/models/probe')) {
    const [id] = route.request().postDataJSON().models;
    return json({ results: { [id]: { verdict: id === 'invalid' ? 'invalid' : 'ok' } } });
  }
  if (url.endsWith('/api/agents/opencode/models')) return json({ selectable: true,
    models: [{ modelId: 'zai/glm-4.7', name: 'GLM-4.7' }] });
  if (url.endsWith('/api/agents/hermes/models')) return json({ selectable: false, source: 'agent-config',
    defaultModel: 'route-1', models: [{ modelId: 'route-1', name: 'Flash 1017', providerName: 'DeepSeek',
      reasoning: { levels: [{ value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }] } }] });
  if (/\/api\/agents\/[^/]+\/models/.test(url)) return json({ models: [] });
  if (url.includes('/api/agents/probe')) return json({ agents: AGENTS });
  if (/\/api\/agents(\?|$)/.test(url)) return json({ agents: AGENTS });
  if (/\/api\/models/.test(url)) return json({ models: [], defaultModel: null });
  if (/\/api\/sessions\/[^/]+$/.test(url)) {
    // GET 返夹具；PATCH（编排模式持久化）收下即可
    if (route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON();
      if (patch.permissionMode) {
        if (patch.permissionMode === 'bypassPermissions') await permissionPatch.promise;
        savedPermission = SESSION.permission_mode = patch.permissionMode;
      }
      if (patch.orchestration === 'research') researchSaved = true;
      if (patch.orchestration) { modeWrites++; SESSION.orchestration = patch.orchestration; }
      if (typeof patch.groupMemory === 'string') groupMemory = patch.groupMemory;
      if ('cwd' in patch) SESSION.cwd = patch.cwd || null;
      return json({ ok: true });
    }
    return json({ session: SESSION, messages: MESSAGES });
  }
  if (/\/api\/sessions/.test(url)) return json({ sessions: [{ ...SESSION, group_memory: groupMemory }] });
  return json({});
});

const page = await ctx.newPage();
const errors = [];
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(String(e)));

const results = [];
const check = (n, ok, d = '') => {
  results.push({ n, ok });
  console.log(`  ${ok ? '✓' : '✗'} ${n}${d ? ' — ' + d : ''}`);
};

/** 穿透 shadow DOM 的文本收集（铁律 1） */
const DEEP_TEXT = () => {
  const walk = (n, out) => {
    if (!n) return out;
    if (n.nodeType === 3) { const t = n.textContent.trim(); if (t) out.push(t); return out; }
    if (n.shadowRoot) walk(n.shadowRoot, out);
    for (const c of n.childNodes || []) walk(c, out);
    return out;
  };
  return walk(document.body, []).join(' ');
};

await page.goto(`${base}/chat/${GID}`, { waitUntil: 'networkidle' });
await page.getByRole('button', { name: /^群名：Hermes、OpenCode/ }).waitFor({ timeout: 8000 }).catch(async error => {
  console.error('群聊未就绪', new URL(page.url()).pathname, await page.locator('body').innerText().then(value => value.slice(0, 500)), errors);
  await browser.close();
  server.close();
  throw error;
});

// ── [1] 群聊头部 ────────────────────────────────────────────────────
console.log('\n[1] 群聊头部');
check('标题显示群名', await page.locator('text=Hermes、OpenCode').count() > 0);
const groupHeaderRow = page.locator('.group-chat-row');
const headerActions = groupHeaderRow.locator('[data-panel-header-actions]');
const detailsButton = headerActions.getByRole('button', { name: '会话详情', exact: true });
check('群名后没有人数和在线数按钮', !await groupHeaderRow.locator('[data-chat-status], [data-group-settings-entry="members"]').count()
  && !/2\s*人|2\s*在线/.test(await groupHeaderRow.innerText()));
const groupSettingsButton = groupHeaderRow.getByRole('button', { name: '群聊设置', exact: true });
check('群聊右上角用三点打开群聊设置，窗口标题栏保留原有开关',
  await groupSettingsButton.locator('svg').isVisible() && !(await groupSettingsButton.innerText()).trim() &&
  await page.locator('[data-titlebar] button[data-chat-more][data-right-panel-toggle]').count() === 1);
check('群聊顶栏不重复显示转发会话', await page.locator('.group-chat-row [data-chat-handoff]').count() === 0);
const forwardDialog = page.locator('[data-handoff-dialog]');
await page.locator('[data-conversation-item="' + GID + '"]').click({ button: 'right' });
await page.getByRole('menuitem', { name: '转发会话', exact: true }).click();
await forwardDialog.waitFor();
check('右键菜单打开整场群聊的转发窗口', await forwardDialog.getByText('转发会话', { exact: true }).isVisible() &&
  await forwardDialog.locator('.handoff-source blockquote').count() === 0);
await page.keyboard.press('Escape');
await forwardDialog.waitFor({ state: 'hidden' });
await page.locator('[data-conversation-item="' + GID + '"]').click({ button: 'right' });
await page.getByRole('menuitem', { name: '永久删除群聊', exact: true }).click();
const deleteGroup = page.getByRole('dialog', { name: '永久删除群聊' });
await deleteGroup.waitFor();
check('群聊右键删除仍要求确认会话名称', (await deleteGroup.innerText()).includes(SESSION.title));
await deleteGroup.getByRole('button', { name: '取消' }).click();
await deleteGroup.waitFor({ state: 'hidden' });
// 建群和已有群使用同一套分类，切换方式只更新自动生成的群名。
await page.getByRole('button', { name: '新建', exact: true }).click();
await page.locator('[data-start-group]').click();
const createGroup = page.locator('[data-new-group-dialog]');
await createGroup.waitFor();
const groupMethod = createGroup.locator('[data-group-method]');
const groupTitle = createGroup.getByRole('textbox', { name: '群名称（选填）' });
check('建群使用四种协作方式', (await createGroup.locator('[data-group-preset]').evaluateAll(nodes=>nodes.map(n=>n.dataset.groupPreset))).join() === 'dispatch,broadcast,review,research' && !await groupMethod.count());
const creationReview=createGroup.getByRole('switch',{name:'独立验收'});
await creationReview.click();
check('自动协作可以单独开启验收',await creationReview.isChecked());
if (process.env.CLAB_CAPTURE_SETTINGS) await createGroup.screenshot({ path: '.render-check/group-create.png' });
await createGroup.getByRole('button',{name:'高级设置'}).click();
await pickEnum(groupMethod,'leader');
check('建群固定分工沿用验收偏好',await creationReview.isChecked() && await groupTitle.inputValue()==='分工与验收');
await pickEnum(groupMethod,'debate');
check('建群高级设置保留正反辩论',await groupMethod.getAttribute('data-value')==='debate' && !await creationReview.count());
await createGroup.locator('[data-group-preset="broadcast"]').click();
check('独立作答不必再选子类型',!await groupMethod.count());
await groupTitle.fill('论文讨论组');
await createGroup.locator('[data-group-preset="review"]').click();
await pickEnum(groupMethod, 'blind-review');
check('切换评审方式保留手填群名', await groupMethod.getAttribute('data-value') === 'blind-review' && await groupTitle.inputValue() === '论文讨论组');
await createGroup.locator('[data-group-preset="dispatch"]').click();
check('返回自动协作保留验收偏好', !await groupMethod.count() && await creationReview.isChecked());
await createGroup.getByRole('button', { name: '取消', exact: true }).click();
await createGroup.waitFor({ state: 'detached' });
check('收起时不显示群配置', await page.locator('[data-group-announcement], [data-member-panel-collapsed]').count() === 0);
const h1 = await page.locator('h1').first().evaluate(el => {
  const cs = getComputedStyle(el);
  return { fontSize: cs.fontSize, fontWeight: cs.fontWeight };
}).catch(() => null);
check('标题字号/字重符合 PanelHeader 规范（16px/600，compact 单行）',
  !!h1 && h1.fontSize === '16px' && h1.fontWeight === '600', JSON.stringify(h1));

// 头像堆叠：两个成员都是真实图片且互异（铁律 2：不按文件名匹配，比 src 值）
const stack = await page.evaluate(() => {
  const out = { hermes: null, opencode: null };
  for (const img of document.querySelectorAll('img')) {
    const title = img.closest('[title]')?.getAttribute('title') || '';
    if (title.startsWith('Hermes') && !out.hermes) out.hermes = img.getAttribute('src');
    if (title.startsWith('OpenCode') && !out.opencode) out.opencode = img.getAttribute('src');
  }
  return out;
});
check('头部堆叠里 Hermes 头像是真实图片', !!stack.hermes, String(stack.hermes).slice(0, 40));
check('头部堆叠里 OpenCode 头像是真实图片', !!stack.opencode, String(stack.opencode).slice(0, 40));
check('两个成员的 logo 互不相同（data URI 也参与比对）',
  !!stack.hermes && !!stack.opencode && stack.hermes !== stack.opencode);

// 核对侧栏占位和窄屏下的实际布局。
const settingsTrigger = page.locator('[data-titlebar] [data-right-panel-toggle]');
const settings = page.locator('[data-group-settings] aside');
const invite = settings.locator('[data-settings-invite-toggle]');
const rename = groupHeaderRow.locator('.group-chat-name');
const headerState = () => groupHeaderRow.evaluate(row => {
  const name = row.querySelector('.group-chat-name');
  return {
    name: getComputedStyle(name).backgroundColor,
    pencil: getComputedStyle(name.querySelector('svg')).opacity,
  };
});
await page.mouse.move(0, 0);
const idle = await headerState();
await rename.hover();
const nameHover = await headerState();
check('悬停群名显示编辑图标', nameHover.name !== idle.name && idle.pencil === '0' && nameHover.pencil === '1');
await rename.press('Tab');
const meter = headerActions.getByRole('button', { name: '上下文与用量', exact: true });
check('Tab 从群名进入上下文与用量', await meter.evaluate(el => el === document.activeElement));
await meter.press('Tab');
check('用量后是会话详情', await detailsButton.evaluate(el => el === document.activeElement));
await rename.click();
await groupHeaderRow.getByRole('textbox', { name: '群聊名称' }).press('Escape');
check('点击群名仍可单独改名', await rename.isVisible() && !await settings.isVisible());
await groupSettingsButton.click();
await invite.waitFor();
check('已验证和仅本机就绪的群成员都显示在线',
  await settings.locator('[data-settings-member]').getByText('在线', { exact: true }).count() === 2);
check('点击三点后显示群成员和邀请入口，两个设置开关同步展开',
  await invite.isVisible() && await settings.count() === 1 &&
  await groupSettingsButton.getAttribute('aria-expanded') === 'true' && await settingsTrigger.getAttribute('aria-expanded') === 'true');
check('成员人数保留在群聊设置中', await settings.getByRole('heading', { name: /群聊成员\s*2/ }).isVisible());
await page.keyboard.press('Escape');
await settings.waitFor({ state: 'detached' });
check('Esc 回焦到群聊设置按钮', await groupSettingsButton.evaluate(el => document.activeElement === el));
await groupSettingsButton.press('Enter');
await settings.locator('[data-clear-messages]').waitFor();
await groupSettingsButton.click();
await settings.waitFor({ state: 'detached' });
check('右上角设置支持键盘打开和原位收起', await settingsTrigger.getAttribute('aria-expanded') === 'false');
check('群聊顶栏右侧依次为上下文与用量、会话详情和群聊设置', await headerActions.locator('button').count() === 3 &&
  await headerActions.locator('button').first().getAttribute('aria-label') === '上下文与用量' &&
  await headerActions.locator('button').nth(1).getAttribute('aria-label') === '会话详情' &&
  await headerActions.locator('button').last().getAttribute('aria-label') === '群聊设置' &&
  !await page.locator('[data-titlebar] [data-thread-panel-toggle]').count());
const collaborationDialog = page.getByRole('dialog', { name: '智能体协作', exact: true });
const modeSelect = collaborationDialog.getByRole('combobox', { name: '协作方式' });
const modeLink = page.locator('[data-group-mode-link]');
check('输入框保留唯一的智能体协作入口', await page.getByRole('button', { name: '智能体协作', exact: true }).count() === 1 &&
  await modeLink.isVisible());
const groupEffort = page.locator('[data-group-controls] [data-model-effort]');
check('跟随助手时按实际模型显示推理档位', await groupEffort.innerText() === '默认');
await groupEffort.click();
check('直接点档位时显示当前模型的原生推理等级', await page.locator('[data-reasoning-slider]').getAttribute('max') === '2' &&
  await page.locator('[data-back-to-models]').innerText() === 'Flash 1017');
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');
for (const width of [936, 597, 390, 320]) {
  await page.setViewportSize({ width, height: 850 });
  await page.waitForFunction(narrow =>
    !!document.querySelector('.group-chat-row [aria-label="返回消息列表"]') === narrow, width < 900);
  const aligned = await page.locator('[data-group-controls]').evaluate(row => {
    const center = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
    const sender = row.closest('t-chat-sender');
    const send = sender.shadowRoot.querySelector('.t-chat__input__actions');
    const permission = sender.querySelector('[data-permission-mode-select] .t-input__inner');
    const text = [...row.querySelectorAll('.group-coordinator-label, .truncate, .group-composer-settings span, [data-model-effort]')];
    const box = selector => row.querySelector(selector).getBoundingClientRect();
    const icon = box('[data-coordinator-model] [data-avatar-frame]');
    const visible = items => items.filter(el => el.getBoundingClientRect().width > 0);
    return row.scrollWidth <= row.clientWidth + 1 &&
      box('[data-coordinator-picker] [data-avatar-frame]').right < icon.left && icon.right <= box('[data-model-effort]').left &&
      visible([send, ...row.querySelectorAll('[data-avatar-frame], svg'), ...text]).every(el => Math.abs(center(el) - center(row)) <= 0.5) &&
      visible(text).every(el => getComputedStyle(el).lineHeight === getComputedStyle(permission).lineHeight);
  });
  check(`窗口 ${width}px 时群聊图标、文字和发送按钮与工具栏末行居中对齐`, aligned);
  check(`窗口 ${width}px 时发送前能看到协作方式`, await modeLink.innerText() === '自动协作' &&
    await modeLink.locator('span').evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1));
  const layout = await groupHeaderRow.evaluate(row => {
    const box = el => el.getBoundingClientRect();
    const { left, right } = box(row);
    const identity = box(row.querySelector('[data-panel-header-title]'));
    const actions = box(row.querySelector('[data-panel-header-actions]'));
    const name = box(row.querySelector('.group-chat-name > span'));
    const overlap = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 &&
      a.top < b.bottom - 1 && a.bottom > b.top + 1;
    return {
      fits: [identity, actions, name].every(rect => rect.left >= left - 1 && rect.right <= right + 1),
      clear: !overlap(identity, actions) && !overlap(name, actions),
      name: name.width,
    };
  });
  check(`窗口 ${width}px 时群名和操作互不遮挡`,
    layout.fits && layout.clear && layout.name >= 24, JSON.stringify(layout));

  await detailsButton.click();
  const detailMenu = page.locator('#conversation-details');
  await detailMenu.getByRole('searchbox').waitFor();
  const menuBox = await detailMenu.boundingBox();
  const anchorBox = await detailsButton.boundingBox();
  const nameBox = await rename.boundingBox();
  check(`窗口 ${width}px 的会话详情位于按钮下方且未越界`, menuBox && anchorBox &&
    menuBox.x >= 0 && menuBox.x + menuBox.width <= width + 1 &&
    menuBox.y >= anchorBox.y + anchorBox.height && menuBox.y >= nameBox.y + nameBox.height &&
    menuBox.y + menuBox.height <= 850, JSON.stringify(menuBox));
  await detailsButton.click();
  await detailMenu.waitFor({ state: 'detached' });
  await groupSettingsButton.press('Enter');
  await invite.waitFor();
  check(`窗口 ${width}px 时可用键盘打开群聊设置并看到成员区`, await invite.isVisible() &&
    await settings.getByRole('button', { name: '关闭群聊设置' }).evaluate(el => document.activeElement === el));
  await settings.getByRole('button', { name: '关闭群聊设置' }).click();
  await groupSettingsButton.click();
  check(`窗口 ${width}px 时群设置只保留清空消息，不重复删除群聊`,
    await settings.locator('[data-clear-messages]').count() === 1 &&
    await settings.getByText(/退出群聊|永久删除|删除会话/).count() === 0);
  check(`窗口 ${width}px 时群设置没有重复的协作入口`,
    await settings.locator('[data-group-announcement], [data-orchestration-menu], [data-chat-workflow]').count() === 0);
  check('群设置不重复放置群协调人', !await settings.locator('[data-group-reply-setting]').count());
  await settingsTrigger.click();
  await settings.waitFor({ state: 'detached' });
  await modeLink.click();
  const ownerSetting = collaborationDialog.locator('[data-group-reply-setting]');
  const defaultModels = collaborationDialog.getByRole('region',{name:'成员与模型'});
  await defaultModels.getByRole('button',{name:'Hermes 的本群默认模型'}).waitFor();
  check(`窗口 ${width}px 时成员默认模型保持展开`,await defaultModels.locator('[data-group-default-model]').count()===2 &&
    await defaultModels.locator('summary').count()===0);
  if (width===936 && process.env.CLAB_CAPTURE_SETTINGS) await collaborationDialog.screenshot({path:'.tmp/clab-member-models.png',animations:'disabled'});
  const ownerSelect = ownerSetting.getByRole('combobox', {name:'群协调人',exact:true});
  check('协调人选择框在协作面板内',await ownerSetting.evaluate(el=>{
    const field=el.querySelector('[data-group-reply-owner]').getBoundingClientRect(), box=el.getBoundingClientRect();
    return field.left>=box.left-1 && field.right<=box.right+1;
  }));
  await ownerSelect.press('ArrowDown');
  const ownerMenu = ownerSetting.getByRole('listbox', { name: '群协调人', exact: true });
  await ownerMenu.waitFor();
  const ownerMenuFits = await ownerMenu.evaluate(list => {
    const { top, left, right, bottom } = list.getBoundingClientRect();
    return list.matches(':popover-open') && top >= 0 && left >= 0 && right <= innerWidth && bottom <= innerHeight;
  });
  await page.keyboard.press('Escape');
  await ownerMenu.waitFor({ state: 'hidden' });
  check(`窗口 ${width}px 时群协调人菜单完整显示并可用键盘关闭`,
    ownerMenuFits && await ownerSelect.evaluate(node => document.activeElement === node));
  await modeSelect.press('ArrowDown');
  const menu = collaborationDialog.getByRole('listbox', { name: '协作方式' });
  await menu.waitFor();
  const menuLayout = await menu.evaluate(list => {
    const box = list.getBoundingClientRect();
    return {
      options: list.querySelectorAll('[role="option"]').length,
      topLayer: list.matches(':popover-open'),
      fits: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
    };
  });
  check(`窗口 ${width}px 时协作菜单在视口内且只展示四类方式`, menuLayout.fits && menuLayout.topLayer && menuLayout.options === 4, JSON.stringify(menuLayout));
  if (width === 936) {
    const appearance = await menu.evaluate(node => {
      const root = document.documentElement;
      const lit = getComputedStyle(node).backgroundColor;
      const original = root.classList.contains('dark');
      root.classList.toggle('dark', !original);
      const other = getComputedStyle(node).backgroundColor;
      root.classList.toggle('dark', original);
      return { lit, other, outline: getComputedStyle(node).outlineStyle };
    });
    check('菜单表面随主题变化并用选项高亮表示焦点', appearance.lit !== appearance.other && appearance.outline === 'none', JSON.stringify(appearance));
  }
  if (width === 936 && process.env.CLAB_CAPTURE_SETTINGS) {
    const [dialogBox, menuBox] = await Promise.all([collaborationDialog.boundingBox(), menu.boundingBox()]);
    const x = Math.max(0, Math.floor(Math.min(dialogBox.x, menuBox.x)) - 12);
    const y = Math.max(0, Math.floor(Math.min(dialogBox.y, menuBox.y)) - 12);
    const right = Math.min(width, Math.ceil(Math.max(dialogBox.x + dialogBox.width, menuBox.x + menuBox.width)) + 12);
    const bottom = Math.min(850, Math.ceil(Math.max(dialogBox.y + dialogBox.height, menuBox.y + menuBox.height)) + 12);
    await page.screenshot({ path: '.render-check/collaboration-settings.png', clip: { x, y, width: right - x, height: bottom - y } });
  }
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  check('Esc 关闭菜单并回焦协作模式', await modeSelect.evaluate(node => document.activeElement === node));
  if (width === 320) {
    await collaborationDialog.getByRole('button',{name:'高级设置'}).click();
    const method = collaborationDialog.getByRole('combobox', { name: '指定方式' });
    await method.click();
    const methodList = collaborationDialog.getByRole('listbox', { name: '指定方式' });
    check('窄屏指定方式菜单可见且没有重复的验收方式', await methodList.evaluate(list => {
      const box = list.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && list.querySelectorAll('[role="option"]').length === 6;
    }));
    await page.keyboard.press('Escape');
    await collaborationDialog.getByRole('button',{name:'返回协作设置'}).click();
  }
  await page.keyboard.press('Escape');
  await collaborationDialog.waitFor({ state: 'hidden' });
}
await page.setViewportSize({ width: 1440, height: 900 });
await settingsTrigger.click();
const resizer = page.getByRole('separator', { name: /调整群聊设置宽度/ });
const panelStart = await settings.boundingBox();
const grip = await resizer.boundingBox();
await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
await page.mouse.down();
await page.mouse.move(grip.x + grip.width / 2 - 96, grip.y + grip.height / 2, { steps: 8 });
await page.mouse.up();
check('从左边缘拖宽群聊设置', Math.round((await settings.boundingBox()).width - panelStart.width) === 96);
await page.waitForResponse(response => response.url().endsWith('/api/preferences') && response.request().method() === 'PATCH');
check('松手后同步侧栏宽度', panelWidth === Math.round(panelStart.width + 96));
const workspace = settings.getByRole('button', { name: /工作目录/ });
await workspace.click();
await settings.getByRole('button', { name: '选择已有项目' }).click();
await settings.getByRole('searchbox', { name: '搜索项目或路径' }).fill(groupFolder);
await settings.getByRole('list', { name: '已有项目' }).getByRole('button').first().click();
await settings.getByRole('button', { name: '保存文件夹' }).click();
await settings.getByText('research-project', { exact: true }).waitFor();
check('选择项目后绑定群的工作目录', SESSION.cwd === groupFolder);
await page.reload();
await settingsTrigger.click();
await workspace.click();
const folderInput = settings.getByRole('textbox', { name: '原主机文件夹' });
check('刷新后保留主机完整路径', await folderInput.inputValue() === groupFolder);
const isolation = settings.getByRole('combobox', { name: '并行写代码时分开目录' });
await pickEnum(isolation, 'off');
check('在工作目录里关闭独立目录', await isolation.getAttribute('data-value') === 'off');
await pickEnum(isolation, 'auto');
check('可恢复自动选择独立目录', await isolation.getAttribute('data-value') === 'auto');
await folderInput.fill('');
await settings.getByRole('button', { name: '解除绑定' }).click();
await settings.getByText('未绑定', { exact: true }).first().waitFor();
check('解除绑定提交给主机', SESSION.cwd === null);
await settingsTrigger.click();
await settings.waitFor({ state: 'detached' });
check('顶栏不再挂轮次记录弹窗入口', await page.getByRole('button', { name: '轮次记录', exact: true }).count() === 0);
check('普通群聊不显示旧任务卡和归档操作',
  await page.locator('[data-blackboard-bar],.tc-round-board,.tc-round-actions').count() === 0);


// ── [2] 多作者气泡（夹具） ───────────────────────────────────────────
console.log('\n[2] 多作者气泡');
const rows = await page.evaluate(() => {
  const deep = (n, out) => {
    if (!n) return out;
    if (n.nodeType === 3) { const t = n.textContent.trim(); if (t) out.push(t); return out; }
    if (n.shadowRoot) deep(n.shadowRoot, out);
    for (const c of n.childNodes || []) deep(c, out);
    return out;
  };
  /* 用 data 钩子而不是宽度类名。原来写的是
     `div.flex.flex-col.gap-6.max-w-3xl.mx-auto`，容器宽度一改成
     `max-w-[800px]` 就匹配不到 —— rows 变成 []，于是「作者名标签 /
     正文 / 头像」六条一起红，但报错只显示「未找到」，看不出是选择器过期。 */
  const list = document.querySelector('[data-msg-list]');
  if (!list) return [];
  return Array.from(list.children).map(row => {
    /* A115 续：叙述行按 data-note 锚点认（A55 起它就是 `<div data-note>`，
       不再有 span.rounded-full 药丸）。这里**不能**再写
       `:scope > span.rounded-full` —— A115 给用户消息加了 UserAvatar，
       它正是一颗 span.rounded-full，于是用户整行会被误判成叙述行、
       label 为 undefined，「用户气泡在右侧」一条必红。写错的迹象很隐蔽：
       红的是另一条断言，看不出是解析器把行分错了类。 */
    if (row.matches('[data-note]')) return { kind: 'note', text: row.textContent, centered: row.classList.contains('justify-center') };
    const col = row.querySelector(':scope > div.flex.flex-col');
    if (!col) return { kind: 'other', classes: row.className };
    // A35：作者名从「气泡列内的一行小字」提到了消息头部（logo 后面），
    // 所以标签要从 [data-msg-header] 里读；用户行没有头部，标签仍为 null。
    const header = row.querySelector(':scope > [data-msg-header]');
    const label = (header
      ? header.querySelector('[data-msg-agent]')?.textContent
      : col.querySelector(':scope > span.text-caption')?.textContent)?.trim() ?? null;
    const text = deep(col, []).join(' ');
    const img = row.querySelector('img');
    return {
      kind: 'msg',
      classes: row.className,
      label,
      text,
      avatarSrc: img ? img.getAttribute('src') : null,
    };
  });
});
const byLabel = rows.filter(r => r.kind === 'msg');
const oc = byLabel.find(r => r.label === 'OpenCode');
const hm = byLabel.find(r => r.label === 'Hermes');
const usr = byLabel.find(r => r.label === null);
check('OpenCode 气泡带作者名标签', !!oc);
check('OpenCode 气泡正文正确（穿透 shadow DOM 读取）',
  !!oc && /多智能体协作是多个自主 Agent/.test(oc.text), oc?.text?.slice(0, 30));
check('Hermes 气泡带作者名标签', !!hm);
check('Hermes 气泡正文正确',
  !!hm && /补充上一个维度/.test(hm.text), hm?.text?.slice(0, 30));
check('两个作者的 logo 互不相同',
  !!oc && !!hm && !!oc.avatarSrc && !!hm.avatarSrc && oc.avatarSrc !== hm.avatarSrc);
check('用户气泡在右侧且不带作者标签',
  !!usr && /flex-row-reverse/.test(usr.classes || '') && /多智能体协作/.test(usr.text || ''));
const footer = page.locator('#msg-a1 .tc-actions-assistant');
await page.mouse.move(1, 1);
await footer.waitFor();
await page.waitForFunction(() => getComputedStyle(document.querySelector('#msg-a1 .tc-actions-assistant')).opacity === '0');
await page.locator('#msg-a1 :is([data-flow-answer], .tc-bubble-assistant)').last().hover();
await page.waitForFunction(() => getComputedStyle(document.querySelector('#msg-a1 .tc-actions-assistant')).opacity === '1');
check('悬停只显示这条回复的操作、用量和时间', await footer.evaluate(el =>
  el.querySelector('[data-usage]')?.textContent === '1.0k tokens' && !!el.querySelector('[data-msg-time]') &&
  !!el.querySelector('.tc-act-btn') && getComputedStyle(el).flexWrap === 'nowrap') &&
  await page.locator('#msg-a2 .tc-actions-assistant').evaluate(el => getComputedStyle(el).opacity === '0'));
await footer.getByRole('button', { name: '转发', exact: true }).click();
await forwardDialog.waitFor();
check('悬停操作栏仍能单独转发这条回复', await forwardDialog.getByText('转发这条消息', { exact: true }).isVisible() &&
  await forwardDialog.locator('.handoff-source blockquote').innerText() === MESSAGES[1].content);
await page.keyboard.press('Escape');
await forwardDialog.waitFor({ state: 'hidden' });
await page.mouse.move(1, 1);
await page.waitForFunction(() => getComputedStyle(document.querySelector('#msg-a1 .tc-actions-assistant')).opacity === '0');

// ── [3] 输入框 ──────────────────────────────────────────────────────
console.log('\n[3] 输入框');
const ta = page.locator('t-chat-sender textarea').first();
const modelTrigger = page.locator('[data-group-model-trigger]');
check('群聊输入框不常驻点名和协作模式选择器', await modelTrigger.count() === 0);
await ta.fill('@');
const mentionOptions = page.getByRole('listbox', { name: '可提及的群成员' });
check('输入 @ 时列出两个成员', (await mentionOptions.getByRole('option').count()) === 2);
await ta.fill('请 @Open');
await mentionOptions.getByRole('option', { name: 'OpenCode' }).waitFor();
check('按名称过滤可提及成员', (await mentionOptions.getByRole('option').count()) === 1);
await ta.press('Enter');
check('回车插入提及且没有发送', (await ta.inputValue()) === '请 @OpenCode ' && chatCalls === 0);
const turnScope = page.locator('[data-group-this-turn]');
check('本轮点名替换协调人，不显示群默认模型选择器', (await turnScope.innerText()).includes('OpenCode') &&
  !await page.locator('[data-coordinator-picker],[data-coordinator-model]').count());
await ta.fill('@OpenCode @Hermes 一起检查');
check('点名多人只显示分别回复的人数', (await turnScope.innerText()).includes('2 人分别回复'));
await ta.fill('hello@opencode.example');
check('取消点名后恢复协调人', await page.locator('[data-coordinator-picker]').count()===1 && !await turnScope.count());
check('输入邮箱时不显示提及候选', !(await mentionOptions.isVisible()));
check('群聊不再显示单独的 @ 按钮', !await page.getByRole('button', { name: '提及群成员', exact: true }).count());
await ta.fill('@');
await mentionOptions.waitFor();
await mentionOptions.getByRole('option', { name: 'Hermes' }).click();
check('点击候选只插入点名', (await ta.inputValue()) === '@Hermes ' && !await modelTrigger.count());
const modelMenu = page.locator('[data-composer-mentions]');
const mentionFromAvatar = async (avatar, name) => {
  await avatar.click({button:'right'});
  await page.getByRole('menuitem', { name: '@ ' + name, exact: true }).click();
};
const openCodeAvatar = page.locator('#msg-a1 [data-group-mention-avatar="opencode"]');
await ta.fill('核对方案');
await openCodeAvatar.click({button:'right'});
await page.getByRole('menuitem', { name: '@ OpenCode', exact: true }).waitFor();
if (process.env.CLAB_CAPTURE_MENTIONS) await page.locator('[data-chat-page]').screenshot({path:'.render-check/group-avatar-mention.png'});
await page.keyboard.press('Escape');
check('取消头像点名不会改变草稿', await ta.inputValue() === '核对方案');
await mentionFromAvatar(openCodeAvatar, 'OpenCode');
check('右键消息头像只在草稿中点名，不发送', await ta.inputValue() === '@OpenCode 核对方案' && !chatCalls);
check('头像点名后可以直接接着输入', await ta.evaluate(el =>
  new Promise(resolve => requestAnimationFrame(() => resolve(el.matches(':focus'))))));
await mentionFromAvatar(openCodeAvatar, 'OpenCode');
check('重复右键点名不重复插入也不取消', await ta.inputValue() === '@OpenCode 核对方案');
await groupSettingsButton.click();
await mentionFromAvatar(settings.locator('[data-group-mention-avatar="hermes"]'), 'Hermes');
await settings.waitFor({state:'hidden'});
check('群成员头像也能点名，保留其他点名和草稿', await ta.inputValue() === '@OpenCode @Hermes 核对方案' && !chatCalls);
await ta.fill('＠');
await modelMenu.getByRole('button', { name: '选择 Hermes 的模型' }).click();
await modelMenu.getByRole('button', { name: '返回成员列表' }).click();
check('全角点名也可选择模型并返回', await mentionOptions.isVisible() && await ta.inputValue() === '＠');
await modelMenu.getByRole('button', { name: '选择 Hermes 的模型' }).click();
const defaultModel = modelMenu.getByRole('button', { name: /默认模型.*Flash 1017/ });
await defaultModel.waitFor();
check('群聊只读模型能从服务商识别图标，且没有额外可选行',
  await defaultModel.locator('[data-brand-avatar-mono]').isVisible() && await modelMenu.locator('.group-composer-option').count() === 1);
await defaultModel.click();
check('默认模型插入成员并关闭候选', await ta.inputValue() === '@Hermes ' && !await modelMenu.isVisible());
await ta.fill('@Hermes @');
check('再次输入 @ 可查看本轮成员模型', await modelMenu.getByRole('button', {name:'选择 Hermes 的模型'}).locator('[data-brand-avatar-mono]').isVisible());
await ta.fill('@OpenCode 测试 @');
check('删除点名同时清除相应本轮模型', !await modelMenu.getByRole('button', {name:'选择 Hermes 的模型'}).locator('[data-brand-avatar-mono]').count());
await modelMenu.getByRole('button', { name: '选择 OpenCode 的模型' }).click();
await modelMenu.getByRole('button', { name: '刷新模型' }).click();
await modelMenu.locator('[data-model-manual-entry]').click();
const manualId = modelMenu.locator('[data-model-manual-input]');
await manualId.fill('invalid');
await manualId.press('Enter');
await modelMenu.locator('[data-model-manual-msg]').waitFor();
check('无效模型不能强制使用，不发送消息', !await modelMenu.locator('[data-model-manual-force]').count() && !chatCalls);
await manualId.fill('manual-test');
await manualId.press('Enter');
await modelMenu.waitFor({state:'hidden'});
check('刷新后支持手填与校验，保留点名、草稿', (await ta.inputValue()).trim() === '@OpenCode 测试' && !chatCalls);
await ta.fill('@OpenCode 测试 @');
await modelMenu.getByText('manual-test',{exact:true}).waitFor();
await ta.fill('@');
await modelMenu.getByRole('button', { name: '选择 OpenCode 的模型' }).click();
await modelMenu.getByRole('button', { name: 'GLM-4.7' }).click();
await ta.fill('@OpenCode @');
const chosenModel = modelMenu.getByRole('button', { name: '选择 OpenCode 的模型' });
if (process.env.CLAB_CAPTURE_MENTIONS) await page.locator('[data-chat-page]').screenshot({path:'.render-check/group-typed-mention.png'});
check('选定模型在候选菜单显示名称及图标', await chosenModel.getByText('GLM-4.7', {exact:true}).isVisible() &&
  await chosenModel.locator('[data-brand-avatar]').isVisible());
await chosenModel.click();
await modelMenu.getByRole('button', { name: 'GLM-4.7' }).click();
await ta.fill((await ta.inputValue()) + QUESTION);

// ── [4] 真 SSE 流驱动 useGroupChat ──────────────────────────────────
console.log('\n[4] 真 SSE 流（发一条消息）');
check('选择模型同时点名', await ta.inputValue() === '@OpenCode ' + QUESTION);
await page.locator('[data-permission-mode-select] .clab-chip-select').click();
await page.locator('.permission-select-popup:visible').getByText('完全访问', { exact: true }).click();
await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last()
  .click({ timeout: 5000 }).catch(e => check('点击发送', false, String(e).slice(0, 80)));

check('群聊权限仍在保存时不抢先派发', chatCalls === 0);
permissionPatch.resolve();
// 等本轮正文出现且状态行收起。
await page.waitForFunction(() => {
  const walk = (n, out) => {
    if (!n) return out;
    if (n.nodeType === 3) { const t = n.textContent.trim(); if (t) out.push(t); return out; }
    if (n.shadowRoot) walk(n.shadowRoot, out);
    for (const c of n.childNodes || []) walk(c, out);
    return out;
  };
  const text = walk(document.body, []).join(' ');
  return text.includes('SSE 流式正文渲染成功。') &&
    document.querySelector('#msg-sse-o1') && !document.querySelector('#msg-sse-o1 [data-stream-status]');
}, undefined, { timeout: 10000 });

const full = await page.evaluate(DEEP_TEXT);
check('群聊点名按已保存的完全访问权限发出', savedPermission === 'bypassPermissions' && sentPermission === savedPermission);
check('真的打了 /api/group-chat', chatCalls === 1, `${chatCalls} 次`);
check('点名发送不回写群协作模式', modeWrites === 0);
check('发送携带明确的成员及模型', sentReplyTarget?.agentId === 'opencode' && sentReplyTarget?.modelId === 'zai/glm-4.7');
check('发送后清除本轮点名', !await modelTrigger.count() && await ta.inputValue() === '');
await ta.fill('@');
check('发送后不沿用此前指定的模型', await chosenModel.innerText() === '模型');
await ta.fill('');
check('用户消息即时回显', full.includes(QUESTION));
check('hermes turn 气泡出现（作者 Hermes）',
  /Hermes/.test(full) && /主控正在判断该交给谁/.test(full));
/* 叙述行当前是 `<div data-note>` + `· 文案` 的 caption（A55 前后从
   `span.rounded-full` 的「药丸」改成了行内小字）。原来按
   `div.flex.justify-center.py-0\\.5` + `:scope > span.rounded-full` 找，
   两个类名都不在了 —— 所以这条一直报「未找到」。改锚 data 钩子。 */
const notes = await page.evaluate(() => {
  const out = [];
  for (const row of document.querySelectorAll('[data-note]')) {
    out.push({
      text: row.textContent || '',
      centered: row.classList.contains('justify-center'),
      inList: !!row.closest('[data-msg-list]'),
    });
  }
  return out;
});
const note = notes.find(n => /路由判断/.test(n.text));
check('group_note 渲染为居中的叙述行', !!note && note.centered, note ? `centered=${note.centered}` : '未找到');
check('group_note 落在消息列表里（不是浮在别处）', !!note && note.inList);
check('叙述行无装饰圆点', !!note && !/^\s*·/.test(note.text), note?.text?.trim().slice(0, 20));
check('group_note 不是气泡',
  (await page.locator('.tc-msg-assistant:has-text("路由判断")').count()) === 0);
check('opencode turn 气泡正文正确', /SSE 流式正文渲染成功。/.test(full));
check('流式结束后状态行收起',
  (await page.locator('#msg-sse-o1 [data-stream-status]').count()) === 0);
const sentUsage = page.locator('#msg-sse-o1 .tc-actions-assistant [data-usage]');
await sentUsage.waitFor();
check('流式结束后仅显示本条消息用量', await sentUsage.textContent() === '1.0k tokens');
check('不再加载或显示本轮详情', usageRequests === 0 && !await page.locator('[data-group-turn-usage]').count()
  && !await page.getByText('本轮详情', { exact: true }).count());

// 发送后输入框必须清空。
// 群聊走的是 useGroupChat，不经过 useChat 的 setInputValue('') ——
// 早先漏了这一步，指令发出去还留在框里，用户以为没发成功又按一次回车。
const afterSend = await ta.inputValue().catch(() => '<读不到>');
check('发送后输入框已清空', afterSend === '', JSON.stringify(afterSend));

console.log('\n[5] 深度研究模式与报告引用');
await modeLink.click();
const openAdvanced = () => collaborationDialog.getByRole('button',{name:'高级设置'}).click();
const backToMain = () => collaborationDialog.getByRole('button',{name:'返回协作设置'}).click();
const methodSelect = collaborationDialog.locator('[data-group-method]:visible');
const confirmSwitch = () => collaborationDialog.getByRole('button',{name:'确认切换'}).click();
await openAdvanced();
await pickEnum(methodSelect, 'leader');
await confirmSwitch();
await collaborationDialog.getByText('当前使用',{exact:false}).waitFor({state:'hidden'});
await page.keyboard.press('Escape');
await collaborationDialog.waitFor({ state: 'hidden' });
check('指定分工后底栏显示分工完成', await modeLink.innerText() === '分工完成' && SESSION.orchestration === 'leader');
await ta.fill('@Hermes @OpenCode 检查建议');
check('本轮点名保留群默认方式', await modeLink.innerText() === '分工完成' && await turnScope.isVisible());
await ta.fill('检查建议');
check('清除点名保留群默认分工和正文', SESSION.orchestration === 'leader' &&
  await ta.inputValue() === '检查建议' && modeWrites === 1);
await ta.fill('');
await modeLink.click();
const verification = collaborationDialog.getByRole('switch', { name: '独立验收' });
check('分工默认不强制验收', !await verification.isChecked());
const savedVerification = page.waitForResponse(r => r.request().method() === 'PATCH' && r.request().postDataJSON()?.orchestration === 'supervisor');
await verification.click();
await savedVerification;
await page.keyboard.press('Escape');
await collaborationDialog.waitFor({ state: 'hidden' });
check('开启验收后底栏显示分工与验收', await modeLink.innerText() === '分工与验收' && SESSION.orchestration === 'supervisor');
await modeLink.click();
check('旧群明确提示指定的分工与验收',await modeSelect.getAttribute('data-value') === 'dispatch' &&
  await collaborationDialog.getByText(/高级设置已指定.*分工与验收/).isVisible() && await verification.isChecked());
await collaborationDialog.getByRole('button',{name:'恢复自动'}).click();
await collaborationDialog.getByRole('button',{name:'取消',exact:true}).click();
check('取消恢复自动时保留原验收',modeWrites===2 && await verification.isChecked());
await modeSelect.click();
const modeOptions = collaborationDialog.getByRole('listbox', {name:'协作方式'}).getByRole('option');
check('面板和建群提供相同四类方式',(await modeOptions.evaluateAll(nodes=>nodes.map(el=>el.dataset.value))).join() === 'dispatch,broadcast,review,research');
await page.keyboard.press('Escape');
await openAdvanced();
for (const value of ['relay','debate','discussion','ai-cross','leader']) {
  await pickEnum(methodSelect,value);
  check('高级设置可指定 '+value,await methodSelect.getAttribute('data-value')===value);
}
await backToMain();
await pickEnum(modeSelect,'broadcast');
check('独立作答隐藏分工设置',!await methodSelect.count() && !await verification.count());
await pickEnum(modeSelect,'review');
await pickEnum(methodSelect,'blind-review');
check('独立评审可以切换到跨厂商盲审',await methodSelect.getAttribute('data-value')==='blind-review');
await pickEnum(modeSelect,'dispatch');
check('预览后返回保留原验收', modeWrites === 2 && SESSION.orchestration === 'supervisor' && await verification.isChecked());
await pickEnum(modeSelect,'research');
check('深度研究不显示额外方式和验收项', !await methodSelect.count() && !await verification.count());
await confirmSwitch();
await page.locator('[data-orchestration-menu][data-value="research"]').waitFor();
check('深度研究成为当前模式', SESSION.orchestration==='research');
const researchDialog = collaborationDialog;
check('协作设置默认展示，实验细节按需查看', await researchDialog.getByRole('button', { name: '协作设置', pressed: true }).isVisible()
  && !await researchDialog.getByRole('textbox', { name: /GPT 模型 ID/ }).isVisible());
await researchDialog.getByRole('button', { name: '当前分工' }).click();
await researchDialog.getByRole('region', { name: '本群默认' }).getByText('检索 Codex').waitFor();
await researchDialog.getByRole('region', { name: '待用的一次分工' }).getByText('检索 Gemini').waitFor();
await researchDialog.getByRole('button', { name: '撤销一次分工：检索' }).click();
await researchDialog.getByText('暂无一次性分工。').waitFor();
check('撤销一次分工保留同环节的默认负责人', bindings.length === 1 && bindings[0].scope === 'default');
await researchDialog.getByRole('button', { name: '恢复工作流规则：检索' }).click();
await researchDialog.getByText('按工作流规则分配。').waitFor();
check('清除单项默认分工恢复工作流规则', bindings.length === 0);
check('从智能体协作进入实际分工配置', (await researchDialog.innerText()).includes('当前分工'));
await page.keyboard.press('Escape');
await researchDialog.waitFor({ state: 'hidden' });
check('关闭分工配置后回到聊天', await modeLink.isVisible() && !await settings.isVisible());
const researchPermission = page.locator('[data-permission-mode-select]');
check('切到深度研究保留协调人、模型、推理强度和本群权限', await page.locator('[data-coordinator-picker]').isVisible() &&
  await page.locator('[data-coordinator-model]').isVisible() && await groupEffort.isVisible() &&
  await researchPermission.locator('input').inputValue() === '完全访问');
await researchPermission.locator('.clab-chip-select').click();
const researchChoices = page.locator('.permission-select-popup:visible');
const researchModes = ['默认模式','自动编辑','只读','完全访问'];
for (const mode of researchModes) await researchChoices.getByText(mode, { exact: true }).waitFor();
check('深度研究使用群聊的四档权限', await researchChoices.locator('.t-select-option:visible').count() === researchModes.length);
await researchChoices.getByText('默认模式', { exact: true }).click();
const permissionTip = page.locator('.t-tooltip').filter({ hasText: '使用客户端默认的审批策略' });
await researchPermission.hover();
await permissionTip.waitFor({ state: 'visible', timeout: 2000 });
// Check at the deadline, including the popup's exit transition.
await page.waitForTimeout(3000);
check('切换权限后鼠标停在原处，说明气泡在 3 秒内消失',
  !await permissionTip.isVisible() && await researchPermission.evaluate(el => el.matches(':hover')));
await ta.hover();
await researchPermission.hover();
await permissionTip.waitFor({ state: 'visible', timeout: 2000 });
await ta.fill('/');
const actions = page.locator('[data-composer-actions="/"]');
await actions.getByText('/reference',{exact:true}).waitFor();
check('深度研究与普通群共用快捷操作', await actions.getByText('/template',{exact:true}).isVisible() &&
  await actions.getByText('/compare',{exact:true}).isVisible());
await page.keyboard.press('Escape');
await ta.fill('');
await settingsTrigger.click();
await settings.getByRole('button', { name: '更多工具' }).click();
check('研究模式的更多工具不重复快捷菜单', !await settings.getByText('引用其他会话').count() &&
  await settings.getByText('多方案对比').count() === 0);
await settingsTrigger.click();
await settings.waitFor({ state: 'hidden' });
proposal = { id: 'assign-e2e', changes: [{ label: '复核', before: 'Codex', after: 'Gemini' }] };
const proposalCard = page.getByRole('region', { name: '待确认的分工' });
await proposalCard.getByText('Codex → Gemini').waitFor();
await proposalCard.getByRole('button', { name: '设为本群默认' }).click();
await proposalCard.waitFor({ state: 'detached' });
check('群聊预览显示原分工并按提案 ID 确认', acceptedProposal === 'assign-e2e');
await ta.fill('请研究一个可查证的问题');
await page.locator('t-chat-sender button, [class*="chat-input__actions"] button').last().click();
const sourceLink = page.locator(`[data-clab-url="${RESEARCH_URL}"]`);
await sourceLink.waitFor({ timeout: 5000 }).catch(() => {});
check('界面保存模式并按深度研究发出请求', researchSaved && researchSent);
check('研究轮次使用切换后的权限', savedPermission === 'default' && sentPermission === 'default');
check('报告来源指向原文', await sourceLink.getAttribute('href', { timeout: 1500 }).catch(() => null) === RESEARCH_URL);
const task = page.locator('[data-research-task="u3"]');
await task.waitFor();
const activity = task.locator('[data-research-activity]');
check('研究详情在聊天里按需展开', await activity.getAttribute('open') === null);
await activity.locator(':scope > summary').click();
check('研究任务展示取证要求、来源和证据缺口',
  (await task.innerText()).includes('证据须注明样本范围') && (await task.innerText()).includes('核对独立数据') &&
  await task.getByRole('link', { name: '原始研究' }).getAttribute('href') === RESEARCH_URL);
await task.getByRole('button', { name: '继续研究' }).click();
await task.getByText('研究已完成').waitFor({ timeout: 5000 });
check('继续研究作用于当前任务且状态更新', researchContinued);

console.log('\n[6] 群约定');
const announcement = collaborationDialog.getByRole('region', { name: '协作指令', exact: true });
const memoryText = '优先查阅原始论文。\n记录检索日期和机构。';
await modeLink.click();
await announcement.getByRole('button', { name: '编辑协作指令' }).click();
await page.locator('[data-group-announcement-edit]').fill(memoryText);
await announcement.getByRole('button', { name: '保存', exact: true }).click();
await page.locator('[data-group-announcement-edit]').waitFor({ state: 'hidden' });
check('协作指令原样保存，面板显示摘要', groupMemory === memoryText && (await announcement.innerText()).includes('优先查阅原始论文'));
await page.reload({ waitUntil: 'networkidle' });
await modeLink.click();
await announcement.getByRole('button', { name: '编辑协作指令' }).click();
check('重新打开群后完整保留多行公告', await page.locator('[data-group-announcement-edit]').inputValue() === memoryText);
await page.locator('[data-group-announcement-edit]').fill('');
await announcement.getByRole('button', { name: '保存', exact: true }).click();
await page.locator('[data-group-announcement-edit]').waitFor({ state: 'hidden' });
check('清空后显示协作指令入口', groupMemory === '' && (await announcement.innerText()).includes('未设置'));
check('无控制台错误', errors.length === 0, errors.slice(0, 2).join(' | '));

await page.screenshot({ path: '.render-check/group-chat.png' });

console.log('\n[7] 单聊与群聊的资源卡和音频状态');
const resources = [
  '[研究论文](https://arxiv.org/abs/2601.01885)', '[报告](report.pdf)', '[数据](results.xlsx)',
  '[播客](episode.wav)', '[讲解](https://youtu.be/abcde123456)', '[演示](https://www.bilibili.com/video/BV1234567890/)',
].join('\n');
const resourceMessage = { id: 'media', role: 'assistant', content: resources,
  author_agent_id: 'opencode', created_at: new Date().toISOString() };
const fileName = 'a-long-interactive-html-filename-that-must-fit-on-a-phone.html';
const fileSource = 'file:///D:/output/' + fileName;
const fileReply = { ...resourceMessage, id: 'files', content:
  '已生成[打开作品](' + fileSource + ')，也可[再次打开](' + fileSource + ')。\n预览：[白天](day.png) · [夜晚](night.png)\n核对过 `config.json`。' };
await page.addInitScript(() => {
  window.openedFiles = [];
  window.clab = {
    setTheme() {}, platform: 'win32',
    browserLoad: async () => false,
    browserWorkspace(id) { window.fileWorkspace = id; },
    listExternalEditors: async () => ({ editors: [{ id: 'code', label: 'VS Code' }] }),
    openInEditor: async () => 'file', revealInFolder: async () => true,
    chatFileAction: async (messageId, source, action) => {
      if (messageId !== 'files' || action !== 'browser' || !location.pathname.endsWith('/' + window.fileWorkspace)) return false;
      window.openedFiles.push(source);
      return true;
    },
  };
});
// One second of unsigned 8-bit silence. Only the browser's media handling is under test.
const wav = Buffer.alloc(8044, 128);
wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32);
wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
let missingAudio = false;
await page.route('**/api/blackboard?*', route => route.fulfill({ json: { state: {
  plan: '合并网页', progress: [{ agentId: 'opencode', status: 'done', summary: 't1 完成。' }],
  decisions: [], open_questions: [], notes: [], stall_count: 0,
} } }));
await page.route('**/api/chat/image?*', route => {
  const q = new URL(route.request().url()).searchParams;
  if (q.get('messageId') !== 'files' || q.get('source') !== 'day.png') return route.fallback();
  if (q.has('locate')) return route.fulfill({ json: { path: 'D:/output/day.png', relative: 'day.png',
    sessionId: new URL(page.url()).pathname.split('/').pop(), size: 68 } });
  return route.fulfill({ contentType: 'image/png', body: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') });
});
await page.route('**/api/chat/audio?*', route => route.fulfill({ contentType: 'audio/wav', body: missingAudio ? Buffer.alloc(0) : wav }));
await page.route('**/api/chat/document?*', route => {
  const q = new URL(route.request().url()).searchParams;
  if (q.get('messageId') === 'files' && q.get('source') === fileSource && q.get('locate') === '1') {
    return route.fulfill({ json: { path: 'D:/output/' + fileName, relative: fileName,
      sessionId: new URL(page.url()).pathname.split('/').pop(), size: 128 } });
  }
  return route.fulfill({ status: 404, json: { error: 'Missing test file' } });
});
await page.route('**/api/chat/video-preview?*', route => route.fulfill({ json: {} }));
for (const kind of ['group', 'direct']) {
  missingAudio = true;
  const session = kind === 'direct'
    ? { id: 'direct-media', title: '单聊文件', agent_id: 'opencode', kind, model: '', created_at: SESSION.created_at }
    : { ...SESSION, orchestration: 'leader' };
  await page.route(url => url.pathname === '/api/sessions/' + session.id, route =>
    route.fulfill({ json: { session, messages: [
      { id: 'files-task', role: 'user', content: '合并网页', created_at: SESSION.created_at },
      resourceMessage, fileReply,
    ] } }));
  await page.route(url => url.pathname === '/api/sessions', route => route.fulfill({ json: { sessions: [session] } }));
  await page.goto(base + '/chat/' + session.id, { waitUntil: 'networkidle' });
  const row = page.locator('#msg-media');
  check(kind + ' 打开对应类型的会话', !!await page.locator('.group-chat-row').count() === (kind === 'group'));
  if (kind === 'direct') {
    await row.locator('button[data-agent-avatar]').click({button:'right'});
    check('单聊头像没有群聊点名菜单', !await page.locator('[data-menu-item="mention"]').count());
  }
  const retryAudio = row.locator('[data-answer-audio][data-status="failed"] .tc-audio-toggle');
  await row.locator('[data-answer-audio]').scrollIntoViewIfNeeded();
  await retryAudio.waitFor({ timeout: 8000 });
  missingAudio = false;
  await retryAudio.click();
  const player = row.locator('[data-answer-audio][data-status="ready"]');
  await player.waitFor({ timeout: 8000 });
  check(kind + ' 使用相同的文件卡和视频组',
    (await row.locator('[data-resource-kind]').evaluateAll(els => els.map(el => el.dataset.resourceKind).join())) === 'web,pdf,sheet,video'
    && await row.locator('[data-answer-videos="2"]').count() === 1);
  check(kind + ' 音频能定位，默认不播放', await player.locator('audio').evaluate(el => el.paused && el.duration === 1)
    && await player.getByRole('slider').isEnabled());
  await row.locator('[data-resource-kind="pdf"]').click();
  await row.locator('[data-answer-document-card][data-status="failed"]').waitFor({ timeout: 5000 });
  check(kind + ' 桌面端 PDF 打开失败时在原位置提示重试', !!await row.getByText('打开失败，点击重试').count());
  await row.getByRole('button', { name: '下一个视频' }).click();
  check(kind + ' 无封面时仍可切换到原始视频链接',
    (await row.locator('.tc-video-feature').getAttribute('href')).includes('bilibili.com'));
  const reply = page.locator('#msg-files');
  const files = reply.locator('[data-answer-document-card]');
  check(kind + ' 正文文件图标、标签与卡片对应', await reply.locator('a[data-clab-file]').evaluateAll(links =>
    links.map(a => [a.dataset.clabFile, a.querySelector('[data-file-icon]')?.dataset.fileIcon, a.innerText].join(':')).join()
      === '0:html:打开作品,0:html:再次打开,1:png:白天,2:png:夜晚'));
  check(kind + ' 图片链接不重复生成卡片或缩略图，未定位的配置文件只保留正文',
    (await files.evaluateAll(els => els.map(el => el.dataset.format).join())) === 'HTML'
    && !await reply.locator('[data-chat-image-gallery]').count() && await reply.getByText('config.json', { exact: true }).isVisible());
  const dayImage = reply.locator('a[data-clab-file]').filter({hasText:'白天'});
  await dayImage.hover();
  check(kind + ' 图片链接悬停显示文件路径', await dayImage.getAttribute('title') === 'day.png');
  await dayImage.click();
  const previewImage = page.locator('.tc-chat-image-preview img').last();
  check(kind + ' 图片链接点击后加载原图', await previewImage.evaluate(async img => {await img.decode();return img.naturalWidth === 1;}));
  await page.keyboard.press('Escape');
  await previewImage.waitFor({state:'detached'});
  const closePanel = async () => {
    const viewport = page.locator('[data-browser-viewport]');
    await viewport.waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: '关闭网页预览', exact: true }).click();
    await viewport.waitFor({ state: 'hidden', timeout: 5000 });
  };
  await reply.locator('a[data-clab-file]').first().click({ timeout: 5000 });
  await page.waitForFunction(() => window.openedFiles.length === 1, undefined, { timeout: 5000 });
  await closePanel();
  await files.first().locator('.tc-delivery-main').click();
  await page.waitForFunction(() => window.openedFiles.length === 2, undefined, { timeout: 5000 });
  check(kind + ' 正文和卡片打开同一个已验证文件', await page.evaluate(expected =>
    window.openedFiles.every(path => path === expected), fileSource));
  await closePanel();
  const moreFiles = files.first().locator('.tc-icon-btn');
  await moreFiles.click();
  const fileMenu = page.getByRole('menu', { name: fileName, exact: true });
  check(kind + ' 文件操作顺序和分组', (await fileMenu.getByRole('menuitem').evaluateAll(nodes =>
    nodes.map(n => n.dataset.menuItem).join(','))) === 'browser,save,attach,openWith,reveal,absolute,relative,share'
    && await fileMenu.getByRole('separator').count() === 2);
  await fileMenu.getByRole('menuitem', { name: '内置浏览器', exact: true }).click();
  await page.waitForFunction(() => window.openedFiles.length === 3, undefined, { timeout: 5000 });
  check(kind + ' 点击内置浏览器立即打开右侧面板', !await fileMenu.isVisible()
    && await page.locator('[data-browser-viewport]').isVisible()
    && await page.evaluate(expected => window.openedFiles[2] === expected, fileSource));
  await closePanel();
  if (kind === 'group') {
    const board = page.locator('[data-blackboard-bar]');
    await board.locator('summary').waitFor({ timeout: 5000 });
    if (!await board.evaluate(el => el.open)) await board.locator('summary').click();
    const result = board.locator('[data-group-result="' + fileName + '"]');
    check('分工气泡不显示内部任务编号和顺带提到的配置文件，交付链接从完整回复读取',
      !/file:|t1 完成|config\.json/.test(await board.innerText()) && await result.count() === 1);
    await result.click({ timeout: 5000 });
    await page.waitForFunction(expected => window.openedFiles[3] === expected, fileSource, { timeout: 5000 });
    await closePanel();
    await board.locator('summary').click();
    await moreFiles.scrollIntoViewIfNeeded();
  }
  await moreFiles.click();
  await fileMenu.locator('[data-menu-expand="browser"]').click();
  await page.getByRole('menuitem', { name: '查看源代码' }).waitFor({ timeout: 5000 });
  check(kind + ' 右箭头只展开子菜单', !await page.locator('[data-browser-viewport]').count());
  await page.keyboard.press('Escape');
  await fileMenu.getByRole('menuitem', { name: '添加到聊天', exact: true }).click();
  const added = page.locator('[data-attachment]').filter({ hasText: fileName });
  await added.first().waitFor({ timeout: 5000 });
  // Focus returns to the resized composer asynchronously and dismisses any already-open menu.
  await page.waitForFunction(() => document.activeElement?.localName === 't-chat-sender' || document.activeElement?.localName === 'textarea');
  await moreFiles.scrollIntoViewIfNeeded();
  await moreFiles.click();
  await fileMenu.getByRole('menuitem', { name: '添加到聊天', exact: true }).click();
  check(kind + ' 文件只加入草稿一次', await added.count() === 1);
  // Adding the first attachment resizes the composer. Let the message column finish scrolling before opening a menu.
  await dayImage.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.activeElement?.localName === 't-chat-sender' || document.activeElement?.localName === 'textarea');
  await dayImage.click({button:'right'});
  await page.getByRole('menu').locator('[data-menu-item="attach"]').click();
  const thumbnail = page.locator('[data-attachment-kind="image"] img');
  await thumbnail.first().waitFor({ timeout: 5000 });
  check(kind + ' 图片加入草稿保留缩略图和原附件', await thumbnail.first().evaluate(async img => {
    await img.decode();
    return img.naturalWidth === 1;
  }) && await added.count() === 1);
  await moreFiles.scrollIntoViewIfNeeded();
  await moreFiles.click();
  await fileMenu.locator('[data-menu-item="openWith"]').click();
  await page.getByRole('menuitem', { name: 'VS Code' }).waitFor({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 740 });
  await files.first().scrollIntoViewIfNeeded();
  check(kind + ' 窄窗口文件名和更多操作都在卡片内', await files.evaluateAll(els =>
    els.length === 1 && els.every(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)));
  check(kind + ' 窄窗口原图链接仍在正文内', await dayImage.evaluate(el =>
    el.getBoundingClientRect().right <= innerWidth && el.querySelector('svg')?.getBoundingClientRect().width > 0));
  await moreFiles.click({ timeout: 5000 });
  await page.getByText('另存为…', { exact: true }).last().waitFor({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 900 });
}
await browser.close();
server.close();
const failed = results.filter(r => !r.ok);
console.log(`\n群聊 UI 验证：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
