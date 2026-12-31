/**
 * 标准化模型选择菜单验证（PRODUCT.md「通用 Agent 外壳与共享资源」、DESIGN-SYSTEM.md 模型菜单规范）。
 *
 * 守的规则：
 *   1. 所有 Agent 的模型入口都是 button[data-model-trigger]（不退化成灰色死标签）；
 *   2. 点开首屏永远是标题「选择模型」的标准列表外壳：同样 header、列表容器、底部共享模型设置，
 *      不因推理档位 / 手动填写 / 只读 / 空清单而换首屏；
 *   3. 模型行单行等高（图标 + 名称 + 角标 ... 倍率 + ✓/当前），无可见副标题行；
 *   4. 推理强度从统一入口 data-open-reasoning 进滑块子视图，可返回列表，Esc 先返回列表再关闭；
 *   5. 手动填写由固定入口 data-model-manual-entry 就地展开输入框，标定成功或「仍然使用」后关闭菜单；
 *   6. 只读清单用同样式列表标「当前」并在底部注明原因；空清单有说明且保留共享模型设置；
 *   7. 选中模型后统一关闭菜单；深浅主题、390px/320px 窄屏、reduced-motion、键盘导航均可用且无中点。
 *
 * 运行：node scripts/verify-model-menu-standard.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = process.env.CLAB_VERIFY_DIST || join(ROOT, 'dist');
const OUT = join(ROOT, '.render-check', 'model-menu-standard');
const CHROME = resolveChromePath();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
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

const AGENTS = [
  { id: 'qoder', name: 'Qoder', vendor: 'Qoder', kind: 'cli', color: '#101010', description: '模型倍率', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
  { id: 'alpha', name: 'Alpha', vendor: '测试', kind: 'cli', color: '#0EC8A9', description: '目录模型', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
  { id: 'beta', name: 'Beta', vendor: '测试', kind: 'cli', color: '#0EC8A9', description: '手动模型', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
  { id: 'gamma', name: 'Gamma', vendor: '测试', kind: 'cli', color: '#0EC8A9', description: '只读模型', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
  { id: 'delta', name: 'Delta', vendor: '测试', kind: 'cli', color: '#0EC8A9', description: '空清单', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
  { id: 'epsilon', name: 'Epsilon', vendor: '测试', kind: 'cli', color: '#0EC8A9', description: '档位模型', capabilities: ['chat'], status: { availability: 'ready', version: '1' } },
];

const REASONING = {
  defaultLevel: 'medium',
  levels: [
    { value: 'low', label: '低', description: '更快响应' },
    { value: 'medium', label: '中', description: '均衡' },
    { value: 'high', label: '高', description: '更深推理' },
  ],
};

const CATALOG_MODELS = [
  { modelId: 'm-1', name: 'Alpha Pro', providerName: 'Alpha 官方', tag: '限时免费', multiplier: '0.15x', reasoning: REASONING, verified: true },
  { modelId: 'm-2', name: 'Alpha Max', providerName: 'Alpha 官方', tag: '付费', multiplier: '1.0x', verified: true },
  { modelId: 'm-3', name: 'Alpha Lite', providerName: 'Alpha 官方', multiplier: '0.05x', verified: true },
  { modelId: 'm-4', name: 'Alpha Code', providerName: 'Alpha 官方', verified: true },
  { modelId: 'm-5', name: 'Alpha Fast', providerName: 'Alpha 官方', verified: true },
  { modelId: 'm-6', name: 'Alpha Long Context Plus Ultra 超长名称测试用例', providerName: 'Alpha 官方', multiplier: '0.5x', verified: true },
  { modelId: 'm-7', name: 'Alpha Mini', providerName: 'Alpha 官方', verified: true },
];
const READONLY_MODELS = [
  { modelId: 'ro-1', name: '只读模型一', providerName: '配置' },
  { modelId: 'ro-2', name: '只读模型二', providerName: '配置' },
];

const SESSIONS = [
  { id: 's-qoder', title: 'Qoder 会话', agent_id: 'qoder', model: 'Step-5', kind: 'direct', created_at: new Date(2026, 11, 26, 8, 0).toISOString(), updated_at: new Date(2026, 11, 26, 8, 5).toISOString() },
  { id: 's-alpha', title: 'Alpha 会话', agent_id: 'alpha', model: 'm-1', kind: 'direct', created_at: new Date(2026, 11, 26, 9, 0).toISOString(), updated_at: new Date(2026, 11, 26, 9, 5).toISOString() },
  { id: 's-beta', title: 'Beta 会话', agent_id: 'beta', model: '', kind: 'direct', created_at: new Date(2026, 11, 26, 10, 0).toISOString(), updated_at: new Date(2026, 11, 26, 10, 5).toISOString() },
  { id: 's-gamma', title: 'Gamma 会话', agent_id: 'gamma', model: '', kind: 'direct', created_at: new Date(2026, 11, 26, 11, 0).toISOString(), updated_at: new Date(2026, 11, 26, 11, 5).toISOString() },
  { id: 's-delta', title: 'Delta 会话', agent_id: 'delta', model: '', kind: 'direct', created_at: new Date(2026, 11, 26, 12, 0).toISOString(), updated_at: new Date(2026, 11, 26, 12, 5).toISOString() },
  { id: 's-epsilon', title: 'Epsilon 会话', agent_id: 'epsilon', model: 'fast-model', kind: 'direct', created_at: new Date(2026, 11, 26, 13, 0).toISOString(), updated_at: new Date(2026, 11, 26, 13, 5).toISOString() },
];

const MODEL_SOURCES = {
  qoder: {
    models: [
      { modelId: 'Step-5', name: 'Step-5', multiplier: '0.18x' },
      { modelId: 'GLM-5.4', name: 'GLM-5.4', multiplier: '0.8x' },
      { modelId: 'Future', name: 'Future' },
    ],
    defaultModel: 'Step-5', source: 'catalog', selectable: true, configured: [],
  },
  alpha: { models: CATALOG_MODELS, defaultModel: 'm-1', source: 'catalog', selectable: true, configured: [] },
  beta: {
    models: [], defaultModel: '', source: 'manual', selectable: true, manual: true,
    note: '这个 Agent 接受 --model 但没有枚举命令，可手动填写模型名。',
    configured: [
      { id: 'cfg-beta-1', label: '配置里的 Beta 模型', source: 'CLI 配置（本地配置）', agentIds: ['beta'] },
    ],
  },
  gamma: { models: READONLY_MODELS, defaultModel: 'ro-2', source: 'agent-config', selectable: false, note: '模型由该 Agent 自身配置决定，Clab 不改写。', configured: [] },
  delta: { models: [], defaultModel: '', source: 'unknown', selectable: false, configured: [] },
  epsilon: {
    models: [
      { modelId: 'fast-model', name: '快速', providerName: 'WorkBuddy', tag: '付费', multiplier: '0.15x', verified: true },
      { modelId: 'balanced-model', name: '均衡', providerName: 'WorkBuddy', tag: '付费', multiplier: '0.50x', verified: true },
      { modelId: 'deep-model', name: '极致', providerName: 'WorkBuddy', tag: '付费', multiplier: '1.00x', verified: true },
      { modelId: 'kimi-k3.2-flash', name: 'Kimi-K3.2-Flash', providerName: 'Moonshot', multiplier: '0.10x', verified: true },
      { modelId: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', providerName: 'DeepSeek', verified: true },
    ],
    defaultModel: 'fast-model', source: 'catalog', selectable: true, configured: [],
  },
};

const sharedModel = 'DeepSeek-V4.1-Flash-1017';
const otherSharedModel = 'DeepSeek-V4.1-Flash-1214';
const sharedService = '并行智算云';
for (const [id, name] of [['pi', 'Pi'], ['zcode', 'ZCode']]) {
  AGENTS.push({ ...AGENTS[0], id, name });
  SESSIONS.push({ ...SESSIONS[0], id: 's-' + id, title: name, agent_id: id, model: '' });
  MODEL_SOURCES[id] = {
    models: (id === 'pi' ? [sharedModel, otherSharedModel, 'Hy4-Flash'] : [sharedModel])
      .map(modelId => ({ modelId, name: modelId, providerName: sharedService })),
    defaultModel: sharedModel, source: 'agent-config', selectable: id === 'pi', configured: [],
    sharedProvider: { name: sharedService, model: sharedModel, automatic: id === 'zcode', available: true },
  };
}

for (const suffix of ['canvas','drama']) {
  const id = 'jimeng-' + suffix;
  const name = suffix === 'canvas' ? '即梦画布' : '即梦短剧';
  AGENTS.push({...AGENTS[0], id, name});
  SESSIONS.push({...SESSIONS[0], id:'s-'+id, title:name, agent_id:id, model:'jm.auto'});
  MODEL_SOURCES[id] = {
    models: [{modelId:'jm.auto',name:'自动'}, {modelId:'jm.text.script_bird',name:'DreamScript'},
      {modelId:'jm.video.Seedance_2.6',name:'Seedance 2.6'}, {modelId:'jm.image.seedream',name:'Seedream'},
      {modelId:'jm.audio.seed_audio',name:'SeedAudio'},
      ...(suffix === 'canvas' ? [{modelId:'jm.model3d.demo',name:'3D Demo'}] : [])],
    defaultModel:'jm.auto', selectable:true, source:'catalog',
  };
}
const codexId = 'gpt-6.3-astra';
AGENTS.push({ ...AGENTS[0], id: 'codex', name: 'Codex', kind: 'sdk', sdkProvider: 'codex' });
SESSIONS.push({ ...SESSIONS[0], id: 's-codex', title: 'Codex', agent_id: 'codex', model: codexId });
MODEL_SOURCES.codex = {
  models: ['GPT-6.3-Astra', 'GPT-6.2-Astra', 'GPT-6.2-Sol', 'GPT-6.1 Terra', 'GPT-6.1-Sol',
    'GPT-6-Astra', 'GPT-6-Sol', 'GPT-6-Luna', 'GPT-5.6-Luna'].map(name => ({
      modelId: name.toLowerCase().replace(' ', '-'), name,
    })),
  configured: [{ id: codexId, label: codexId, source: '~/.codex/config.toml', agentIds: ['codex'] }],
  defaultModel: codexId, selectable: true, source: 'catalog',
};
const gatewayId = 'gateway/deepseek-v4-flash';
const otherId = JSON.stringify(['another', 'deepseek-v4-flash']);
AGENTS.push({ ...AGENTS[0], id: 'opencode', name: 'OpenCode' });
SESSIONS.push({ ...SESSIONS[0], id: 's-gateways', title: '多服务商', agent_id: 'opencode', model: gatewayId });
MODEL_SOURCES.opencode = {
  models: [
    { modelId: gatewayId, name: 'deepseek-v4-flash', verified: false },
    { modelId: gatewayId, name: 'DeepSeek-V4-Flash', providerName: 'Gateway', multiplier: '0.5x' },
    { modelId: otherId, name: 'another/deepseek-v4-flash', providerName: 'Another' },
    { modelId: 'openrouter/auto', name: 'auto' },
    { modelId: 'openai/gpt-6.2-astra-fast', name: 'gpt-6.2-astra-fast' },
    { modelId: 'hidden', name: 'Hidden', enabled: false },
  ],
  configured: [JSON.stringify(['gateway', 'deepseek-v4-flash']), 'hidden', 'new-model', 'new-model'].map(id =>
    ({ id, label: id, agentIds: ['opencode'], source: 'CLI' })),
  defaultModel: gatewayId, selectable: true, source: 'catalog',
};
const sessionsState = new Map(SESSIONS.map(s => [s.id, { ...s }]));

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let p = decodeURIComponent(url.pathname);
    const json = (o, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(o));
    };
    if (p.startsWith('/api/')) {
      if (p === '/api/sessions' && req.method === 'GET') return json({ sessions: [...sessionsState.values()] });
      const modelChange = req.method === 'PUT' && /^\/api\/sessions\/[^/]+\/model$/.test(p);
      if (modelChange || (p.startsWith('/api/sessions/') && req.method === 'PATCH')) {
        const id = p.split('/')[3];
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const cur = sessionsState.get(id);
        if (cur) {
          const next = { ...cur, ...(modelChange ? { model: body.model } : body), updated_at: new Date().toISOString() };
          if ('reasoningEffort' in body && body.reasoningEffort === null) next.reasoningEffort = null;
          sessionsState.set(id, next);
          return json({ session: next });
        }
        return json({ session: null });
      }
      if (p.startsWith('/api/sessions/')) {
        const id = p.slice('/api/sessions/'.length);
        return json({ session: sessionsState.get(id) || SESSIONS[0], messages: [] });
      }
      if (p === '/api/agents') return json({ agents: AGENTS });
      if (p.includes('/models/probe')) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const modelId = body.models?.[0] || '';
        const results = modelId === 'bad-model'
          ? { [modelId]: { verdict: 'invalid', evidence: 'model not found in CLI' } }
          : modelId === 'unknown-model'
            ? { [modelId]: { verdict: 'unknown', evidence: 'probe timeout' } }
            : { [modelId]: { verdict: 'ok' } };
        return json({ results });
      }
      for (const [agentId, src] of Object.entries(MODEL_SOURCES)) {
        if (p === `/api/agents/${agentId}/models`) return json(src);
      }
      if (p === '/api/models') return json({ models: [{ modelId: 'm-1', name: 'Alpha Pro' }, { modelId: 'm-2', name: 'Alpha Max' }] });
      if (p === '/api/check-login') return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
      if (p === '/api/user-profile') return json({ nickname: '', avatar: '' });
      if (p === '/api/memory') return json({ core: '', user: '', skills: [] });
      if (p === '/api/runs/active') return json({ runs: [] });
      return json({});
    }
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

async function newPage({ theme = 'light', viewport = { width: 1280, height: 860 }, reducedMotion = 'no-preference', deviceScaleFactor = 1 } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor, reducedMotion });
  await ctx.addInitScript(value => { localStorage.setItem('theme', value); }, theme);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => {
    if (m.type() === 'error' && !/Failed to load resource|favicon/i.test(m.text())) errors.push(m.text());
  });
  return { ctx, page, errors };
}

async function openModelPopup(page, sid) {
  await page.goto(`${base}/chat/${sid}`, { waitUntil: 'networkidle' });
  const trigger = page.locator('[data-model-trigger]');
  await trigger.waitFor();
  await page.waitForTimeout(400);
  if (!(await page.locator('[data-model-popup]').isVisible().catch(() => false))) {
    await trigger.click();
  }
  await page.locator('[data-model-popup]').waitFor();
  await page.waitForTimeout(200);
  return trigger;
}

async function assertStandardShell(page, label, { expectCount = false } = {}) {
  const popup = page.locator('[data-model-popup]');
  ok(await popup.isVisible(), `${label}：弹层可见`);
  ok((await popup.locator('[data-reasoning-select]').count()) === 0 &&
     (await popup.locator('[data-model-popup-list]').count()) === 1,
     `${label}：首屏是模型列表容器而非推理滑块`);
  ok(await popup.locator('[data-model-manual-form]').count() === 0, `${label}：首屏不直接裸露手动表单`);
  const headerTitle = await popup.locator('div').first().innerText().catch(() => '');
  const topText = await popup.evaluate(el => {
    const first = el.querySelector('.text-body.font-medium');
    return first ? first.textContent.trim() : '';
  });
  ok(topText === '选择模型' && (await popup.locator('[data-model-popup-info]').count()) === 1,
    `${label}：标题恒为「选择模型」且有说明图标`, headerTitle.slice(0, 12));
  ok((await popup.locator('[data-model-popup-configure]').count()) === 1 &&
     await popup.locator('[data-model-popup-configure]').isVisible(),
     `${label}：底部「共享模型设置」入口恒在`);
  const countText = (await popup.evaluate(el => {
    const span = el.querySelector('.tabular-nums');
    return span ? span.textContent.trim() : '';
  })) || '';
  if (expectCount) ok(countText === '7', `${label}：>5 个模型时 header 右侧显示计数`, countText);
  else ok(countText === '', `${label}：≤5 个模型时不显示多余计数`, countText);
}

async function measureRows(page) {
  return page.evaluate(() => [...document.querySelectorAll('[data-model-popup] [data-model-row]')].map(el => {
    const r = el.getBoundingClientRect();
    const kids = [...el.children].map(c => c.getBoundingClientRect());
    const aligned = kids.every(k => Math.abs((k.top + k.bottom) / 2 - (r.top + r.bottom) / 2) <= 2);
    return { height: r.height, width: r.width, text: el.textContent || '', aligned };
  }));
}

async function waitPopupClosedWithTrigger(page, text, timeout = 3000) {
  const trigger = page.locator('[data-model-trigger]');
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await page.locator('[data-model-popup]').count() === 0 && await trigger.isEnabled() &&
        (await trigger.innerText()).includes(text)) return true;
    await page.waitForTimeout(50);
  }
  return false;
}

try {
  {
    const shared = MODEL_SOURCES.zcode;
    const { ctx, page } = await newPage({ theme: 'dark' });
    try {
      MODEL_SOURCES.zcode = {
        models: [
          { modelId: 'zcode:native', name: '跟随 ZCode 设置' },
          { modelId: 'zcode:default-openrouter/anthropic%2Fclaude-sonnet-4.6', name: 'anthropic/claude-sonnet-4.6' },
          { modelId: 'zcode:default-openrouter/openai%2Fgpt-5.4', name: 'openai/gpt-5.4' },
          { modelId: 'zcode:default-openrouter/x-ai%2Fgrok-4.1-fast', name: 'x-ai/grok-4.1-fast' },
        ],
        defaultModel: 'zcode:native', selectable: true, source: 'agent-config', configured: [],
      };
      await openModelPopup(page, 's-zcode');
      const rows = page.locator('[data-model-row]');
      ok((await rows.allInnerTexts()).join('|') === '跟随 ZCode 设置|Claude Sonnet 4.6|GPT-5.4|Grok 4.1 Fast',
        'ZCode 网关路径按模型系列展示，保留版本与档位');
      const icons = await rows.locator('[data-brand-avatar-mono]').evaluateAll(async els => Promise.all(els.map(async el => {
        const style = getComputedStyle(el);
        const img = new Image();
        img.src = style.maskImage.slice(5, -2);
        await img.decode();
        return { mask: style.maskImage, light: Number(style.backgroundColor.match(/\d+/)?.[0]) > 140 };
      })));
      ok(new Set(icons.map(i => i.mask)).size === 3 && icons.every(i => i.light) &&
        await rows.nth(1).locator('img').evaluate(img => img.naturalWidth > 0),
        '深色模式的 ZCode、GPT 和 Grok 图标各自可解码并呈浅色，Claude 保留原色');
    } finally {
      MODEL_SOURCES.zcode = shared;
      await ctx.close();
    }
  }
  {
    const { ctx, page } = await newPage();
    await openModelPopup(page, 's-gateways');
    const menu = page.locator('[data-model-popup]');
    const active = menu.locator('[data-model-row="1"]');
    ok(await menu.locator('[data-model-row]').count() === 4 && await menu.locator('[data-configured-model]').count() === 1 &&
      await menu.locator('[data-configured-model]').getAttribute('data-model-id') === 'new-model',
      '相同服务商的目录项与配置项去重，禁用项不回流，配置独有项保留一条');
    ok(await menu.locator('[data-model-unverified]').count() === 0 && await active.locator('[data-model-multiplier]').innerText() === '0.5x',
      '优先采用完整目录项，保留倍率');
    ok((await menu.locator('[data-model-source]').allTextContents()).join(',') === 'Gateway,Another',
      '不同服务商的同名模型分别注明来源');
    ok((await menu.locator('[data-model-id="openai/gpt-6.2-astra-fast"]').innerText()).includes('GPT-6.2 Astra Fast') &&
       await menu.locator('[data-model-id="openrouter/auto"] [data-brand-avatar-mono]').count() === 0 &&
       await menu.locator('[data-model-id="openrouter/auto"] img').count() === 1,
      '多段 GPT 名称保留版本和速度，OpenRouter Auto 不套用 Qoder 档位');
    await menu.locator('[data-model-row]').nth(1).click();
    ok(await waitPopupClosedWithTrigger(page, 'DeepSeek-V4-Flash') && sessionsState.get('s-gateways').model === otherId,
      '同名模型切换到另一服务商时保留完整路由');
    await ctx.close();
  }
  for (const theme of ['light', 'dark']) {
    const { ctx, page, errors } = await newPage({ theme, deviceScaleFactor: 2 });
    const trigger = await openModelPopup(page, 's-codex');
    const menu = page.locator('[data-model-popup]');
    const current = menu.locator('[data-model-row="1"]');
    ok(await menu.locator('[data-model-id]').count() === 9 && await menu.locator('[data-configured-group]').count() === 0 &&
      await menu.locator('.tabular-nums').first().innerText() === '9', theme + ' 本机默认模型在 Codex 目录里只出现一次，计数一致');
    const label = (await current.innerText()).trim();
    ok(await current.getAttribute('data-model-id') === codexId && label.startsWith('GPT-6.3') &&
      (await trigger.innerText()).includes(label) && !(await menu.innerText()).includes('未验证'),
      theme + ' 唯一勾选项与芯片同名，保留原始模型 ID');
    const icons = menu.locator('[data-brand-avatar-mono]');
    const mask = await trigger.locator('[data-brand-avatar-mono]').evaluate(el => getComputedStyle(el).maskImage);
    ok(await icons.count() === 9 && mask.startsWith('url(') &&
      await icons.evaluateAll((els, url) => els.every(el => getComputedStyle(el).maskImage === url), mask),
      theme + ' GPT 菜单与输入框使用同一枚单色图标');
    await menu.screenshot({ path: join(OUT, 'codex-' + theme + '.png') });
    await menu.locator('[data-model-id="gpt-6.2-sol"]').click();
    ok(await waitPopupClosedWithTrigger(page, 'GPT-6.2 Sol') && sessionsState.get('s-codex').model === 'gpt-6.2-sol',
      theme + ' 切换模型提交完整原始 ID');
    await trigger.click();
    await menu.locator('[data-model-id="' + codexId + '"]').click();
    ok(await waitPopupClosedWithTrigger(page, label) && sessionsState.get('s-codex').model === codexId,
      theme + ' 切回本机默认模型仍保留原始 ID');
    ok(!errors.length, theme + ' Codex 菜单无页面异常', errors.join(' | '));
    await ctx.close();
  }
  for (const theme of ['light', 'dark']) {
    console.log(`\n[${theme}] 目录模型（含推理档位）`);
    const { ctx, page, errors } = await newPage({ theme });
    // Each theme starts on the effort-capable model, independent of the previous keyboard selection.
    sessionsState.set('s-alpha', { ...SESSIONS.find(s => s.id === 's-alpha') });
    const trigger = await openModelPopup(page, 's-alpha');
    ok(await trigger.evaluate(el => el.tagName === 'BUTTON') && !(await trigger.innerText()).includes('模型由 Agent 决定'),
      `${theme} 芯片是按钮而非灰色死标签`);
    await assertStandardShell(page, `${theme} Alpha`, { expectCount: true });
    ok(await page.locator('[data-model-row]').count() === 7, `${theme} 完整目录 7 条全部列出`);
    const unknownRate = page.locator('[data-model-id="m-7"] [data-model-multiplier]');
    ok(await unknownRate.count() === 1 && await unknownRate.innerText() === '未知' &&
      !(await unknownRate.getAttribute('title'))?.includes('Qoder'),
      `${theme} 有倍率的非 Qoder 目录在缺项处显示通用提示`);

    const rows = await measureRows(page);
    const heights = new Set(rows.map(r => Math.round(r.height)));
    ok(heights.size === 1 && rows[0].height >= 36 && rows.every(r => r.aligned),
      `${theme} 模型行全部单行等高且无副标题块`, `heights=${[...heights].join(',')}`);
    ok((await page.locator('[data-model-row] svg.lucide-check').count()) >= 1 &&
       (await page.locator('[data-model-row]').first().innerText()).includes('限时免费'),
      `${theme} 行内包含名称、标签、倍率与选中 ✓`);

    await page.screenshot({ path: join(OUT, `list-${theme}.png`) });

    const openEntry = page.locator('[data-open-reasoning]');
    ok(await openEntry.count() === 1 && await openEntry.isVisible(), `${theme} 列表内统一「推理强度」入口可见`);
    await openEntry.click();
    ok(await page.locator('[data-reasoning-select]').count() === 1 &&
       await page.locator('[data-reasoning-slider]').isVisible() &&
       await page.locator('[data-back-to-models]').count() === 1,
      `${theme} 进入推理强度滑块子视图且带返回按钮`);
    await page.screenshot({ path: join(OUT, `reasoning-${theme}.png`) });
    await page.locator('[data-back-to-models]').click();
    ok(await page.locator('[data-model-popup-list]').isVisible() &&
       await page.locator('[data-reasoning-select]').count() === 0,
      `${theme} 返回按钮回到模型列表`);

    await openEntry.click();
    await page.keyboard.press('Escape');
    ok(await page.locator('[data-model-popup]').count() === 1 && await page.locator('[data-model-popup-list]').isVisible(),
      `${theme} Esc 在推理视图先返回模型列表而非直接关闭`);
    await page.keyboard.press('Escape');
    ok(await page.locator('[data-model-popup]').count() === 0, `${theme} 再按 Esc 关闭弹层`);

    await page.locator('[data-model-trigger]').click();
    await page.locator('[data-model-id="m-2"]').click();
    ok(await page.locator('[data-model-popup]').count() === 0, `${theme} 选中模型后菜单立即关闭`);
    ok((await page.locator('[data-model-trigger]').innerText()).includes('Alpha Max'),
      `${theme} 芯片更新为所选模型名`);

    // 键盘导航：打开后方向键 + Enter 选模型
    await page.locator('[data-model-trigger]').click();
    await page.waitForTimeout(150);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    ok(await page.locator('[data-model-popup]').count() === 0, `${theme} 方向键聚焦模型行后 Enter 选中并关闭`);

    ok((await page.locator('[data-model-popup]').count()) === 0, `${theme} 键盘选完后无残留弹层`);
    ok(errors.length === 0, `${theme} 无页面异常与控制台错误`, errors.join(' | '));
    await ctx.close();
  }

  {
    const { ctx, page } = await newPage({ viewport: { width: 390, height: 800 }, reducedMotion: 'reduce' });
    const first = CATALOG_MODELS[0];
    const session = sessionsState.get('s-alpha');
    const model = 'gpt-6.3-astra';
    CATALOG_MODELS[0] = { modelId: model, name: 'GPT-6.3-Astra', reasoning: {
      levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(value => ({ value, label: value })),
    } };
    sessionsState.set('s-alpha', { ...session, model, reasoning_effort: 'xhigh' });
    try {
      await page.goto(base + '/chat/s-alpha', { waitUntil: 'networkidle' });
      const name = page.locator('[data-model-trigger]');
      const effort = page.locator('[data-model-effort]');
      // The draft's initial model may render before the persisted session arrives.
      await name.filter({hasText:'GPT-6.3 Astra'}).waitFor({timeout:5000});
      ok(await name.innerText() === 'GPT-6.3 Astra' && await effort.innerText() === '极高', '模型名与实时档位分开显示');
      await effort.click();
      const back = page.locator('[data-back-to-models]');
      ok(await back.innerText() === 'GPT-6.3 Astra' && await page.locator('[data-effort-label]').innerText() === '极高',
        '点档位直接打开卡片，型号与输入框完全一致');
      const patch = page.waitForRequest(r => r.method() === 'PATCH' && r.url().endsWith('/sessions/s-alpha') && r.postDataJSON().reasoningEffort === 'persistent');
      await page.locator('[data-effort-persistent]').click();
      await patch;
      ok(await effort.innerText() === '持续' && sessionsState.get('s-alpha').model === model, '持续档独立提交，原始模型 ID 不变');
      await back.click();
      ok((await page.locator('[data-model-id="gpt-6.3-astra"]').innerText()).includes('GPT-6.3 Astra'), '卡片点模型名返回同名模型行');
    } finally {
      await ctx.close();
      CATALOG_MODELS[0] = first;
      sessionsState.set('s-alpha', session);
    }
  }

  console.log('\n[Qoder 模型倍率]');
  {
    const { ctx, page } = await newPage({ viewport: { width: 320, height: 800 } });
    await openModelPopup(page, 's-qoder');
    ok(await page.locator('[data-open-reasoning]').count() === 1, '未逐项声明档位的 Qoder 模型继承原生强度控制');
    for (const view of ['选择模型', '管理模型']) {
      if (view === '管理模型') await page.locator('[data-model-manage]').click();
      const original = await page.locator('[data-model-popup] svg[data-model-initial="F"]').evaluateAll(icons => {
        const icon = icons[0];
        const bolt = icon?.querySelector('path');
        const letter = icon?.querySelector('text');
        return icons.length === 1 && icon.getAttribute('viewBox') === '0 0 24 24' &&
          bolt?.getAttribute('d') === 'M11 19.4 9.3 21V14H4.2L14 3v6.5h5.3L17 12' &&
          bolt.getAttribute('stroke') === 'currentColor' && bolt.getAttribute('stroke-width') === '2' &&
          letter?.textContent === 'F' && letter.getAttribute('x') === '17.5' && letter.getAttribute('y') === '22' &&
          letter.getAttribute('text-anchor') === 'middle' && letter.getAttribute('font-size') === '11';
      });
      ok(original, `Qoder ${view} 未知型号 Future 保留原版开口闪电和内嵌首字母`);
      const rates = page.locator('[data-model-multiplier]');
      ok((await rates.allTextContents()).join(',') === '0.18x,0.8x,未知' &&
        !!(await rates.last().getAttribute('title', { timeout: 1500 }))?.includes('/model'),
        `Qoder ${view} 倍率完整，缺失时给出查询方式`);
    }
    await ctx.close();
  }

  console.log('\n[模型图形无底衬与 Qoder 档位图标]');
  for (const theme of ['light', 'dark']) {
    const { ctx, page, errors } = await newPage({ theme });
    await openModelPopup(page, 's-epsilon');
    await page.screenshot({ path: join(OUT, `tiers-${theme}.png`) });
    const chipAvatar = await page.locator('[data-model-trigger] [data-agent-avatar]').evaluate(el => {
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, radius: cs.borderRadius };
    });
    ok(chipAvatar.bg === 'rgba(0, 0, 0, 0)' && chipAvatar.radius === '0px',
      `${theme} 输入框模型芯片直接显示图形、无圆角底衬`, JSON.stringify(chipAvatar));

    const tiers = ['fast-model', 'balanced-model', 'deep-model'];
    for (const id of tiers) {
      const row = page.locator(`[data-model-row][data-model-id="${id}"]`);
      const mono = row.locator('[data-brand-avatar-mono]');
      const info = await mono.evaluate(el => {
        const cs = getComputedStyle(el);
        const avatar = el.closest('[data-agent-avatar]');
        const acs = avatar ? getComputedStyle(avatar) : null;
        return {
          mask: cs.maskImage || cs.webkitMaskImage,
          fill: cs.backgroundColor,
          avatarBg: acs?.backgroundColor,
          avatarRadius: acs?.borderRadius,
          avatarShadow: acs?.boxShadow,
        };
      });
      ok(await mono.count() === 1 && /^url\(/.test(info.mask) && !/rgba\(0, 0, 0, 0\)|transparent/.test(info.fill),
        `${theme} ${id} 使用 Qoder 单色档位图形`, JSON.stringify(info));
      ok(info.avatarBg === 'rgba(0, 0, 0, 0)' && info.avatarRadius === '0px' && info.avatarShadow === 'none',
        `${theme} ${id} 行内模型头像无底衬、无描边、无圆角`, JSON.stringify(info));
    }

    const kimiRow = page.locator('[data-model-row][data-model-id="kimi-k3.2-flash"]');
    ok(await kimiRow.locator('img[data-brand-avatar]').count() === 1,
      `${theme} 品牌模型保留原色 <img> 图形`);
    const kimiAvatar = await kimiRow.locator('[data-agent-avatar]').evaluate(el => {
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, radius: cs.borderRadius, shadow: cs.boxShadow };
    });
    ok(kimiAvatar.bg === 'rgba(0, 0, 0, 0)' && kimiAvatar.radius === '0px' && kimiAvatar.shadow === 'none',
      `${theme} 品牌模型头像也无底衬、无描边、无圆角`, JSON.stringify(kimiAvatar));

    const deepseekRow = page.locator('[data-model-row][data-model-id="deepseek-v4.1-flash"]');
    const deepseekMono = deepseekRow.locator('[data-brand-avatar-mono]');
    const deepseekInfo = await deepseekMono.evaluate(el => {
      const cs = getComputedStyle(el);
      const avatar = el.closest('[data-agent-avatar]');
      const acs = avatar ? getComputedStyle(avatar) : null;
      return { fill: cs.backgroundColor, avatarBg: acs?.backgroundColor, avatarRadius: acs?.borderRadius, avatarShadow: acs?.boxShadow };
    });
    ok(await deepseekMono.count() === 1 && !/rgba\(0, 0, 0, 0\)|transparent/.test(deepseekInfo.fill) &&
       deepseekInfo.avatarBg === 'rgba(0, 0, 0, 0)' && deepseekInfo.avatarRadius === '0px' && deepseekInfo.avatarShadow === 'none',
      `${theme} 纯黑品牌图形在无底衬模型行继承文字色`, JSON.stringify(deepseekInfo));
    ok(errors.length === 0, `${theme} 模型图形检查无页面异常与控制台错误`, errors.join(' | '));
    await ctx.close();
  }

  console.log('\n[共享绑定和自动备用模型]');
  for (const id of ['jimeng-canvas','jimeng-drama']) {
    const {ctx,page,errors} = await newPage({viewport:{width:390,height:840}});
    const trigger = await openModelPopup(page,'s-'+id);
    const types = page.locator('[data-model-kind]');
    ok(await types.count() === (id === 'jimeng-canvas' ? 5 : 4),id+' 分类来自实际模型清单');
    for (const tab of await types.all()) {
      await tab.click();
      const type = await tab.getAttribute('data-model-kind');
      const ids = await page.locator('[data-model-popup] [data-model-row]').evaluateAll(
        nodes=>nodes.map(el=>el.dataset.modelId).filter(value=>value!=='jm.auto'));
      ok(ids.length === 1 && ids[0].startsWith('jm.'+type+'.'),id+' 只显示所选类别 '+type);
    }
    await page.locator('[data-model-kind="video"]').click();
    await page.locator('[data-model-id="jm.video.Seedance_2.6"]').click();
    ok(await waitPopupClosedWithTrigger(page,'Seedance 2.6'),id+' 切换后回显型号');
    await trigger.click();
    await page.locator('[data-model-kind="video"][aria-pressed="true"]').waitFor({timeout:5000});
    ok(errors.length===0,id+' 重新打开时定位到视频组',errors.join(' | '));
    await ctx.close();
  }
  for (const [id, theme] of [['pi', 'light'], ['zcode', 'dark']]) {
    const { ctx, page, errors } = await newPage({ theme });
    const trigger = await openModelPopup(page, 's-' + id);
    ok(await page.locator('[data-model-multiplier]').count() === 0, '全部未声明倍率的目录不添加倍率栏');
    const row = page.locator(id === 'pi' ? '[data-model-row="1"]' : '[data-model-row][data-model-readonly="1"]:has([data-model-current-tag])');
    const mask = await row.locator('[data-brand-avatar-mono]').evaluate(el => getComputedStyle(el).maskImage);
    await page.keyboard.press('Escape');
    const icon = trigger.locator('[data-brand-avatar-mono]');
    ok(await icon.isVisible() && mask.startsWith('url(') && await icon.evaluate(el => getComputedStyle(el).maskImage) === mask &&
       (await icon.boundingBox()).width === 17, id + ' 收起后仍显示与当前行相同的 DeepSeek 图标');
    ok(await trigger.getAttribute('title') === sharedModel + '（' + sharedService + '）' && !sessionsState.get('s-' + id).model,
      id + ' 完整保留服务名且未改写会话模型');
    if (id === 'pi') {
      await trigger.click();
      const rows = page.locator('[data-model-row]');
      await rows.first().waitFor();
      ok(await rows.count() === 3, '已绑定助手可在对话框选择服务中的三个模型');
      await rows.filter({ hasText: otherSharedModel }).click();
      ok(await waitPopupClosedWithTrigger(page, otherSharedModel) && sessionsState.get('s-pi').model === otherSharedModel,
        '切换共享模型后会话与输入框一致');
    }
    await page.screenshot({ path: join(OUT, 'shared-' + id + '.png') });
    ok(!errors.length, id + ' 无页面错误', errors.join(' | '));
    await ctx.close();
  }

  console.log('\n[手动模式 Agent]');
  {
    const { ctx, page, errors } = await newPage({ theme: 'light' });
    const trigger = await openModelPopup(page, 's-beta');
    ok(await trigger.evaluate(el => el.tagName === 'BUTTON'), '手动 Agent 芯片也是按钮');
    await assertStandardShell(page, 'Beta 手动');
    ok(await page.locator('[data-model-popup][data-model-popup-manual="1"]').count() === 1 &&
       await page.locator('[data-model-manual-entry]').count() === 1,
      '手动模式保留标记并提供固定手动入口行');
    ok(await page.locator('[data-model-row]').count() === 0 && await page.locator('[data-model-popup-add]').count() === 0,
      '手动模式不放假模型行、不带「添加模型」勾选标');
    const note = (await page.locator('[data-model-popup-note]').innerText()).trim();
    ok(note.length > 0, '手动模式底部说明非空', note.slice(0, 24));

    await page.locator('[data-model-manual-entry]').click();
    await page.locator('[data-model-manual-input]').waitFor();
    await page.locator('[data-model-manual-input]').fill('bad-model');
    await page.locator('[data-model-manual-confirm]').click();
    await page.locator('[data-model-manual-msg]').waitFor();
    ok((await page.locator('[data-model-popup]').count()) === 1 &&
       (await page.locator('[data-model-manual-force]').count()) === 0,
      '手动标定 invalid 时菜单保持打开且不给出假放行');

    await page.locator('[data-model-manual-input]').fill('unknown-model');
    await page.locator('[data-model-manual-confirm]').click();
    await page.locator('[data-model-manual-force]').waitFor();
    await page.locator('[data-model-manual-force]').click();
    ok(await waitPopupClosedWithTrigger(page, 'unknown-model'),
      '手动「仍然使用」后写入模型并关闭菜单');

    await trigger.click();
    await page.locator('[data-model-manual-entry]').click();
    await page.locator('[data-model-manual-input]').fill('gemini-3-pro');
    await page.locator('[data-model-manual-confirm]').click();
    ok(await waitPopupClosedWithTrigger(page, 'Gemini 3 Pro') && sessionsState.get('s-beta').model === 'gemini-3-pro',
      '手动确认标定通过后关闭菜单并更新芯片');

    // 手动模式下也可点配置模型组，选中即关
    await trigger.click();
    ok(await page.locator('[data-configured-unverified]').innerText() === '本机配置（未验证）',
      '仅存在于本机配置里的模型仍可选，标出来源和未验证状态');
    await page.locator('[data-configured-model]').first().click();
    ok(await waitPopupClosedWithTrigger(page, '配置里的 Beta 模型') && sessionsState.get('s-beta').model === 'cfg-beta-1',
      '手动模式下本机配置模型组可选中并关闭菜单');

    ok(!await page.evaluate(() => document.body.innerText.includes('模型由 Agent 决定')), '手动模式无灰色死标签文案');
    ok(errors.length === 0, '手动模式无页面异常与控制台错误', errors.join(' | '));
    await ctx.close();
  }

  console.log('\n[只读模型与空清单 Agent]');
  {
    const { ctx, page, errors } = await newPage({ theme: 'light' });
    const roTrigger = await openModelPopup(page, 's-gamma');
    ok((await roTrigger.innerText()).includes('只读模型二') && await roTrigger.locator('[data-agent-avatar] svg').isVisible(),
      '只读清单跟随当前行，未知品牌显示通用模型图标');
    ok(await roTrigger.evaluate(el => el.tagName === 'BUTTON'), '只读 Agent 芯片仍是按钮而非灰标签');
    await assertStandardShell(page, 'Gamma 只读');
    ok(await page.locator('[data-model-row][data-model-readonly="1"]').count() === 2 &&
       await page.locator('[data-model-current-tag]').count() === 1 &&
       await page.locator('[data-model-popup-add]').count() === 0,
      '只读行同样单行样式，标「当前」且无添加模型标');
    const roRows = await measureRows(page);
    ok(new Set(roRows.map(r => Math.round(r.height))).size === 1 && roRows.every(r => r.aligned),
      '只读行也是单行等高');
    const roNote = (await page.locator('[data-model-popup-note]').innerText()).trim();
    ok(roNote.includes('自身配置'), '只读底部注明不可切换原因', roNote.slice(0, 24));
    await page.locator('[data-model-row]').first().click({ force: true });
    ok(await page.locator('[data-model-popup]').count() === 1, '只读行点击不会误关闭或假装选中');
    await page.screenshot({ path: join(OUT, 'readonly-light.png') });
    await page.keyboard.press('Escape');

    const emptyTrigger = await openModelPopup(page, 's-delta');
    ok(await emptyTrigger.locator('[data-agent-avatar]').count() === 0, '空清单不沿用上个模型的图标');
    ok(await emptyTrigger.evaluate(el => el.tagName === 'BUTTON'), '空清单 Agent 芯片仍是按钮');
    await assertStandardShell(page, 'Delta 空清单');
    ok(await page.locator('[data-model-row]').count() === 0 && await page.locator('[data-model-popup-list]').innerText().then(t => t.trim().length > 0),
      '空清单列表区有说明文字而非空白死菜单');
    ok(errors.length === 0, '只读/空清单无页面异常与控制台错误', errors.join(' | '));
    await ctx.close();
  }

  console.log('\n[窄屏 390px / 320px 与 reduced-motion]');
  for (const width of [390, 320]) {
    const { ctx, page, errors } = await newPage({ theme: 'dark', viewport: { width, height: 800 }, reducedMotion: 'reduce' });
    for (const sid of ['s-alpha', 's-beta', 's-gamma']) {
      await openModelPopup(page, sid);
      const check = await page.evaluate(() => {
        const p = document.querySelector('[data-model-popup]');
        const r = p.getBoundingClientRect();
        return {
          inViewport: r.left >= 0 && r.right <= window.innerWidth + 1 && r.top >= 0 && r.bottom <= window.innerHeight + 1,
          noOverflow: p.scrollWidth <= p.clientWidth + 1,
          listNoOverflow: document.querySelector('[data-model-popup-list]').scrollWidth <= document.querySelector('[data-model-popup-list]').clientWidth + 1,
          hasMiddleDot: (p.innerText || '').includes('·'),
        };
      });
      ok(check.inViewport && check.noOverflow && check.listNoOverflow && !check.hasMiddleDot,
        `${width}px reduced-motion 下 ${sid} 菜单在视口内、无横向溢出、无装饰中点`, JSON.stringify(check));
      await page.mouse.move(1, 1);
      await page.keyboard.press('Escape');
      if (await page.locator('[data-model-popup]').count()) await page.keyboard.press('Escape');
    }
    ok(errors.length === 0, `${width}px 无页面异常与控制台错误`, errors.join(' | '));
    await ctx.close();
  }
} finally {
  await browser.close();
  server.close();
}

console.log(`\n标准化模型菜单验证：${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.error('失败项：\n - ' + failures.join('\n - '));
  process.exit(1);
}
