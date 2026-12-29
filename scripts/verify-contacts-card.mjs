/**
 * 通讯录名片化与「发起新对话」口径验证。
 *
 * 守的规则（对应 PRODUCT.md「通讯录与 Agent 名片」「会话与项目」）：
 *   1. 通讯录右侧空态引导查看名片，不摆「发起会话」或聊天式标题；
 *   2. 点击任意 Agent 行（含在线可聊的）打开名片（/contacts?agent=<id>），
 *      当前行高亮（.is-active + aria-current），不直接跳进历史会话；
 *   3. 行尾「新对话」紧凑按钮与名片主按钮「发起新对话」一律新建草稿会话，
 *      即使该 Agent 已有历史会话也不复用；行内不再摆名片小图标，「新对话」走显式入口；
 *   4. 会话筛选弹层「Agent」页签每个 Agent 选项带 20px Logo（含自定义 Logo），
 *      「不限 Agent」对齐不留空位错位；明暗主题与 390px 窄屏可用；
 *   5. v3 一体化名片骨架与零功能阉割：一张主卡含横向 hero（大头像 + 名称/状态/简介）、
 *      三个真实指标、平铺信息行（默认模型/接入方式/擅长任务/最近协作）、四个内嵌折叠行
 *      （conn/ident/cap/tech；就绪 Agent 默认收起、未登录默认展开 conn）与底部动作行；
 *      默认模型选择即时写入 window.__CLAB_PREFS__ 并经防抖 PATCH /api/preferences 持久化；
 *      Logo/返回/移除入口保留；「最近协作」只列该 Agent 真实会话，点击显式回历史会话。
 *
 * 运行：node scripts/verify-contacts-card.mjs（需先 npm run build）
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, process.env.CLAB_CONTACTS_DIST || 'dist');
const OUT = join(ROOT, '.render-check', 'contacts-card');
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

const CUSTOM_LOGO = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="4" fill="#0EC8A9"/></svg>').toString('base64')}`;
const AGENTS = [
  {
    id: 'workbuddy', name: 'WorkBuddy', vendor: 'v', kind: 'sdk', icon: 'workbuddy', logoUrl: CUSTOM_LOGO,
    color: '#0EC8A9', description: '通用编码助手', capabilities: ['chat'],
    familyName: 'WorkBuddy',
    skills: [{ id: 'sk-review', name: '代码审查', description: '审查改动并给出建议' }],
    status: { availability: 'ready', installed: true, version: '1' },
  },
  {
    id: 'zcode', name: 'ZCode', vendor: 'v', kind: 'cli', icon: 'zcode',
    color: '#3B82F6', description: '代码助手', capabilities: ['chat'],
    status: { availability: 'ready', version: '1' },
  },
  {
    id: 'gemini', name: 'Gemini CLI', vendor: 'v', kind: 'cli', icon: 'gemini',
    color: '#8B5CF6', description: 'Google CLI', capabilities: ['chat'],
    status: { availability: 'needs-auth', version: '1' },
  },
];
const CLAB_DIR = 'D:\\clab';
const now = Date.now();
const SESSIONS = [
  {
    id: 's-hist-wb', title: 'WorkBuddy 的历史会话', agent_id: 'workbuddy', model: 'm', kind: 'chat',
    project_id: 'p-clab', cwd: CLAB_DIR, created_at: new Date(now - 3600_000).toISOString(),
    updated_at: new Date(now - 3600_000).toISOString(), messageCount: 4,
  },
  {
    id: 's-hist-zc', title: 'ZCode 的旧讨论', agent_id: 'zcode', model: 'm', kind: 'chat',
    project_id: 'p-clab', cwd: CLAB_DIR, created_at: new Date(now - 7200_000).toISOString(),
    updated_at: new Date(now - 7200_000).toISOString(), messageCount: 2,
  },
];

const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent((req.url || '/').split('?')[0]);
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

async function newPage({ theme = 'light', viewport = { width: 1440, height: 900 } } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  await ctx.addInitScript(value => { localStorage.setItem('theme', value); }, theme);
  const patches = [];
  const prefsState = { agentDefaultModels: {} };
  await ctx.route('**/api/**', async route => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    const json = o => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (p === '/api/preferences' && route.request().method() === 'PATCH') {
      const body = JSON.parse(route.request().postData() || '{}');
      patches.push(body);
      if (body.agentDefaultModels) {
        prefsState.agentDefaultModels = { ...prefsState.agentDefaultModels, ...body.agentDefaultModels };
      }
      return json({ ...prefsState, ...body, agentDefaultModels: prefsState.agentDefaultModels });
    }
    if (/^\/api\/agents\/[^/]+\/models$/.test(p)) {
      if (p.includes('/api/agents/workbuddy/')) {
        return json({
          models: [{ modelId: 'wb-auto', name: 'Auto' }, { modelId: 'm', name: 'Sonnet 4.5' }],
          defaultModel: 'wb-auto', selectable: true, manual: false, configured: [], source: 'catalog',
        });
      }
      return json({ models: [], defaultModel: '', selectable: false, manual: false, configured: [], source: 'unknown' });
    }
    if (/^\/api\/agents\/[^/]+\/card-stats$/.test(p)) {
      return json({ turns: 42, avgMs: 65000, sampleN: 20, week: 5 });
    }
    if (/^\/api\/agents\/[^/]+\/account$/.test(p)) return json({ account: null });
    if (p === '/api/sessions') return json({ sessions: SESSIONS });
    if (p.startsWith('/api/sessions/')) {
      const s = SESSIONS.find(item => p.endsWith(`/${item.id}`));
      return json({ session: s ?? SESSIONS[0], messages: [] });
    }
    if (p === '/api/projects') return json({ projects: [{ id: 'p-clab', name: 'clab', path: CLAB_DIR }] });
    if (p === '/api/library/stats') return json({ byAgent: [{ agent: 'workbuddy' }, { agent: 'zcode' }], projects: [{ project_dir: CLAB_DIR }] });
    if (p === '/api/library/conversations') return json({ conversations: [], total: 0 });
    if (p === '/api/runs/active') return json({ runs: [] });
    if (p.includes('/api/agents')) return json({ agents: AGENTS });
    if (p === '/api/models') return json({ models: [{ modelId: 'm', name: 'Sonnet 4.5' }] });
    if (p === '/api/check-login') return json({ isLoggedIn: false, envConfigured: false, cliConfigured: false, envVars: {} });
    if (p === '/api/user-profile') return json({ nickname: '', avatar: '' });
    if (p === '/api/memory') return json({ core: '', user: '', skills: [] });
    return json({});
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => {
    if (m.type() === 'error' && !/Failed to load resource|favicon/i.test(m.text())) errors.push(m.text());
  });
  return { ctx, page, errors, patches };
}

async function setFold(page, key, open) {
  const fold = page.locator(`[data-profile-fold="${key}"]`);
  const isOpen = await fold.evaluate(el => el.open);
  if (isOpen !== open) await fold.locator('> summary').click();
  await page.waitForFunction(([k, v]) => document.querySelector(`[data-profile-fold="${k}"]`)?.open === v, [key, open]);
}

async function gotoContacts(page) {
  await page.goto(base + '/contacts', { waitUntil: 'networkidle' });
  await page.locator('[data-agent-row="workbuddy"]').waitFor();
  await page.waitForTimeout(500);
}

try {
  {
    const {ctx,page,errors} = await newPage({viewport:{width:1280,height:746}});
    page.setDefaultTimeout(8000);
    const agents = [
      {...AGENTS[0],vendor:'Tencent',logoUrl:undefined},
      ...['codex','opencode','claude','deepseek-harness','qoder','zcode','pi','antigravity'].map((id,i)=>({
        ...AGENTS[1],id,icon:id,name:['Codex','OpenCode','Claude Code','DeepSeek Harness','Qoder','ZCode','Pi','Antigravity'][i],
        vendor:id==='deepseek-harness'?'DeepSeek':id,description:'',capabilities:['chat','code','writing','tools'],
        status:{availability:'ready',installed:true},
      })),
      {...AGENTS[2],apiKeyOnly:true,vendor:'Google',status:{installed:true,availability:'needs-auth'}},
    ];
    await page.route(/\/api\/agents(?:\/probe)?(?:\?.*)?$/, r=>r.fulfill({json:{agents}}));
    await page.route('**/api/agents/custom', r=>r.fulfill({json:{agents:[]}}));
    await page.route('**/api/agent-credentials', r=>r.fulfill({json:{credentials:[
      {agentId:'gemini',name:'Gemini',keyEnvs:['GEMINI_API_KEY','GOOGLE_API_KEY'],baseUrlEnv:'GOOGLE_GEMINI_BASE_URL',configured:false},
      {agentId:'claude',name:'Claude Code',sharedProviderName:'示例服务',sharedProviderId:'demo',keyEnvs:['ANTHROPIC_API_KEY']},
    ]}}));
    await page.route('**/api/agents/deepseek-harness/models*', r=>r.fulfill({json:{
      models:[{modelId:'deepseek-v4-flash',name:'DeepSeek V4 Flash'}],defaultModel:'deepseek-v4-flash',selectable:true,
      sharedProvider:{id:'demo',name:'示例服务',automatic:false,available:true},
    }}));
    const settings = {providers:[{
      name:'小米 MiMo',id:'mimo',protocol:'openai-chat-completions',baseUrl:'https://api.xiaomimimo.com/v1',
      model:'', savedModels:['mimo-v2.5-pro','mimo-v2.5'], authType:'api-key',
      endpoints:[{protocol:'anthropic-messages', baseUrl:'https://api.xiaomimimo.com/anthropic',authType:'bearer'}],
    }, {
      name:'DeepSeek',id:'demo',protocol:'openai-chat-completions',baseUrl:'https://api.deepseek.com/v1',model:'deepseek-v4-flash',authType:'api-key',
    }], bindings:{claude:{providerId:'demo'}}, fallbackProviderId:null, nativeOnly:[]};
    await page.route('**/api/shared-providers', r=>r.fulfill({json:settings}));
    await page.route('**/api/shared-providers/bindings', r=>{
      const { changes } = r.request().postDataJSON();
      for(const {agent, providerId, nativeOnly, previousId} of changes) {
        ok((settings.bindings[agent]?.providerId ?? null) === previousId, '按当前来源切换');
        if(providerId) settings.bindings[agent]={providerId};
        else delete settings.bindings[agent];
        settings.nativeOnly=settings.nativeOnly.filter(id=>id!==agent);
        if(nativeOnly) settings.nativeOnly.push(agent);
      }
      return r.fulfill({json:settings});
    });
    await gotoContacts(page);
    await page.locator('[data-agent-row="deepseek-harness"]').click();
    await page.locator('[data-profile-model-trigger]').filter({hasText:/Flash/i}).waitFor();
    await page.screenshot({path:join(OUT,'profile-ready.png')});
    const top = async selector => (await page.locator(selector).first().boundingBox())?.y;
    ok(await top('[data-profile-actions]') < await top('[data-profile-stats]'), '就绪名片操作位于统计上方');
    await page.locator('[data-profile-provider] button').click();
    await page.locator('[data-save-bindings]').waitFor();
    ok(new URL(page.url()).searchParams.get('provider')==='custom-shared-demo', '从名片直接打开绑定的 API 服务');
    await gotoContacts(page);
    await page.locator('[data-agent-row="gemini"]').click();
    const key = page.locator('[data-credential-key=gemini] input');
    await key.waitFor();
    const keyBox = await key.boundingBox();
    ok(keyBox.y > 0 && keyBox.y+keyBox.height < 746 && !await page.locator('[data-agent-connection-test]').isVisible(),
      'Gemini 首屏可填密钥，检测信息默认收起');
    await page.screenshot({path:join(OUT,'profile-key.png')});
    await page.locator('[data-profile-checks] > summary').click();
    await page.locator('[data-agent-connection-test]').waitFor();
    await page.goto(base+'/settings?section=login');
    const search = page.getByRole('searchbox',{name:'搜索 Agent 名称'});
    await search.fill('gemini');
    await page.locator('[data-credential-row=gemini]').waitFor();
    ok(await page.locator('[data-credential-row]:visible').count()===1, '按名称筛选账号');
    await search.fill('');
    await page.screenshot({path:join(OUT,'settings-accounts.png')});
    ok(!await page.getByRole('button',{name:'多个 Agent 共用密钥'}).count(), '账号页不再提示跳转共享密钥');
    await page.locator('[data-settings-section=providers]').click();
    await page.locator('[data-assign-service=mimo]').waitFor();
    await page.screenshot({path:join(OUT,'settings-providers.png')});
    await page.locator('[data-assign-service=mimo]').click();
    const openCodeRow = page.locator('[data-shared-binding=opencode] label');
    await openCodeRow.hover();
    await page.waitForTimeout(220);
    const hover = await openCodeRow.evaluate(row => {
      const box = row.closest('[data-shared-bindings]').getBoundingClientRect();
      const r = row.getBoundingClientRect();
      return {radius:parseFloat(getComputedStyle(row).borderRadius), inset:Math.min(r.x-box.x, r.y-box.y, box.right-r.right),
        fill:getComputedStyle(row).backgroundColor};
    });
    ok(hover.radius>=6 && hover.inset>=4 && hover.fill!=='rgba(0, 0, 0, 0)', '悬停沿用圆角且与边框留白');
    await openCodeRow.locator('input').check();
    ok(await page.locator('[data-incompatible-agent=codex]').filter({hasText:'Responses'}).count()===1, '显示 Codex 协议要求');
    ok((await page.locator('[data-service-enabled-models]').innerText()).includes('mimo-v2.5-pro'), '已启用模型独立展示');
    await page.waitForTimeout(220);
    await page.screenshot({path:join(OUT,'settings-mimo.png')});
    await page.mouse.move(2,2);
    await page.waitForTimeout(220);
    ok(await openCodeRow.locator('input').isChecked() &&
      await openCodeRow.evaluate((row,fill)=>getComputedStyle(row).backgroundColor!==fill,hover.fill),'移开后悬停消失并保留勾选');
    await page.locator('[data-save-bindings]').click();
    await page.locator('[data-usage-summary]').filter({hasText:'OpenCode'}).waitFor();
    await gotoContacts(page);
    await page.locator('[data-nav-shared-models]').click();
    const source = page.locator('[data-agent-source=opencode] [role=combobox]');
    await source.filter({hasText:'小米 MiMo'}).waitFor();
    await page.screenshot({path:join(OUT,'settings-sources.png')});
    await source.click();
    await page.locator('[role=option][data-value=native]:visible').click();
    await source.filter({hasText:'原有配置'}).waitFor();
    ok(settings.nativeOnly.includes('opencode') && !settings.bindings.opencode, '切回原有登录');
    const codexSource=page.locator('[data-agent-source=codex] [role=combobox]');
    await codexSource.click();
    ok(await page.locator('[role=option][data-value=mimo]:visible').getAttribute('aria-disabled')==='true','未启用 Responses 的服务不可选');
    await page.locator('[role=option][data-value=demo]:visible').click();
    await codexSource.filter({hasText:'DeepSeek'}).waitFor();
    await page.locator('[data-settings-section=login]').click();
    await page.locator('[data-native-models-tab]').click();
    await page.locator('[data-model-route-settings]').waitFor();
    await page.screenshot({path:join(OUT,'settings-models.png')});
    await page.keyboard.press('Control+f');
    await page.keyboard.insertText('账号与服务');
    await page.locator('#settings-results [role=option]').first().waitFor();
    await page.keyboard.press('Enter');
    await page.locator('[data-credential-toggle=claude]').click();
    ok(!await page.locator('[data-credential-row=claude] a, [data-credential-key=claude]').count(), '旧名称可搜索，账号不重复编辑共享密钥');
    await page.setViewportSize({width:390,height:760});
    const chooser = page.getByRole('combobox',{name:'设置分区'});
    await chooser.click();
    const menu = page.locator('[role=listbox]:visible').last();
    await menu.waitFor();
    const bounds = await menu.boundingBox();
    ok(bounds && bounds.x>=0 && bounds.x+bounds.width<=391, '窄窗分区选择器在可视范围内');
    await page.keyboard.press('Escape');
    ok(!errors.length,'账号、服务商和模型列表切换没有页面异常',errors.join(' '));
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await newPage();
    const tests = [], components = [];
    await page.route('**/api/agent-runtimes**', route => {
      if (route.request().method() === 'POST') components.push(new URL(route.request().url()).pathname);
      return route.fulfill({ json: { runtimes: [
        { id: 'zcode', phase: 'idle', managed: '1', checkedAt: components.length ? Date.now() : undefined },
      ] } });
    });
    let scans = 0;
    await page.route('**/api/agents/probe', route => {
      scans++;
      return route.fulfill({ json: { agents: [
        ...AGENTS,
        { ...AGENTS[0], id: 'mimo-desktop', name: 'MiMo', kind: 'mcp',
          diagnostic: { class: 'ok', source: 'runtime', at: new Date().toISOString() } },
        { ...AGENTS[1], id: 'customcli-test', custom: true, name: 'My agent' },
        { ...AGENTS[1], id: 'uninstalled', status: { installed: false, availability: 'not-installed' } },
      ] } });
    });
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route('**/api/agents/canary', async route => {
      tests.push(route.request().postDataJSON());
      await hold;
      return route.fulfill({ json: { ok: true } });
    });
    await gotoContacts(page);
    ok(await page.locator('[data-agent-status="ready"]').first().innerText() === '可用', '可直接聊天，不显示待办式提示');
    await page.getByRole('button', { name: '检查组件更新' }).click();
    await page.getByText('组件已是最新版本').waitFor({ timeout: 5000 });
    ok(components.join() === '/api/agent-runtimes/zcode/check' && !tests.length, '检查组件版本不发测试消息');
    const batch = page.locator('[data-batch-connection-test]');
    await page.getByPlaceholder('搜索 Agent').fill('WorkBuddy');
    const before = await page.getByRole('dialog').count();
    await batch.click();
    await page.getByText('测试中 0/4').waitFor({ timeout: 5000 });
    await batch.evaluate(button => button.click());
    await page.screenshot({ path: join(OUT, 'batch-connections.png') });
    const after = await page.getByRole('dialog').count();
    ok(scans === 1 && after === before, '单击直接检查完整通讯录，不弹窗，测试中防重复点击',
      `探测 ${scans} 次，新增弹窗 ${after-before} 个`);
    ok(tests.length === 2, '同时只测试两位助手');
    release();
    await page.getByText(/连接测试完成/).waitFor({ timeout: 5000 });
    ok(tests.every(item => item.wait && item.batch) &&
      tests.map(item => item.agentId).sort().join() === 'customcli-test,mimo-desktop,workbuddy,zcode',
      '忽略搜索过滤，包括已验证、MiMo 和自建助手，跳过未安装和未登录助手');
    const handoff = page.locator('[data-assistant-handoff="contacts"]');
    ok(!await handoff.count(), '全部通过时不显示交接');
    await page.route('**/api/agents/canary', route => route.fulfill({ json: {
      ok: route.request().postDataJSON().agentId !== 'workbuddy',
    } }));
    await batch.click();
    await handoff.waitFor();
    ok((await handoff.innerText()).includes('（1）'), '批量连接测试仅交接失败项');
    ok(!errors.length, '批量测试页面无错误', errors.join(' | '));
    await ctx.close();
  }
  // ══════════ [1] 空态与行点击：打开名片，不跳历史会话 ══════════
  console.log('\n[1] 通讯录空态与行点击打开名片');
  {
    const { ctx, page, errors, patches } = await newPage();
    await gotoContacts(page);

    const empty = page.locator('[data-contacts-empty]');
    await empty.waitFor();
    const emptyText = await empty.innerText();
    ok(/选择一位 Agent 查看名片/.test(emptyText), '空态标题引导查看名片', emptyText.replace(/\n/g, ' / '));
    ok(!/从左侧选一个 Agent 开始对话|发起会话/.test(emptyText), '空态不再用聊天式标题或「发起会话」按钮');

    const profileCount = await page.locator('[data-agent-profile]').count();
    const rowCount = await page.locator('[data-agent-row]').count();
    ok(profileCount === rowCount && rowCount === 3, '每个 Agent 行恰好一个资料入口（无多余名片小图标）', `${profileCount}/${rowCount}`);
    ok(await page.locator('[data-agent-profile="workbuddy"]').count() === 1, '在线 Agent 的 data-agent-profile 唯一');

    await page.screenshot({ path: join(OUT, '01-contacts-empty-light.png') });
    await page.locator('[data-agent-row="workbuddy"]').click();
    await page.waitForURL(u => u.pathname === '/contacts' && u.searchParams.get('agent') === 'workbuddy', { timeout: 10000 });
    await page.locator('[data-agent-detail-page]').waitFor();
    ok(!await page.locator('[data-assistant-handoff="agent"]').count(), '可用的 Agent 名片不增加按钮');
    ok(!/\/chat\//.test(page.url()), '点 WorkBuddy 行进入名片而非历史会话 /chat/s-hist-wb', new URL(page.url()).pathname + new URL(page.url()).search);

    const rowBtn = page.locator('[data-agent-row="workbuddy"]');
    ok((await rowBtn.getAttribute('aria-current')) === 'true', '当前行带 aria-current');
    const isActive = await rowBtn.evaluate(el => !!el.closest('.tc-list-item')?.classList.contains('is-active'));
    ok(isActive, '当前行容器带 .is-active 选中态');

    // hero 视觉骨架与分组收纳
    ok(await page.locator('[data-profile-hero]').count() === 1, '名片有横向 hero 卡容器');
    const avBox = await page.locator('[data-agent-logo-upload]').boundingBox();
    const nameBox = await page.locator('[data-profile-hero]').getByRole('heading', { name: 'WorkBuddy' }).boundingBox();
    ok(!!avBox && !!nameBox && avBox.width >= 60 && Math.abs(avBox.y - nameBox.y) < 20,
      'hero 左侧大头像（≥60px）与右侧名称同一横排',
      avBox && nameBox ? `avatar=${Math.round(avBox.width)}x${Math.round(avBox.height)} 顶差=${Math.round(avBox.y - nameBox.y)}px` : '');
    ok(await page.locator('[data-profile-hero] [data-start-chat]').count() === 1 &&
      await page.locator('[data-start-chat]').count() === 1,
      '「发起新对话」主按钮在名片卡内底部操作区且全页唯一');
    const ctaBox = await page.locator('[data-start-chat]').boundingBox();
    ok(!!ctaBox && ctaBox.height >= 32, '主按钮命中高度 ≥32px', ctaBox ? `h=${Math.round(ctaBox.height)}` : '');
    ok(await page.locator('[data-profile-description]').count() === 1 &&
      (await page.locator('[data-agent-detail-page]').innerText()).split('通用编码助手').length === 2 &&
      await page.getByText('介绍', { exact: true }).count() === 0,
      '简介在 hero 展示一次，下方不再重复「介绍」区块');

    // v3 一体化：四个折叠行内嵌在同一张主卡内，卡外零折叠组
    ok(await page.locator('[data-profile-fold]').count() === 4 &&
      await page.locator('[data-profile-hero] [data-profile-fold]').count() === 4 &&
      await page.locator('[data-profile-group]').count() === 4,
      '四个折叠行全部内嵌在 data-profile-hero 主卡内（卡外零折叠组）');
    const foldKeys = await page.$$eval('[data-profile-fold]', els => els.map(e => e.getAttribute('data-profile-fold')));
    ok(foldKeys.join(',') === 'conn,ident,cap,tech', '折叠行顺序为 conn/ident/cap/tech', foldKeys.join(','));
    const foldTitles = await page.$$eval('[data-profile-fold] > summary > span:first-child', els => els.map(e => e.textContent.trim()));
    ok(foldTitles.join(',') === '登录与连接,账号信息,能力与技能,高级设置', '折叠行标题文案正确', foldTitles.join(','));

    const groupOpen = key => page.locator(`[data-profile-fold="${key}"]`).evaluate(el => el.open);
    ok(!(await groupOpen('conn')) && !(await groupOpen('ident')) && !(await groupOpen('cap')) && !(await groupOpen('tech')) &&
      !(await page.locator('[data-agent-connection]').isVisible()),
      '已就绪 Agent 四个折叠行默认全部收起（连接排障收纳进 conn）');
    ok(await page.locator('[data-profile-transport]').isVisible() &&
      (await page.locator('[data-profile-transport]').innerText()).includes('接入方式'),
      '接入方式平铺行在折叠区外直接可见');

    await page.waitForFunction(() => document.querySelector('[data-stat-turns]')?.textContent?.trim() === '42', null, { timeout: 5000 });
    const avgText = (await page.locator('[data-stat-avg]').innerText()).trim();
    const weekText = (await page.locator('[data-stat-week]').innerText()).trim();
    ok(avgText === '1分5秒' && weekText === '5', '三个指标展示真实返回的轮次/近20轮均耗/本周交付', `均耗=${avgText} 本周=${weekText}`);
    await page.screenshot({ path: join(OUT, '02-contact-card-default.png') });

    const skillSummary = page.locator('[data-profile-fold="cap"] > summary');
    const skillSummaryH = (await skillSummary.boundingBox())?.height ?? 0;
    ok(skillSummaryH >= 40, '内嵌折叠行 summary 命中高度 ≥40px（min-h-11）', `h=${Math.round(skillSummaryH)}`);
    await skillSummary.focus();
    await page.keyboard.press('Enter');
    ok(await groupOpen('cap') && await page.locator('[data-agent-skills]').isVisible(),
      '内嵌折叠行支持键盘聚焦 summary + Enter 展开');
    await skillSummary.focus();
    await page.keyboard.press('Enter');
    ok(!(await groupOpen('cap')), '再次按 Enter 可收起内嵌折叠行');

    await setFold(page, 'ident', true);
    ok(await page.locator('[data-agent-identity]').isVisible(), '展开「身份与账号」后身份信息可见');

    // 默认模型（第 1 种语义）：标准 ModelSelectPopup 选择 → 即时生效 + 防抖 PATCH 持久化
    await page.locator('[data-profile-model-trigger]').click();
    await page.locator('[data-model-popup]').waitFor({ state: 'visible', timeout: 5000 });
    ok(await page.locator('[data-model-id="m"]').count() === 1, '默认模型菜单复用 ModelSelectPopup 并列出 Agent 模型');
    await page.screenshot({ path: join(OUT, '02b-default-model-menu.png') });
    await page.locator('[data-model-id="m"]').click();
    await page.locator('[data-model-popup]').waitFor({ state: 'hidden', timeout: 5000 });
    ok((await page.locator('[data-profile-model-trigger]').innerText()).includes('Sonnet 4.5'),
      '选中后触发器立即显示新模型名');
    ok(await page.evaluate(() => window.__CLAB_PREFS__?.agentDefaultModels?.workbuddy) === 'm',
      '选中后同步写入 window.__CLAB_PREFS__.agentDefaultModels');
    ok(await groupOpen('ident') && await page.locator('[data-agent-identity]').isVisible(),
      '操作默认模型不重置已展开的折叠行');
    await page.waitForTimeout(450);
    ok(patches.some(b => b?.agentDefaultModels?.workbuddy === 'm'),
      '防抖后向 /api/preferences 发出含 agentDefaultModels.workbuddy 的 PATCH', JSON.stringify(patches));

    await setFold(page, 'tech', true);
    ok(await page.locator('[data-hide-agent]').isVisible() &&
      await page.locator('[data-agent-logo-reset]').isVisible() &&
      await page.locator('[data-profile-logo-manage]').isVisible(),
      '技术与管理折叠行内含移除入口（两步确认）、更换/恢复 Logo');
    ok(await page.locator('[data-agent-logo-upload]').isVisible() && await page.locator('[data-detail-back]').isVisible(),
      'Logo 上传入口与返回键保留');
    await setFold(page, 'ident', false);
    await setFold(page, 'tech', false);

    const recent = page.locator('[data-profile-recent]');
    ok(await recent.count() === 1 && (await recent.innerText()).includes('最近协作') &&
      await page.locator('[data-profile-recent-session="s-hist-wb"]').count() === 1 &&
      await page.locator('[data-profile-recent-session="s-hist-zc"]').count() === 0,
      '「最近协作」只列当前 Agent 的真实相关会话（不含他人会话）');
    await page.screenshot({ path: join(OUT, '02-contact-card-selected.png') });

    // 未就绪 Agent：conn 默认展开且「派发任务」禁用并给原因
    await page.locator('[data-agent-row="gemini"]').click();
    await page.locator('[data-assistant-handoff="agent"]').waitFor();
    await page.waitForURL(u => u.searchParams.get('agent') === 'gemini', { timeout: 10000 });
    ok(await page.locator('[data-profile-fold="conn"]').evaluate(el => el.open) &&
      await page.locator('[data-agent-connection]').isVisible(),
      '未登录 Agent 默认展开「连接与凭据」并直接露出连接区');
    ok(await page.locator('[data-profile-dispatch]').isDisabled() &&
      !!(await page.locator('[data-profile-dispatch]').getAttribute('title')),
      '不可聊 Agent 的「派发任务」禁用并带原因 title');

    // 键盘：直接聚焦 ZCode 行按 Enter 也应打开名片
    await page.locator('[data-agent-row="zcode"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForURL(u => u.searchParams.get('agent') === 'zcode', { timeout: 10000 });
    ok(true, '键盘聚焦行按 Enter 也能打开名片');

    // 不可用 Agent 的处理按钮仍在、不显示「新对话」
    ok(await page.locator('[data-agent-new-chat="gemini"]').count() === 0, '未登录 Agent 行不显示「新对话」按钮');
    ok(await page.locator('[data-agent-diag-action="gemini"]').isVisible(), '未登录 Agent 行保留处理按钮');

    // 「最近协作」是显式回历史会话的补充入口（与主按钮新建草稿区分）
    await page.locator('[data-agent-row="workbuddy"]').click();
    await page.waitForURL(u => u.searchParams.get('agent') === 'workbuddy', { timeout: 10000 });
    await page.locator('[data-profile-recent-session="s-hist-wb"]').click();
    await page.waitForURL(u => u.pathname === '/chat/s-hist-wb', { timeout: 10000 });
    ok(true, '点「最近协作」chip 显式回到对应历史会话 /chat/s-hist-wb');

    ok(errors.length === 0, '控制台与页面无错误', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  // ══════════ [1b] 深色主题下的名片骨架 ══════════
  console.log('\n[1b] 名片深色主题');
  {
    const { ctx, page, errors } = await newPage({ theme: 'dark' });
    await gotoContacts(page);
    await page.locator('[data-agent-row="workbuddy"]').click();
    await page.locator('[data-agent-detail-page]').waitFor();
    ok(await page.evaluate(() => document.documentElement.classList.contains('dark')), '深色主题已生效');
    ok(await page.locator('[data-profile-hero]').isVisible() &&
      await page.locator('[data-profile-hero] [data-profile-fold]').count() === 4 &&
      await page.locator('[data-profile-transport]').isVisible(),
      '深色下一体化 hero 主卡、四个内嵌折叠行与接入方式平铺行可见');
    await setFold(page, 'conn', true);
    ok(await page.locator('[data-agent-connection]').isVisible(), '深色下展开「连接与凭据」后连接区可见');
    await page.screenshot({ path: join(OUT, '02-dark-contact-card.png') });
    await page.route('**/api/agents/canary', route => route.fulfill({ json: { ok: true } }));
    const [request] = await Promise.all([
      page.waitForRequest(r => r.url().endsWith('/api/agents/canary') && r.method() === 'POST'),
      page.locator('[data-agent-connection-test] button').click(),
    ]);
    const payload = request.postDataJSON();
    ok(payload?.agentId === 'workbuddy' && payload.wait === true, '名片连接测试只请求当前 Agent 并等待结果');
    ok(errors.length === 0, '深色名片控制台与页面无错误', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }
  // ══════════ [2] 两个显式入口都新建会话，不复用历史 ══════════
  console.log('\n[2] 「新对话」与「发起新对话」均创建新草稿');
  {
    const { ctx, page, errors } = await newPage();
    await gotoContacts(page);

    await page.locator('[data-agent-row="workbuddy"]').click();
    await page.locator('[data-agent-detail-page]').waitFor();
    const ctaText = (await page.locator('[data-start-chat]').innerText()).trim();
    ok(/发起新对话/.test(ctaText), '名片主按钮文案为「发起新对话」', ctaText);

    // 名片第 1 种「默认模型」端到端落到新建草稿会话上
    await page.locator('[data-profile-model-trigger]').click();
    await page.locator('[data-model-popup]').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('[data-model-id="m"]').click();
    await page.locator('[data-model-popup]').waitFor({ state: 'hidden', timeout: 5000 });

    await page.locator('[data-start-chat]').click();
    await page.waitForURL(/\/chat\//, { timeout: 10000 });
    const idFromCard = new URL(page.url()).pathname.split('/chat/')[1];
    ok(!!idFromCard && idFromCard !== 's-hist-wb', '名片主按钮不复用已有历史会话 s-hist-wb', `新 id=${idFromCard}`);
    await page.locator('[data-model-trigger]').waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(600);
    const draftModelText = (await page.locator('[data-model-trigger]').first().innerText()).trim();
    ok(draftModelText.includes('Sonnet 4.5') || draftModelText.includes('m'),
      '名片设置的默认模型随新草稿会话生效（不沿用别的模型）', draftModelText);

    await page.locator('nav button[aria-label="通讯录"]').click();
    await page.locator('[data-agent-row="workbuddy"]').waitFor();
    const rowNewBtn = page.locator('[data-agent-new-chat="workbuddy"]');
    await rowNewBtn.waitFor();
    const btnHeight = (await rowNewBtn.boundingBox())?.height ?? 0;
    ok(btnHeight >= 28, '行尾「新对话」是带文字的紧凑按钮（≥28px 高）', `高 ${Math.round(btnHeight)}px`);

    await rowNewBtn.click();
    await page.waitForURL(/\/chat\//, { timeout: 10000 });
    const idFromRow = new URL(page.url()).pathname.split('/chat/')[1];
    ok(!!idFromRow && idFromRow !== 's-hist-wb' && idFromRow !== idFromCard,
      '行尾「新对话」同样新建会话且与上一次草稿不同', `新 id=${idFromRow}`);

    ok(errors.length === 0, '控制台与页面无错误', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  // ══════════ [3] 会话筛选 Agent 列表带 Logo（浅色 + 深色） ══════════
  console.log('\n[3] 会话筛选弹层 Agent Logo');
  for (const theme of ['light', 'dark']) {
    const { ctx, page, errors } = await newPage({ theme });
    await page.goto(base + '/', { waitUntil: 'networkidle' });
    await page.locator('[data-conversation-filter-toggle]').click();
    await page.locator('[data-conversation-filters]').waitFor();
    await page.waitForTimeout(300);

    const wbSlot = page.locator('[data-filter-agent-logo="workbuddy"]');
    const wbAvatar = wbSlot.locator('[data-agent-avatar]');
    ok(await wbAvatar.count() === 1, `[${theme}] WorkBuddy 选项显示 Logo 头像`);
    const box = await wbAvatar.boundingBox();
    ok(box && Math.round(box.width) === 20 && Math.round(box.height) === 20, `[${theme}] Logo 尺寸为 20×20`, box ? `${box.width}x${box.height}` : '');

    const customImg = wbSlot.locator('img[data-agent-avatar-image]');
    ok(await customImg.count() === 1 && (await customImg.getAttribute('src')) === CUSTOM_LOGO,
      `[${theme}] 自定义 logoUrl 在筛选项中生效`);
    ok(await page.locator('[data-filter-agent-logo="zcode"] [data-agent-avatar]').count() === 1,
      `[${theme}] 无自定义图标的 ZCode 也渲染 Logo 槽`);

    const logoCount = await page.locator('[data-conversation-filters] [data-agent-avatar]').count();
    ok(logoCount === 2, `[${theme}] 「不限 Agent」不硬塞 Logo（Logo 数 = Agent 选项数 = 2）`, `count=${logoCount}`);

    const textLeftWb = await page.getByRole('button', { name: 'WorkBuddy', exact: true }).locator('span.min-w-0.flex-1').evaluate(el => el.getBoundingClientRect().left);
    const allBtn = page.getByRole('button', { name: /不限 Agent/ });
    const textLeftAll = await allBtn.locator('span.min-w-0.flex-1').evaluate(el => el.getBoundingClientRect().left);
    ok(Math.abs(textLeftWb - textLeftAll) <= 1, `[${theme}] 「不限 Agent」与 Agent 名称左边缘对齐`, `diff=${Math.round(Math.abs(textLeftWb - textLeftAll))}px`);

    await page.screenshot({ path: join(OUT, `03-${theme}-filter-agent-logos.png`) });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    ok(await page.locator('[data-conversation-filters]').count() === 0, `[${theme}] Escape 关闭筛选弹层`);
    ok(errors.length === 0, `[${theme}] 控制台与页面无错误`, errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  // ══════════ [4] 390px 窄屏：名片单栏切换与无横向溢出 ══════════
  console.log('\n[4] 390px 窄屏可用性');
  {
    const { ctx, page, errors } = await newPage({ viewport: { width: 390, height: 800 } });
    await gotoContacts(page);
    await page.locator('[data-agent-row="workbuddy"]').click();
    await page.locator('[data-agent-detail-page]').waitFor();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    ok(overflow <= 1, '名片详情页在 390px 无横向溢出', `超出 ${overflow}px`);
    for (const key of ['conn', 'ident', 'cap', 'tech']) await setFold(page, key, true);
    const openOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    ok(openOverflow <= 1, '390px 下展开全部折叠行仍无横向溢出', `超出 ${openOverflow}px`);
    await page.screenshot({ path: join(OUT, '04-narrow-contact-card.png') });

    await page.locator('[data-detail-back]').click();
    await page.locator('[data-agent-row="workbuddy"]').waitFor();
    ok(await page.locator('[data-agent-new-chat="workbuddy"]').isVisible(), '窄屏返回列表后行尾「新对话」仍可见可点');
    ok(errors.length === 0, '窄屏控制台与页面无错误', errors.slice(0, 2).join(' | '));
    await ctx.close();
  }
  // Only a desktop app, an existing but unusable program and a missing runtime
  // must lead to three different outcomes without downloading real programs.
  {
    const fixture = (id, name, evidence = {}) => ({
      id, name, kind: 'cli', icon: id, capabilities: ['chat'],
      status: { availability: 'not-installed', installed: false, ...evidence },
    });
    AGENTS.push(
      fixture('antigravity', 'Antigravity CLI', {
        desktopInstallations: [{ name: 'Antigravity 桌面版', path: 'C:/Programs/Antigravity.exe' }],
      }),
      fixture('claude', 'Claude Code', { sdkMissing: true, version: '2.1', binaryPath: 'C:/tools/claude.cmd' }),
      fixture('opencode', 'OpenCode'),
      { ...fixture('key-only', 'Key only', { availability:'needs-auth', installed:true }), apiKeyOnly:true },
    );
    const { ctx, page, errors } = await newPage({ viewport: { width: 1170, height: 780 } });
    const calls = [];
    await page.route('**/api/agent-runtimes**', route => {
      if (route.request().method() === 'POST') calls.push(new URL(route.request().url()).pathname);
      return route.fulfill({ json: { runtimes: ['antigravity', 'claude', 'opencode'].map(id =>
        ({ id, phase: 'idle', source: 'fixture' })) } });
    });
    await gotoContacts(page);
    await page.locator('[data-contacts-get-agents]').click();
    const tile = page.locator('[data-get-agents-row="antigravity"]');
    ok((await tile.innerText()).includes('需要安装运行组件'), '添加目录明确提示缺少运行组件');
    await tile.click();
    const profile = page.locator('[data-agent-detail-page]');
    await profile.locator('[data-runtime-action="install"]').waitFor({ timeout: 5000 });
    ok((await profile.innerText()).includes('已找到桌面应用'), '选中后直接进入名片，识别已有桌面应用');
    ok(!/CLI|SDK|ACP/.test(await profile.innerText()), '默认状态不展示接入协议');
    await setFold(page, 'tech', true);
    ok((await profile.innerText()).includes('Antigravity.exe'), '展开技术信息后展示检测依据');
    await page.locator('[data-agent-row="claude"]').click();
    await profile.locator('[data-runtime-id="claude"]').waitFor();
    ok(!await profile.locator('[data-runtime-action="install"]').count(), '发现本机程序时不重复安装');
    const claude = AGENTS.find(a => a.id === 'claude');
    claude.status = { availability:'not-installed', installed:false, sdkMissing:true,
      desktopInstallations:[{name:'Claude Desktop',path:'C:/Apps/Claude/Claude.exe'}] };
    await page.reload();
    await profile.locator('[data-runtime-id="claude"]').waitFor();
    ok((await profile.innerText()).includes('请在桌面版打开 Code') &&
      (await page.locator('[data-agent-row="claude"]').innerText()).includes('已装桌面版'), '只装 Claude Desktop 时引导初始化 Code');
    await profile.screenshot({path:join(OUT, 'claude-desktop-only.png')});
    claude.status = { availability:'not-installed', installed:false, sdkBinaryMissing:true };
    await page.reload();
    await page.locator('[data-agent-row="claude"]').click();
    await profile.locator('[data-runtime-id="claude"]').waitFor();
    ok((await profile.innerText()).includes('已找到 Claude Agent SDK') &&
      (await page.locator('[data-agent-row="claude"]').innerText()).includes('已识别 SDK'), '检测到 SDK 后仅提示缺少运行文件');
    await page.locator('[data-agent-row="key-only"]').click();
    ok((await profile.innerText()).includes('需要 API 密钥'), '密钥接入在名片和列表显示相同的引导');
    ok(calls.length === 0, '选中和查看详情不会自动安装');
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/agent-runtimes/opencode/install')),
      page.locator('[data-agent-diag-action="opencode"]').click(),
    ]);
    ok(calls.length === 1 && calls[0] === '/api/agent-runtimes/opencode/install', '行尾安装只请求目标 Agent 一次');
    ok(!errors.length, '添加和安装流程无页面异常');
    await ctx.close();
  }
  {
    const agent = AGENTS.find(a => a.id === 'opencode');
    agent.login = { command: 'opencode', args: ['auth', 'login'] };
    const { ctx, page, errors } = await newPage({ viewport: { width: 1170, height: 780 } });
    const requests = [];
    let phase = 'idle';
    await page.route('**/api/agent-runtimes**', route => {
      const endpoint = new URL(route.request().url()).pathname;
      if (endpoint.endsWith('/install')) phase = 'installing';
      if (endpoint.endsWith('/cancel')) phase = 'cancelled';
      return route.fulfill({ json: { runtimes: [{ id: agent.id, source: 'fixture', phase }] } });
    });
    await page.route('**/api/agents/opencode?probe=1', route => route.fulfill({ json: { agent } }));
    await page.route('**/api/agents/login-terminal/**', route => {
      const req = route.request();
      if (req.method() === 'POST') requests.push({ url: req.url(), body: req.postDataJSON() });
      return route.fulfill({ json: { agentId: agent.id, running: true, pty: true, output: 'Choose provider\n> Local account\n  API key' } });
    });
    await gotoContacts(page);
    const install = page.locator('[data-agent-diag-action="opencode"]');
    await install.click();
    await page.locator('[data-runtime-action="cancel"]').click();
    await page.locator('[data-runtime-action="install"]').waitFor();
    ok(!requests.length, '取消安装不会发起登录');
    await page.locator('[data-runtime-action="install"]').click();
    await page.locator('[data-runtime-action="cancel"]').waitFor();
    await page.locator('[data-agent-row="workbuddy"]').click();
    phase = 'idle';
    await page.waitForResponse(r => r.url().endsWith('/api/agent-runtimes'), { timeout: 6000 });
    ok(!requests.length, '切换名片后，后台任务完成不拉起授权');
    await install.click();
    await page.locator('[data-runtime-action="cancel"]').waitFor();
    agent.status = { installed: true, availability: 'needs-auth' };
    phase = 'idle';
    const dialog = page.locator('[data-login-terminal]');
    await dialog.getByText('Local account', { exact: true }).waitFor({ timeout: 8000 });
    ok(!await dialog.locator('[data-login-terminal-output]').isVisible() &&
      !await dialog.locator('[data-login-terminal-input]').count(), '默认仅呈现当前选择，不展示终端和自由输入');
    await dialog.locator('summary').click();
    await dialog.locator('[data-login-terminal-input]').waitFor();
    ok(await dialog.locator('.clab-feature-heading [data-avatar-frame]').isVisible() &&
      await dialog.locator('.clab-feature-footer [data-login-terminal-input]').isVisible(),
      '交互登录复用带 Agent 标志的公共弹窗和固定底栏');
    await dialog.locator('summary').click();
    ok(requests.length === 1 && requests[0].body.agentId === agent.id, '安装后仅为当前仍需登录的 Agent 发起一次授权');
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/login-terminal/write')),
      dialog.getByRole('button', { name: '下一项' }).click(),
    ]);
    ok(requests[1]?.body.key === 'down' && requests[1].body.attemptId === requests[0].body.attemptId,
      '不需要输入命令，菜单按键绑定本次登录');
    await page.screenshot({ path: join(OUT, 'runtime-login.png') });
    await page.setViewportSize({ width: 340, height: 610 });
    await dialog.getByRole('button', { name: '确认', exact: true }).waitFor();
    ok(await dialog.evaluate(el => [...el.querySelectorAll('.clab-feature-body, .clab-feature-footer, [data-login-navigation]')]
      .every(row => row.scrollWidth <= row.clientWidth + 1)), '窄窗登录提示、菜单与底栏不横向溢出');
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/login-terminal/stop')),
      dialog.getByRole('button', { name: '取消登录' }).click(),
    ]);
    ok(requests.at(-1)?.body.attemptId === requests[0].body.attemptId, '取消只停止当前弹窗发起的授权');
    const previous = requests.length;
    agent.status = { installed: true, availability: 'ready' };
    await page.setViewportSize({ width: 1080, height: 720 });
    await page.locator('[data-agent-open-login]').first().click();
    await dialog.getByText(/已沿用本机连接/).waitFor({ timeout: 5000 });
    ok(requests.length === previous, '复检发现本机已登录时，直接沿用已有连接');
    await dialog.locator('.clab-feature-actions button').click();
    await dialog.waitFor({ state: 'hidden' });
    const actions = [];
    const provider = { id: 'demo', name: '示例服务', model: 'sample', authType: 'api-key',
      protocol: 'openai-chat-completions', baseUrl: 'https://example.invalid/v1' };
    await page.route('**/api/shared-providers**', route => {
      const req = route.request();
      if (req.method() === 'GET') return route.fulfill({ json: { providers: [
        provider, { ...provider, id: 'another', name: '不兼容服务', protocol: 'gemini' },
      ], bindings: {} } });
      actions.push({ path: new URL(req.url()).pathname, body: req.postDataJSON() });
      return route.fulfill({ json: { ok: true } });
    });
    await page.locator('[data-agent-api-access]').getByText('兼容模型服务').click();
    const access = page.locator('[data-agent-api-dialog]');
    await access.getByText('示例服务', { exact: true }).waitFor();
    ok(!await access.getByText('不兼容服务').count() && !actions.length, '只列出兼容的已存服务，不自动测试或切换');
    await access.locator('[data-test-service]').click();
    await access.getByText('连接正常').waitFor();
    ok(actions.length === 1 && actions[0].path.endsWith('/demo/test') &&
      actions[0].body.model === provider.model && actions[0].body.protocol === provider.protocol, '按用户选择的服务和模型测试，不修改关联');
    await access.getByRole('button', { name: '用于 OpenCode' }).click();
    await access.waitFor({ state: 'hidden' });
    const change = actions[1]?.body.changes?.[0];
    ok(actions.length === 2 && change?.agent === 'opencode' && change.providerId === provider.id &&
      change.model === 'sample' && requests.length === previous, '选择 API 只关联当前 Agent 和模型，不触发账号登录');
    ok(!errors.length, '安装和授权衔接无页面异常');
    await ctx.close();
  }
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${total - failures.length}/${total} 通过`);
if (failures.length) {
  console.log(`失败 ${failures.length} 项：`);
  for (const f of failures) console.log(`  · ${f}`);
}
console.log(`截图目录：${OUT}`);
process.exit(failures.length ? 1 : 0);
