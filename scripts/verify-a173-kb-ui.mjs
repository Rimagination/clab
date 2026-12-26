/**
 * A173 闸门：知识库设置、出处弹窗与会话头部。
 *
 * 不依赖 dist/，用 esbuild 把真实组件 + 真实主题令牌打成临时夹具页，
 * 再用 Playwright 拦住 /api/** 喂固定数据。
 *
 * 覆盖：
 *   [1] 主界面不再有查资料按钮/来源选择/常驻面板
 *   [2] 设置 → 知识库：加载骨架、索引统计、空态、错误重试
 *   [3] 范围策略必须显式确认，确认前后 PATCH 隔离
 *   [4] 资料源绑定、索引提示、解绑与读取失败重试
 *   [5] 自动停 / 手动关的区分与恢复入口
 *   [6] 逐 Agent 主动检索开关与不支持通道
 *   [7] 重建确认量化提示、浅深主题对比度、窄屏无横向溢出
 *   [8] 本轮出处弹窗与正文引用编号联动，打开不触发检索
 *   [9] 单聊 / 群聊头部三档宽度降级
 *
 * 运行：node scripts/verify-a173-kb-ui.mjs
 */
import { pickEnum } from './lib/enum-select.mjs';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';

const ROOT = process.cwd();
const OUT = join(ROOT, '.render-check', 'kb-ui');
const FIXTURE_DIR = join(tmpdir(), 'clab-kb-a173-fixture');
const SHOTS = join(OUT, 'shots');
const HEADER_SHOTS = join(ROOT, '.render-check', 'header');
import { resolveChromePath } from './lib/chrome.mjs';
const CHROME = resolveChromePath();

const failures = [];
const checks = { total: 0 };
function ok(condition, label, detail) {
  checks.total++;
  if (condition) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

function parseCssColor(value) {
  const match = /rgba?\(([^)]+)\)/.exec(value || '');
  if (!match) return null;
  const parts = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
}

function relativeLuminance(color) {
  const channel = v => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

function buttonContrast(button) {
  const bg = parseCssColor(button.bg);
  const fg = parseCssColor(button.color);
  if (!bg || !fg) return 0;
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function themeTokensFromIndexCss(css) {
  let next = css
    .replace(/@tailwind\s+[a-z]+;/g, '')
    .replace(/@import\s+'\.\/[^']+\.css';/g, '');
  const marker = '@layer utilities {';
  const start = next.indexOf(marker);
  if (start >= 0) {
    let depth = 0;
    let end = -1;
    for (let i = next.indexOf('{', start); i < next.length; i++) {
      if (next[i] === '{') depth++;
      else if (next[i] === '}') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end >= 0) next = next.slice(0, start) + next.slice(end + 1);
  }
  return next;
}

const FIXTURE_ENTRY = String.raw`
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { KbSettingsPanel } from '../../../src/components/kb/KbSettingsPanel';
import { KbAnswerCitations, kbCellText, useKbAnswerReferences } from '../../../src/components/kb/KbAnswerCitations';
import { FeatureDialog } from '../../../src/components/FeatureDialog';
import { KbReferences } from '../../../src/components/kb/KbReferences';
import { KB_PANEL_EVENT } from '../../../src/components/kb/panelEvents';
import { ChatHeader } from '../../../src/components/ChatHeader';
import { GroupChatHeader } from '../../../src/components/GroupChatHeader';
import './tokens.css';
import '../../../src/kb-ui.css';

const params = new URLSearchParams(window.location.search);
const scenario = params.get('state') || 'ready';
const mode = params.get('mode') || 'settings';
const headerWidth = Number(params.get('w') || 1280);

let allowProject = false;
let allowAll = false;
let disabledReason = scenario === 'auto' ? 'auto_failure' : scenario === 'manual' ? 'user' : null;
let chunkCount = scenario === 'empty' ? 0 : 386;
let sizeBytes = scenario === 'empty' ? 0 : 1887436;
let lastBackfillAt = scenario === 'empty' ? null : '2026-11-03T02:18:00.000Z';
let statusDelay = scenario === 'loading' ? 3000 : 0;
let statusFailOnce = scenario === 'statusError';
let toolFailOnce = scenario === 'toolError';
let sourcesFailOnce = scenario === 'sourcesError';

let toolAgents = [
  { id: 'claude', name: 'Claude Code', supported: true, enabled: false },
  { id: 'workbuddy', name: 'WorkBuddy', supported: true, enabled: false },
  { id: 'http-agent', name: 'HTTP 助手', supported: false, enabled: false },
];

let bindings = [
  { id: 'my-zotero', kind: 'zotero', group: 'materials', label: '研究组 Zotero', path: 'D:/Library/zotero.sqlite',
    indexedAt: '2026-11-03T02:18:00Z', documents: 12 },
  { id: 'my-papers', kind: 'papers', group: 'papers', label: '光伏项目论文', path: 'D:/Library/papers',
    indexedAt: '2026-11-03T02:18:00Z', documents: 6 },
];

const calls = [];
window.__kbCalls = calls;
window.__kbOpened = null;

function disabledSessions() {
  if (!disabledReason) return [];
  return [{
    sessionId: 's1',
    reason: disabledReason,
    sourceKind: 'direct',
    consecutiveFailures: disabledReason === 'auto_failure' ? 3 : 0,
    lastError: disabledReason === 'auto_failure' ? '索引写入失败：SQLITE_BUSY' : null,
  }];
}

function statusPayload() {
  const disabled = disabledSessions();
  return {
    initialized: chunkCount > 0,
    chunkCount: chunkCount,
    sessionCount: chunkCount > 0 ? 8 : 0,
    sizeBytes: sizeBytes,
    lastBackfillAt: lastBackfillAt,
    scopePolicy: { allowProject: allowProject, allowAll: allowAll },
    policy: { allowProject: allowProject, allowAll: allowAll },
    optedOut: 0,
    disabledSessionCount: disabled.length,
    disabledByReason: {
      user: disabled.filter(s => s.reason === 'user').length,
      autoFailure: disabled.filter(s => s.reason === 'auto_failure').length,
    },
    disabledSessions: disabled,
  };
}

function toolPolicyPayload() {
  return {
    maxPerTurn: 2,
    evidenceMaxPerTurn: 6,
    agents: toolAgents.map(agent => ({ ...agent })),
  };
}

function json(data, statusCode) {
  return new Response(JSON.stringify(data), {
    status: statusCode || 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

window.fetch = async function (input, init) {
  const url = String(input);
  const method = ((init && init.method) || 'GET').toUpperCase();
  let body = null;
  if (init && init.body) {
    try { body = JSON.parse(init.body); } catch { body = null; }
  }
  calls.push({ method: method, url: url, body: body });

  if (url === '/api/knowledge/sources' && method === 'GET') {
    if (sourcesFailOnce) {
      sourcesFailOnce = false;
      return json({ error: '资料源暂时不可用' }, 503);
    }
    return json({ sources: bindings });
  }
  if (url === '/api/knowledge/sources' && method === 'POST') {
    const source = {
      id: 'local-added',
      group: body && body.kind === 'papers' ? 'papers' : 'materials',
      documents: 0,
      indexedAt: null,
      label: body && body.label ? body.label : '野外调查 PDF',
      kind: body && body.kind ? body.kind : 'papers',
      path: body && body.path ? body.path : '',
    };
    bindings.push(source);
    return json({ source });
  }
  if (url === '/api/knowledge/sources/local-added/index' && method === 'POST') {
    const source = bindings.find(item => item.id === 'local-added');
    if (source) {
      source.documents = 4;
      source.indexedAt = '2026-11-04T02:18:00Z';
      source.warningCount = 1;
      source.warnings = ['扫描件暂未提取文字'];
    }
    return json({ source });
  }
  if (url === '/api/knowledge/sources/local-added' && method === 'DELETE') {
    bindings = bindings.filter(source => source.id !== 'local-added');
    return json({ ok: true });
  }
  if (url.indexOf('/api/kb/sessions/') >= 0 && method === 'PATCH') {
    if (body && body.indexed) disabledReason = null;
    else disabledReason = 'user';
    return json({ sessionId: 's1', chunks: 0, skipped: false, reason: null, state: null });
  }
  if (url.indexOf('/api/kb/policy') >= 0 && method === 'PATCH') {
    if (body && typeof body.allowProject === 'boolean') allowProject = body.allowProject;
    if (body && typeof body.allowAll === 'boolean') allowAll = body.allowAll;
    return json({ allowProject: allowProject, allowAll: allowAll });
  }
  if (url.indexOf('/api/kb/status') >= 0) {
    if (statusFailOnce) {
      statusFailOnce = false;
      return json({ error: '状态读取失败' }, 503);
    }
    if (statusDelay > 0) {
      const wait = statusDelay;
      statusDelay = 0;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
    return json(statusPayload());
  }
  if (url.indexOf('/api/kb/tool-policy') >= 0) {
    if (method === 'PATCH') {
      const target = toolAgents.find(agent => agent.id === (body && body.agentId));
      if (target && typeof body.enabled === 'boolean') target.enabled = body.enabled;
      return json(toolPolicyPayload());
    }
    if (toolFailOnce) {
      toolFailOnce = false;
      return json({ error: '助手设置读取失败' }, 503);
    }
    return json(toolPolicyPayload());
  }
  if (url.indexOf('/api/kb/backfill') >= 0 || url.indexOf('/api/kb/rebuild') >= 0) {
    chunkCount = 120;
    sizeBytes = 712000;
    lastBackfillAt = '2026-11-03T03:00:00.000Z';
    return json({
      sessions: 8, indexedSessions: 8, skippedSessions: 1,
      messages: 42, chunks: 120, errors: 0, since: null,
    });
  }
  if (url === '/api/kb/search' && method === 'POST') {
    return json({ query: '', scope: 'workspace', mode: 'fts', scopeApplied: 'workspace', hits: [], tokensUsed: 0, filteredOut: 0, topK: 4, maxTokens: 900 });
  }
  if (url.indexOf('/api/sessions') >= 0) {
    return json({ sessions: [
      { id: 's1', title: '重构权限中间件', kind: 'direct', created_at: '2026-11-02T09:00:00.000Z' },
      { id: 's2', title: '产品与研发协作群', kind: 'group', created_at: '2026-11-01T07:00:00.000Z' },
    ] });
  }
  return json({});
};

const answerRefs = [
  {
    citationId: 'c1', sessionId: 's1', sessionTitle: '重构权限中间件', sourceType: 'direct',
    role: 'assistant', agentId: 'claude', timeEnd: '2026-11-02T10:20:00.000Z',
    snippet: '把 token 注入逻辑收回到权限中间件，失败时统一 fail closed。',
    locator: '第 3 节', messageIds: ['m1'],
  },
  {
    citationId: 'c2', sessionId: 's2', sessionTitle: '产品与研发协作群', sourceType: 'group',
    role: 'assistant', agentId: 'workbuddy', timeEnd: '2026-11-01T08:05:00.000Z',
    snippet: '先跑近 90 天，确认切片质量后再补全量。',
    locator: 'Section 2', messageIds: ['m2'],
  },
];

function FixtureAnswer({ empty }) {
  const refs = useKbAnswerReferences();
  return <p>{kbCellText(empty ? '未检索到资料。' : '论文证据 [KB:c1]。', refs, text => text)}</p>;
}

function ReferencesFixture() {
  const empty = scenario === 'empty';
  const citations = empty ? [] : answerRefs;
  const trace = { messageId: 'a1', citations: citations, citedIds: empty ? [] : ['c1'] };
  const message = { id: 'a1', content: empty ? '未检索到资料。' : '论文证据 [KB:c1]。', kbRefs: citations };
  const [request, setRequest] = useState();
  useEffect(() => {
    const onOpen = event => setRequest(event.detail);
    window.addEventListener(KB_PANEL_EVENT, onOpen);
    return () => window.removeEventListener(KB_PANEL_EVENT, onOpen);
  }, []);
  return (
    <MemoryRouter>
      <div style={{ padding: 24, maxWidth: 720 }}>
        <KbAnswerCitations sessionId="s1" message={message}>
          <FixtureAnswer empty={empty} />
        </KbAnswerCitations>
        {request && (
          <FeatureDialog
            key={(request.trace ? request.trace.messageId : '') + ':' + (request.citationId || '')}
            title="本轮出处"
            width={480}
            anchor="data-kb-references-dialog"
            onClose={() => setRequest(undefined)}
          >
            <div className="clab-feature-body kb-references-dialog">
              <KbReferences
                sessionId="s1"
                trace={request.trace}
                request={request}
                onOpenConversation={(sessionId, messageId) => {
                  window.__kbOpened = { sessionId: sessionId, messageId: messageId };
                }}
              />
            </div>
          </FeatureDialog>
        )}
      </div>
    </MemoryRouter>
  );
}

function SettingsFixture() {
  return (
    <div style={{ padding: '24px 24px 48px', maxWidth: 820, margin: '0 auto' }}>
      <KbSettingsPanel />
    </div>
  );
}

function HeaderFixture() {
  const agent = {
    id: 'qoder',
    name: 'Qoder 本地代码助手 · 工作区知识库索引与检索（这是一个用于验证窄宽截断的长名字示例）',
    kind: 'cli',
    capabilities: [],
    status: { availability: 'ready', message: '当前可用', updatedAt: '2026-11-03T00:00:00.000Z' },
  };
  const scenarioInfo = { id: 'coding', label: '编码', description: '代码编写与重构', color: '#0052D9' };
  return (
    <MemoryRouter>
      <div style={{ width: headerWidth, overflow: 'hidden', background: 'var(--tc-surface-chrome)' }}>
        <ChatHeader
          agent={agent}
          fallbackTitle="未注册 Agent"
          isLoading={false}
          scenario={scenarioInfo}
          cwd="C:/work/clab/knowledge-base-ui"
          onCwdChange={function () {}}
          workspaceOpen={false}
          onToggleWorkspace={function () {}}
          onOpenSession={function () {}}
          sessionId="s1"
          sessionTitle="重构权限中间件"
        />
      </div>
    </MemoryRouter>
  );
}

function GroupHeaderFixture() {
  const members = [
    { id: 'claude', name: 'Claude Code', kind: 'cli', capabilities: [],
      status: { availability: 'ready', message: '当前可用', updatedAt: '2026-11-03T00:00:00.000Z' } },
    { id: 'qoder', name: 'Qoder', kind: 'cli', capabilities: [],
      status: { availability: 'ready', message: '当前可用', updatedAt: '2026-11-03T00:00:00.000Z' } },
    { id: 'workbuddy', name: 'WorkBuddy', kind: 'cli', capabilities: [],
      status: { availability: 'busy', message: '忙碌', updatedAt: '2026-11-03T00:00:00.000Z' } },
    { id: 'cursor', name: 'Cursor', kind: 'cli', capabilities: [],
      status: { availability: 'offline', message: '离线', updatedAt: '2026-11-03T00:00:00.000Z' } },
    { id: 'gemini', name: 'Gemini CLI', kind: 'cli', capabilities: [],
      status: { availability: 'offline', message: '离线', updatedAt: '2026-11-03T00:00:00.000Z' } },
  ];
  return (
    <MemoryRouter>
      <div style={{ width: headerWidth, overflow: 'hidden', background: 'var(--tc-surface-chrome)' }}>
        <GroupChatHeader
          title="产品与研发协作群 · 知识库索引与检索验收（这是一个用于验证群聊窄宽截断的长群名示例）"
          members={members}
          messages={[]}
          onlineCount={2}
          onRename={function () {}}
          onShowAgentDetail={function () {}}
          settingsOpen={false}
          onSettingsOpenChange={function () {}}
        />
      </div>
    </MemoryRouter>
  );
}

if (mode === 'header') createRoot(document.getElementById('root')).render(<HeaderFixture />);
else if (mode === 'group') createRoot(document.getElementById('root')).render(<GroupHeaderFixture />);
else if (mode === 'references') createRoot(document.getElementById('root')).render(<ReferencesFixture />);
else createRoot(document.getElementById('root')).render(<SettingsFixture />);
`;

const SRC_ROOT = join(ROOT, 'src').replace(/\\/g, '/');
const FIXTURE_SOURCE = FIXTURE_ENTRY.replace(/'\.\.\/\.\.\/\.\.\/src\//g, `'${SRC_ROOT}/`);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const server = createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(req.url.split('?')[0]);
    if (path === '/') path = '/index.html';
    const file = join(FIXTURE_DIR, path);
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch (error) {
    res.writeHead(404).end(String(error));
  }
});

await mkdir(OUT, { recursive: true });
await mkdir(FIXTURE_DIR, { recursive: true });
await mkdir(SHOTS, { recursive: true });
await mkdir(HEADER_SHOTS, { recursive: true });

const indexCss = await readFile(join(ROOT, 'src', 'index.css'), 'utf8');
await writeFile(join(FIXTURE_DIR, 'tokens.css'), themeTokensFromIndexCss(indexCss), 'utf8');
await writeFile(join(FIXTURE_DIR, 'entry.tsx'), FIXTURE_SOURCE, 'utf8');
await writeFile(
  join(FIXTURE_DIR, 'index.html'),
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<link rel="stylesheet" href="./entry.css">' +
    '<link rel="stylesheet" href="./utilities.css"></head>' +
    '<body style="margin:0;background:var(--td-bg-color-page)"><div id="root"></div>' +
    '<script src="./entry.js"></script></body></html>',
  'utf8'
);

const utilities = await postcss([
  tailwindcss({
    config: join(ROOT, 'tailwind.config.js'),
    content: [`${join(ROOT, 'src').replace(/\\/g, '/')}/**/*.{tsx,ts}`],
    corePlugins: { preflight: false },
  }),
]).process('@tailwind utilities;', { from: undefined });
await writeFile(join(FIXTURE_DIR, 'utilities.css'), utilities.css, 'utf8');

const logosDir = join(ROOT, 'src/assets/brand-logos');
const imageTypes = { '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp' };
const logoUrls = Object.fromEntries(await Promise.all((await readdir(logosDir))
  .filter(file => extname(file) in imageTypes)
  .map(async file => [`./assets/brand-logos/${file}`,
    `data:${imageTypes[extname(file)]};base64,${(await readFile(join(logosDir, file))).toString('base64')}`])));
await build({
  entryPoints: [join(FIXTURE_DIR, 'entry.tsx')],
  outdir: FIXTURE_DIR,
  entryNames: 'entry',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.glob': 'kbFixtureGlob' },
  banner: { js: `const kbFixtureGlob = pattern => pattern.startsWith('./assets/brand-logos/') ? ${JSON.stringify(logoUrls)} : {};` },
  nodePaths: [join(ROOT, 'node_modules')],
  loader: { '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' },
  logLevel: 'silent',
});

for (const name of ['entry.tsx', 'tokens.css']) {
  await unlink(join(FIXTURE_DIR, name)).catch(() => {});
}

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const context = await browser.newContext({
  viewport: { width: 760, height: 1100 },
  deviceScaleFactor: 1,
});

const FREEZE_CSS = '*, *::before, *::after { transition: none !important; animation: none !important; }';

async function openSettings(state, opts = {}) {
  const page = await context.newPage();
  await page.setViewportSize(opts.viewport || { width: 760, height: 1100 });
  await page.goto(`${base}/index.html?mode=settings&state=${state}`, { waitUntil: 'load' });
  if (opts.freeze !== false) await page.addStyleTag({ content: FREEZE_CSS });
  if (opts.theme === 'dark') {
    await page.evaluate(() => document.documentElement.classList.add('dark'));
  }
  await page.waitForSelector('.kb-settings-panel');
  if (opts.wait !== false) {
    if (state === 'empty') await page.waitForSelector('[data-kb-empty]');
    else if (state === 'statusError') await page.waitForSelector('[data-kb-error]');
    else if (state === 'loading') await page.waitForSelector('[data-kb-skeleton]');
    else await page.waitForSelector('[data-kb-stats]');
  }
  return page;
}

async function openReferences(state, theme) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 760, height: 700 });
  await page.goto(`${base}/index.html?mode=references&state=${state}`, { waitUntil: 'load' });
  await page.addStyleTag({ content: FREEZE_CSS });
  if (theme === 'dark') await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForSelector('[data-kb-refs]');
  return page;
}

async function openHeader(mode, width, theme) {
  const page = await context.newPage();
  await page.setViewportSize({ width, height: 140 });
  await page.goto(`${base}/index.html?mode=${mode}&w=${width}`, { waitUntil: 'load' });
  await page.addStyleTag({ content: FREEZE_CSS });
  await page.waitForSelector('.chat-row');
  if (theme === 'dark') {
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  }
  return page;
}

try {
  console.log('\n[1] 主界面不再保留手动查资料入口');
  const appSrc = await readFile(join(ROOT, 'src/App.tsx'), 'utf8');
  const inputSrc = await readFile(join(ROOT, 'src/components/ChatInput.tsx'), 'utf8');
  const chatHeaderSrc = await readFile(join(ROOT, 'src/components/ChatHeader.tsx'), 'utf8');
  const groupWorkSrc = await readFile(join(ROOT, 'src/components/GroupWorkSettings.tsx'), 'utf8');
  const actionsSrc = await readFile(join(ROOT, 'src/components/ConversationActions.tsx'), 'utf8');
  const oldPanel = await readFile(join(ROOT, 'src/components/kb/KnowledgeBasePanel.tsx'), 'utf8').then(() => true, () => false);
  ok(!oldPanel, '常驻知识库面板组件已删除');
  ok(!appSrc.includes('KnowledgeBasePanel') && !appSrc.includes('data-kb-docked'), '主界面不挂载常驻知识库面板');
  ok(appSrc.includes('data-kb-references-dialog') && appSrc.includes('/settings?section=knowledge'),
    '出处弹窗与设置的知识库入口接通');
  ok(!inputSrc.includes('data-kb-composer-search') && !inputSrc.includes('kb-composer-excerpts')
    && !inputSrc.includes('useComposerPicks'), '输入区不再提供查资料按钮与来源选择');
  ok(!chatHeaderSrc.includes('KbScopeChip') && !chatHeaderSrc.includes('data-kb-chip'), '会话头部不再显示知识库范围 chip');
  ok(!groupWorkSrc.includes('KbScopeChip') && !groupWorkSrc.includes('onOpenKnowledge'), '群设置不再重复知识库入口');
  ok(actionsSrc.includes('patchKbSession') && actionsSrc.includes('kb-exclude'), '会话菜单提供「从知识库排除」');

  console.log('\n[2] 设置 → 知识库：加载骨架与统计');
  const skel = await openSettings('loading', { freeze: false, wait: false });
  await skel.waitForSelector('[data-kb-skeleton]');
  const skelInfo = await skel.evaluate(() => {
    const root = document.querySelector('[data-kb-skeleton]');
    const stats = root ? root.querySelector('.kb-stats') : null;
    const fill = document.querySelector('.kb-skel-fill');
    return {
      role: root ? root.getAttribute('role') : null,
      aria: root ? root.getAttribute('aria-label') : null,
      text: root ? root.innerText.trim() : null,
      stats: root ? root.querySelectorAll('[data-kb-skel-stat]').length : 0,
      columns: stats ? getComputedStyle(stats).gridTemplateColumns.split(' ').filter(Boolean).length : 0,
      animation: fill ? getComputedStyle(fill).animationName : null,
      legacy: document.querySelectorAll('.kb-loading').length,
    };
  });
  ok(skelInfo.role === 'status', '骨架承担 role=status', skelInfo.role || '');
  ok(skelInfo.aria === '正在读取索引状态…', '骨架有可读的 aria 文本', skelInfo.aria || '');
  ok(skelInfo.text === '', '骨架不显示可见文字', JSON.stringify(skelInfo.text));
  ok(skelInfo.stats === 4, '索引状态骨架按 4 项统计铺满', `${skelInfo.stats} 项`);
  ok(skelInfo.columns === 2, '设置面板的索引统计采用双列布局', `${skelInfo.columns} 列`);
  ok(!!skelInfo.animation && skelInfo.animation !== 'none', '骨架块带脉冲动效', skelInfo.animation || '');
  ok(skelInfo.legacy === 0, '旧的单行加载语已移除');
  await skel.screenshot({ path: join(SHOTS, 'kb-skeleton-light.png') });
  await skel.evaluate(() => document.documentElement.classList.add('dark'));
  await skel.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await skel.screenshot({ path: join(SHOTS, 'kb-skeleton-dark.png') });
  await skel.waitForSelector('[data-kb-stats]', { timeout: 8000 });
  ok((await skel.locator('[data-kb-skeleton]').count()) === 0, '加载完成后骨架消失，交回真实内容');
  await skel.close();

  console.log('\n[3] 索引统计、维护动作与空态');
  const ready = await openSettings('ready');
  await ready.waitForSelector('[data-kb-tool-agents]');
  await ready.waitForSelector('.kb-bindings');
  const stats = await ready.evaluate(() => ({
    chunks: document.querySelector('[data-kb-stat="chunks"]')?.innerText || '',
    size: document.querySelector('[data-kb-stat="size"]')?.innerText || '',
    last: document.querySelector('[data-kb-stat="last"]')?.innerText || '',
    sessions: document.querySelector('[data-kb-stat="sessions"]')?.innerText || '',
    refreshName: document.querySelector('[data-kb-refresh-status]')?.getAttribute('aria-label') || '',
    refreshTitle: document.querySelector('[data-kb-refresh-status]')?.getAttribute('title') || '',
    searchInputs: document.querySelectorAll('[data-kb-search-input]').length,
    searchCalls: window.__kbCalls.filter(c => c.url.indexOf('/api/kb/search') >= 0).length,
  }));
  ok(/386/.test(stats.chunks) && /1\.8 MB/.test(stats.size) && /8/.test(stats.sessions),
    '四项索引统计显示实际记录', `${stats.chunks} | ${stats.size} | ${stats.sessions}`);
  ok(!!stats.last && !/—/.test(stats.last), '最近索引时间有值', stats.last.replace(/\s+/g, ' '));
  ok(stats.refreshName === '刷新索引状态' && stats.refreshName === stats.refreshTitle,
    '刷新按钮有本地化名称与 tooltip');
  ok(stats.searchInputs === 0 && stats.searchCalls === 0, '设置页不包含手动检索台，也不发起 kb.search');
  const statusBefore = await ready.evaluate(() => window.__kbCalls.filter(c => c.url.indexOf('/api/kb/status') >= 0).length);
  await ready.locator('[data-kb-refresh-status]').click();
  await ready.waitForFunction(n => window.__kbCalls.filter(c => c.url.indexOf('/api/kb/status') >= 0).length > n, statusBefore);
  ok(true, '刷新按钮重新读取索引状态');

  await ready.locator('[data-kb-rebuild]').click();
  await ready.waitForSelector('[data-kb-rebuild-confirm]');
  const confirmText = await ready.locator('[data-kb-rebuild-confirm]').innerText();
  ok(confirmText.includes('不影响聊天记录'), '重建前提示不影响聊天记录');
  ok(/重建会清空\s*386\s*个切片/.test(confirmText), '重建提示写明会清空的切片数量', confirmText);
  ok(await ready.locator('[data-kb-rebuild-confirm]').evaluate(el => {
    const s = getComputedStyle(el);
    return s.borderLeftWidth === '3px' && s.borderLeftStyle === 'solid';
  }), '重建确认有左侧危险色实心条');
  await ready.locator('[data-kb-rebuild-confirm]').getByRole('button', { name: '取消' }).click();
  await ready.locator('[data-kb-rebuild-confirm]').waitFor({ state: 'detached' });
  ok((await ready.evaluate(() => window.__kbCalls.filter(c => c.url.indexOf('/api/kb/rebuild') >= 0).length)) === 0,
    '取消重建不会发起不可逆动作');
  await ready.locator('[data-kb-rebuild]').click();
  await ready.locator('[data-kb-rebuild-confirm]').getByRole('button', { name: '确认重建' }).click();
  await ready.waitForSelector('[data-kb-feedback]');
  const rebuildFeedback = await ready.locator('[data-kb-feedback]').innerText();
  ok(rebuildFeedback.includes('重建完成') && rebuildFeedback.includes('120 个切片'),
    '确认后才执行重建并显示结果', rebuildFeedback.replace(/\s+/g, ' '));
  ok(/120/.test(await ready.locator('[data-kb-stat="chunks"]').innerText()), '重建后统计刷新');
  await ready.locator('[data-kb-backfill="full"]').click();
  await ready.waitForFunction(() => document.querySelector('[data-kb-feedback]')?.innerText.includes('全量回填完成'));
  const backfillFeedback = await ready.locator('[data-kb-feedback]').innerText();
  ok(backfillFeedback.includes('跳过 1 个会话'), '回填输出跳过会话数量', backfillFeedback.replace(/\s+/g, ' '));
  await ready.close();

  const emptyPage = await openSettings('empty');
  ok(await emptyPage.locator('[data-kb-empty]').isVisible(), '空态不是空白页');
  const emptyText = await emptyPage.locator('[data-kb-empty]').innerText();
  ok(emptyText.includes('还没有建立索引') && emptyText.includes('先建索引'), '空态说明并提供建索引动作');
  await emptyPage.locator('[data-kb-empty-action]').click();
  await emptyPage.waitForSelector('[data-kb-feedback]');
  const emptyFeedback = await emptyPage.locator('[data-kb-feedback]').innerText();
  ok(emptyFeedback.includes('回填完成') && emptyFeedback.includes('跳过 1 个会话'), '空态建索引后有完成反馈',
    emptyFeedback.replace(/\s+/g, ' '));
  ok((await emptyPage.locator('[data-kb-empty]').count()) === 0, '索引完成后空态消失');
  ok((await emptyPage.locator('[data-kb-stats]').count()) === 1, '索引完成后展示统计');
  await emptyPage.close();

  const statusErrorPage = await openSettings('statusError');
  await statusErrorPage.waitForSelector('[data-kb-error]');
  ok((await statusErrorPage.locator('[data-kb-error]').innerText()).includes('状态读取失败'), '状态读取失败保留真实原因');
  await statusErrorPage.locator('[data-kb-error]').getByRole('button', { name: '重试' }).click();
  await statusErrorPage.waitForSelector('[data-kb-stats]');
  ok((await statusErrorPage.locator('[data-kb-error]').count()) === 0, '重试成功后错误提示消失');
  await statusErrorPage.close();

  console.log('\n[4] 检索范围策略必须显式确认');
  const policyPage = await openSettings('ready');
  await policyPage.waitForSelector('[data-kb-policy-section]');
  const workspaceRow = await policyPage.locator('[data-kb-policy="workspace"]').innerText();
  ok(workspaceRow.includes('默认') && workspaceRow.includes('本工作区'), '本工作区标注为默认范围');
  ok((await policyPage.locator('[data-kb-policy="project"]').getAttribute('data-kb-policy-enabled')) === 'false'
    && (await policyPage.locator('[data-kb-policy="all"]').getAttribute('data-kb-policy-enabled')) === 'false',
    '本项目与全部默认关闭');
  const patchCount = () => policyPage.evaluate(() =>
    window.__kbCalls.filter(c => c.url.indexOf('/api/kb/policy') >= 0 && c.method === 'PATCH').length);
  await policyPage.locator('[data-kb-policy="project"] [data-kb-policy-action]').click();
  await policyPage.waitForSelector('[data-kb-scope-notice="project"]');
  const noticeText = await policyPage.locator('[data-kb-scope-notice="project"]').innerText();
  ok(noticeText.includes('其他会话内容可能被检索'), '开启提示写明其他会话内容可被检索');
  ok((await patchCount()) === 0, '点范围本身不会静默改写策略');
  await policyPage.locator('[data-kb-scope-notice="project"]').getByRole('button', { name: '取消' }).click();
  await policyPage.locator('[data-kb-scope-notice="project"]').waitFor({ state: 'detached' });
  ok((await patchCount()) === 0, '取消后仍不写入策略');
  await policyPage.locator('[data-kb-policy="project"] [data-kb-policy-action]').click();
  await policyPage.locator('[data-kb-scope-confirm]').click();
  await policyPage.waitForFunction(() =>
    document.querySelector('[data-kb-policy="project"]')?.getAttribute('data-kb-policy-enabled') === 'true');
  const projectCall = await policyPage.evaluate(() =>
    window.__kbCalls.filter(c => c.url.indexOf('/api/kb/policy') >= 0 && c.method === 'PATCH').at(-1));
  ok(projectCall && projectCall.body && projectCall.body.allowProject === true, '确认后写入 allowProject=true');
  ok((await policyPage.locator('[data-kb-scope-feedback]').innerText()).includes('已开启「本项目及子目录」检索范围'),
    '开启后有明确反馈');
  await policyPage.locator('[data-kb-policy="project"] [data-kb-policy-action]').click();
  await policyPage.waitForFunction(() =>
    document.querySelector('[data-kb-policy="project"]')?.getAttribute('data-kb-policy-enabled') === 'false');
  const disableCall = await policyPage.evaluate(() =>
    window.__kbCalls.filter(c => c.url.indexOf('/api/kb/policy') >= 0 && c.method === 'PATCH').at(-1));
  ok(disableCall && disableCall.body && disableCall.body.allowProject === false, '关闭时写入 allowProject=false');
  ok((await policyPage.locator('[data-kb-scope-feedback]').innerText()).includes('已关闭「本项目及子目录」检索范围'),
    '关闭后有明确反馈');
  await policyPage.locator('[data-kb-policy="all"] [data-kb-policy-action]').click();
  await policyPage.locator('[data-kb-scope-notice="all"]').waitFor();
  await policyPage.locator('[data-kb-scope-confirm]').click();
  await policyPage.waitForFunction(() =>
    document.querySelector('[data-kb-policy="all"]')?.getAttribute('data-kb-policy-enabled') === 'true');
  const allCall = await policyPage.evaluate(() =>
    window.__kbCalls.filter(c => c.url.indexOf('/api/kb/policy') >= 0 && c.method === 'PATCH').at(-1));
  ok(allCall && allCall.body && allCall.body.allowAll === true, '全部范围也需确认后才写入 allowAll=true');
  await policyPage.close();

  console.log('\n[5] 资料源绑定、索引提示与解绑');
  const sourcesPage = await openSettings('ready');
  await sourcesPage.waitForSelector('.kb-bindings');
  ok((await sourcesPage.locator('[data-kb-binding]').count()) === 2, '已有资料源正常展示');
  await pickEnum(sourcesPage.getByRole('combobox', { name: '资料类型' }), 'papers');
  await sourcesPage.getByLabel(/资料源名称/).fill('野外调查 PDF');
  await sourcesPage.getByLabel(/本机路径/).fill('D:/Papers/fieldwork');
  await sourcesPage.getByRole('button', { name: '添加资料源' }).click();
  const added = sourcesPage.locator('[data-kb-binding="local-added"]');
  await added.getByText('待建立索引').waitFor();
  const mutations = () => sourcesPage.evaluate(() =>
    window.__kbCalls.filter(c => c.url.indexOf('/knowledge/sources') >= 0 && c.method !== 'GET'));
  ok((await mutations()).length === 1 && (await mutations())[0].body.path === 'D:/Papers/fieldwork',
    '绑定资料源不会自行建立索引');
  ok((await sourcesPage.locator('[data-kb-source-feedback]').innerText()).includes('点「建立索引」后即可检索'),
    '添加后有明确下一步提示');
  await added.getByRole('button', { name: '建立索引' }).click();
  await added.getByText('4 条证据', { exact: false }).waitFor();
  ok((await sourcesPage.locator('[data-kb-source-feedback]').innerText()).includes('索引已更新，共 4 条证据'),
    '建立索引后反馈证据数量');
  await added.getByText('1 条索引提示').click();
  ok(await added.getByText('扫描件暂未提取文字').isVisible(), '部分文件无法提取时显示索引提示');
  ok(await added.getByRole('button', { name: '更新索引' }).isVisible(), '已建索引有更新入口');
  await added.getByRole('button', { name: '解除绑定', exact: true }).click();
  await added.getByRole('button', { name: '确认解除绑定' }).click();
  await added.waitFor({ state: 'detached' });
  ok((await sourcesPage.locator('[data-kb-source-feedback]').innerText()).includes('已解除「野外调查 PDF」的绑定'),
    '解绑后有反馈');
  ok((await mutations()).length === 3, '解绑在确认后才发起 DELETE');
  await sourcesPage.close();

  const sourcesErrorPage = await openSettings('sourcesError', { wait: false });
  await sourcesErrorPage.waitForSelector('[data-kb-sources-error]');
  ok((await sourcesErrorPage.locator('[data-kb-sources-error]').innerText()).includes('资料源暂时不可用'),
    '资料源读取失败显示原因');
  await sourcesErrorPage.locator('[data-kb-sources-retry]').click();
  await sourcesErrorPage.waitForSelector('[data-kb-binding="my-zotero"]');
  ok((await sourcesErrorPage.locator('[data-kb-sources-error]').count()) === 0, '资料源重试成功后恢复列表');
  await sourcesErrorPage.close();

  console.log('\n[6] 已排除会话：自动停 / 手动关');
  const autoPage = await openSettings('auto');
  await autoPage.waitForSelector('[data-kb-excluded-section]');
  const autoRow = autoPage.locator('[data-kb-session="s1"]');
  ok((await autoRow.getAttribute('data-kb-stop-reason')) === 'auto', '自动停使用 auto_failure 语义');
  const autoText = await autoPage.locator('[data-kb-excluded-section]').innerText();
  ok(autoText.includes('自动停') && autoText.includes('连续失败 3 次'), '自动停写明连续失败次数');
  ok(autoText.includes('索引写入失败：SQLITE_BUSY'), '自动停保留真实错误');
  await autoRow.locator('[data-kb-session-action]').click();
  await autoPage.waitForSelector('[data-kb-session-feedback]');
  ok((await autoPage.locator('[data-kb-session-feedback]').innerText()).includes('已恢复「重构权限中间件」的索引资格'),
    '恢复索引后有反馈');
  const restoreCall = await autoPage.evaluate(() =>
    window.__kbCalls.find(c => c.url.indexOf('/api/kb/sessions/') >= 0 && c.method === 'PATCH'));
  ok(!!restoreCall && restoreCall.body.indexed === true, '恢复索引调用 PATCH indexed=true');
  await autoPage.waitForSelector('[data-kb-excluded-empty]');
  ok(true, '恢复后从排除清单移除并显示空态');
  await autoPage.close();

  const manualPage = await openSettings('manual');
  await manualPage.waitForSelector('[data-kb-session="s1"]');
  ok((await manualPage.locator('[data-kb-session="s1"]').getAttribute('data-kb-stop-reason')) === 'user',
    '手动关使用 user 语义');
  const manualText = await manualPage.locator('[data-kb-excluded-section]').innerText();
  ok(manualText.includes('你手动关') && manualText.includes('你手动关闭了这条会话的索引'), '手动关有独立标签与说明');
  ok(manualText.includes('恢复索引'), '手动关同样提供恢复入口');
  await manualPage.close();

  console.log('\n[7] 助手主动检索开关');
  const toolsPage = await openSettings('ready');
  await toolsPage.waitForSelector('[data-kb-tool-agents]');
  const toolSectionText = await toolsPage.locator('[data-kb-tool-section]').innerText();
  ok(toolSectionText.includes('每轮最多 2 次') && toolSectionText.includes('默认全部关闭'),
    '主动检索说明每轮上限与默认关闭');
  const claudeToggle = toolsPage.locator('[data-kb-tool-agent="claude"] [data-kb-tool-toggle]');
  ok((await claudeToggle.getAttribute('role')) === 'switch'
    && (await claudeToggle.getAttribute('aria-checked')) === 'false'
    && (await claudeToggle.getAttribute('aria-label')) === 'Claude Code 主动检索',
    '开关暴露 role=switch、状态与可访问名称');
  await claudeToggle.click();
  await toolsPage.waitForFunction(() =>
    document.querySelector('[data-kb-tool-agent="claude"] [data-kb-tool-toggle]')?.getAttribute('aria-checked') === 'true');
  const toolOnCall = await toolsPage.evaluate(() =>
    window.__kbCalls.filter(c => c.url.indexOf('/api/kb/tool-policy') >= 0 && c.method === 'PATCH').at(-1));
  ok(toolOnCall && toolOnCall.body.agentId === 'claude' && toolOnCall.body.enabled === true,
    '开启助手开关写入 tool-policy');
  ok((await toolsPage.locator('[data-kb-tool-feedback]').innerText()).includes('已允许该助手补充检索历史会话'),
    '开启后有反馈');
  await claudeToggle.click();
  await toolsPage.waitForFunction(() =>
    document.querySelector('[data-kb-tool-agent="claude"] [data-kb-tool-toggle]')?.getAttribute('aria-checked') === 'false');
  const toolOffCall = await toolsPage.evaluate(() =>
    window.__kbCalls.filter(c => c.url.indexOf('/api/kb/tool-policy') >= 0 && c.method === 'PATCH').at(-1));
  ok(toolOffCall && toolOffCall.body.enabled === false, '关闭助手开关同样写入 tool-policy');
  const unsupported = toolsPage.locator('[data-kb-tool-agent="http-agent"]');
  ok((await unsupported.locator('.kb-agent-unsupported').innerText()) === '仅接收片段'
    && (await unsupported.locator('[data-kb-tool-toggle]').count()) === 0,
    '不支持的通道显示「仅接收片段」且没有开关');
  await toolsPage.close();

  const toolErrorPage = await openSettings('toolError', { wait: false });
  await toolErrorPage.waitForSelector('[data-kb-tool-error]');
  ok((await toolErrorPage.locator('[data-kb-tool-error]').innerText()).includes('助手设置读取失败'),
    '助手设置读取失败显示原因');
  await toolErrorPage.locator('[data-kb-tool-error]').getByRole('button', { name: '重试' }).click();
  await toolErrorPage.waitForSelector('[data-kb-tool-agent="claude"]');
  ok((await toolErrorPage.locator('[data-kb-tool-error]').count()) === 0, '重试后恢复助手列表');
  await toolErrorPage.close();

  console.log('\n[8] 重建空态与浅 / 深主题');
  const themePage = await openSettings('empty', { theme: 'light' });
  const lightBg = await themePage.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const lightBtn = await themePage.locator('[data-kb-empty-action]').evaluate(el => {
    const s = getComputedStyle(el);
    return { bg: s.backgroundColor, color: s.color };
  });
  await themePage.screenshot({ path: join(SHOTS, 'empty-light.png'), fullPage: true });
  await themePage.evaluate(() => document.documentElement.classList.add('dark'));
  await themePage.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const darkBg = await themePage.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const darkBtn = await themePage.locator('[data-kb-empty-action]').evaluate(el => {
    const s = getComputedStyle(el);
    return { bg: s.backgroundColor, color: s.color };
  });
  await themePage.screenshot({ path: join(SHOTS, 'empty-dark.png'), fullPage: true });
  await themePage.evaluate(() => document.documentElement.classList.remove('dark'));
  ok(buttonContrast(lightBtn) >= 4.5, '浅色主按钮文字对比度 ≥ 4.5:1', buttonContrast(lightBtn).toFixed(2));
  ok(buttonContrast(darkBtn) >= 4.5, '深色主按钮文字对比度 ≥ 4.5:1', buttonContrast(darkBtn).toFixed(2));
  ok(lightBg !== darkBg, '浅 / 深主题走了同一套令牌', `${lightBg} → ${darkBg}`);
  await themePage.close();

  const readyShots = await openSettings('ready', { theme: 'light' });
  await readyShots.waitForSelector('[data-kb-tool-agents]');
  await readyShots.waitForSelector('.kb-bindings');
  await readyShots.screenshot({ path: join(SHOTS, 'settings-light.png'), fullPage: true });
  await readyShots.evaluate(() => document.documentElement.classList.add('dark'));
  await readyShots.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  await readyShots.screenshot({ path: join(SHOTS, 'settings-dark.png'), fullPage: true });
  await readyShots.close();

  const narrow = await openSettings('ready', { viewport: { width: 390, height: 844 } });
  await narrow.waitForSelector('[data-kb-tool-agents]');
  await narrow.waitForSelector('.kb-bindings');
  const narrowInfo = await narrow.evaluate(() => ({
    doc: { sw: document.documentElement.scrollWidth, iw: window.innerWidth },
    panel: { sw: document.querySelector('.kb-settings-panel')?.scrollWidth || 0, cw: document.querySelector('.kb-settings-panel')?.clientWidth || 0 },
  }));
  ok(narrowInfo.doc.sw <= narrowInfo.doc.iw + 1, '390px 窄屏页面无横向滚动条',
    `${narrowInfo.doc.sw}/${narrowInfo.doc.iw}`);
  ok(narrowInfo.panel.sw <= narrowInfo.panel.cw + 1, '390px 窄屏设置面板无横向溢出',
    `${narrowInfo.panel.sw}/${narrowInfo.panel.cw}`);
  await narrow.screenshot({ path: join(SHOTS, 'settings-narrow.png'), fullPage: true });
  await narrow.close();

  console.log('\n[9] 本轮出处弹窗');
  const refs = await openReferences('ready');
  const apiCalls = await refs.evaluate(() => window.__kbCalls.length);
  ok(apiCalls === 0, '打开出处前不发起知识库请求', `${apiCalls} 次`);
  ok((await refs.locator('[data-kb-inline="c1"]').innerText()) === '1', '正文保留可点击的引用编号');
  await refs.locator('[data-kb-inline="c1"]').click();
  const dialog = refs.getByRole('dialog', { name: '本轮出处' });
  await dialog.waitFor();
  ok((await refs.locator('[data-kb-references-dialog]').count()) === 1, '出处弹窗带独立锚点');
  ok(await refs.evaluate(() => window.__kbCalls.length) === 0, '打开出处弹窗不触发检索');
  const firstCard = refs.locator('[data-kb-citation="c1"]');
  ok((await firstCard.getByRole('button').first().getAttribute('aria-expanded')) === 'true',
    '点击引用编号直接展开对应片段');
  ok((await firstCard.locator('blockquote').innerText()).includes('把 token 注入逻辑收回到权限中间件'),
    '展开后显示已保存的引用片段');
  ok((await firstCard.innerText()).includes('第 3 节'), '展开后可核对来源位置');
  await firstCard.getByRole('button', { name: '查看原对话消息' }).click();
  const opened = await refs.evaluate(() => window.__kbOpened);
  ok(!!opened && opened.sessionId === 's1' && opened.messageId === 'm1', '跳转参数来自 messageIds', JSON.stringify(opened));
  await refs.locator('.kb-unmarked > summary').click();
  const secondCard = refs.locator('[data-kb-citation="c2"]');
  ok(!!(await secondCard.count()), '未引用命中仍可核对');
  await secondCard.getByRole('button').first().click();
  ok((await secondCard.locator('blockquote').innerText()).includes('先跑近 90 天'),
    '可切换到未引用片段');
  await refs.keyboard.press('Escape');
  await refs.locator('[data-kb-references-dialog]').waitFor({ state: 'detached' });
  ok(true, 'Esc 关闭本轮出处弹窗');
  await refs.locator('[data-kb-refs]').click();
  await refs.getByRole('dialog', { name: '本轮出处' }).waitFor();
  ok((await refs.locator('[data-kb-citation="c1"]').getByRole('button').first().getAttribute('aria-expanded')) === 'true',
    '从「本轮出处」入口打开默认展开第一条已引用片段');
  await refs.screenshot({ path: join(SHOTS, 'references-dialog.png') });
  await refs.close();

  const refsEmpty = await openReferences('empty');
  ok((await refsEmpty.locator('[data-kb-refs]').innerText()).includes('未找到片段'), '零命中时入口显示未找到片段');
  await refsEmpty.locator('[data-kb-refs]').click();
  await refsEmpty.getByRole('dialog', { name: '本轮出处' }).waitFor();
  const emptyRefsText = await refsEmpty.getByRole('dialog', { name: '本轮出处' }).innerText();
  ok(emptyRefsText.includes('本次检索未返回片段'), '零命中出处如实说明未返回片段');
  ok(emptyRefsText.includes('设置里绑定、索引资料源'), '零命中出处指出后续处理入口');
  ok((await refsEmpty.evaluate(() => window.__kbCalls.length)) === 0, '零命中打开出处也不发起检索');
  await refsEmpty.keyboard.press('Escape');
  await refsEmpty.locator('[data-kb-references-dialog]').waitFor({ state: 'detached' });
  await refsEmpty.close();

  console.log('\n[10] 会话头部窄宽降级（900 / 1024 / 1280）');
  for (const width of [900, 1024, 1280]) {
    const page = await openHeader('header', width, 'light');
    const rowMetrics = await page.locator('.chat-row').evaluate(el => ({
      scroll: el.scrollWidth,
      client: el.clientWidth,
    }));
    ok(rowMetrics.scroll <= rowMetrics.client + 1, `${width}px：这一行不溢出`,
      `${rowMetrics.scroll}/${rowMetrics.client}`);
    const statusInfo = await page.locator('[data-chat-status]').first().evaluate(el => ({
      text: el.textContent.trim(),
      whiteSpace: getComputedStyle(el).whiteSpace,
      height: el.getBoundingClientRect().height,
    }));
    ok(statusInfo.text === '在线' && statusInfo.whiteSpace === 'nowrap' && statusInfo.height <= 28,
      `${width}px：在线徽标横排、不参与压缩`, `h=${statusInfo.height.toFixed(1)}px`);
    const titleInfo = await page.locator('.chat-row h1').evaluate(el => ({
      minWidth: parseFloat(getComputedStyle(el).minWidth),
      width: el.getBoundingClientRect().width,
    }));
    ok(titleInfo.minWidth >= 96 && titleInfo.width >= titleInfo.minWidth - 0.5,
      `${width}px：名字保底约 6 个汉字宽`, `${titleInfo.width.toFixed(0)}px / min ${titleInfo.minWidth}px`);
    const chevronVisible = await page.locator('[data-workspace-badge] summary svg').last().isVisible();
    ok(!(await page.locator('[data-kb-chip]').count()), `${width}px：会话头部不再出现知识库范围 chip`);
    if (width <= 1024) ok(!chevronVisible, `${width}px：工作区 chip 去掉展开箭头`);
    else ok(chevronVisible, `${width}px：工作区 chip 保留展开箭头`);
    ok((await page.locator('[data-chat-more]').count()) === 1, `${width}px：次要动作仍在「…」里`);
    await page.locator('[data-chat-more] summary').click();
    const moreItems = await page.locator('[data-chat-more] [role="menuitem"], [data-chat-more] button').count();
    ok(moreItems >= 2, `${width}px：更多操作收纳在「…」里`, `${moreItems} 项`);
    await page.locator('[data-chat-more] summary').click();
    await page.screenshot({ path: join(HEADER_SHOTS, `${width}-light.png`) });
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: join(HEADER_SHOTS, `${width}-dark.png`) });
    await page.close();
  }

  console.log('\n[11] 群聊头部窄宽降级（900 / 1024 / 1280）');
  for (const width of [900, 1024, 1280]) {
    const page = await openHeader('group', width, 'light');
    const rowMetrics = await page.locator('.chat-row').evaluate(el => ({
      scroll: el.scrollWidth,
      client: el.clientWidth,
    }));
    ok(rowMetrics.scroll <= rowMetrics.client + 1, `群聊 ${width}px：这一行不溢出`,
      `${rowMetrics.scroll}/${rowMetrics.client}`);
    const statusInfo = await page.locator('[data-chat-status]').first().evaluate(el => ({
      text: el.textContent.trim(),
      whiteSpace: getComputedStyle(el).whiteSpace,
      height: el.getBoundingClientRect().height,
    }));
    ok(statusInfo.text.includes('在线') && statusInfo.whiteSpace === 'nowrap' && statusInfo.height <= 28,
      `群聊 ${width}px：在线徽标横排、不参与压缩`, `h=${statusInfo.height.toFixed(1)}px`);
    const titleInfo = await page.locator('.chat-row h1').evaluate(el => ({
      minWidth: parseFloat(getComputedStyle(el).minWidth),
      width: el.getBoundingClientRect().width,
      fullName: el.querySelector('span[title]')?.getAttribute('title') || '',
    }));
    ok(titleInfo.width >= 96, `群聊 ${width}px：群名保留至少 6 个汉字的实际宽度`,
      `${titleInfo.width.toFixed(0)}px / min ${titleInfo.minWidth}px`);
    ok(titleInfo.fullName.includes('产品与研发协作群'), `群聊 ${width}px：群名截断后仍可读回全名（title）`);
    ok(statusInfo.text.includes('5 人'), `群聊 ${width}px：成员数未被挤掉`, statusInfo.text);
    const countInfo = await page.locator('.chat-row h1').evaluate(el => {
      const count = el.querySelector('[data-chat-status] > span');
      if (!count) return null;
      const rect = count.getBoundingClientRect();
      return { width: rect.width, right: rect.right, boxRight: el.getBoundingClientRect().right };
    });
    ok(!!countInfo && countInfo.width > 0 && countInfo.right <= countInfo.boxRight + 0.5,
      `群聊 ${width}px：成员数在可视区内（未被裁切）`,
      countInfo ? `${countInfo.right.toFixed(0)} / ${countInfo.boxRight.toFixed(0)}` : 'missing');
    const avatarCount = await page.locator('[data-member-avatar]').count();
    ok(avatarCount === 5, `群聊 ${width}px：成员头像堆叠保留 5 个`, `${avatarCount} 个`);
    ok(!(await page.locator('[data-kb-chip]').count()), `群聊 ${width}px：不再叠加知识库范围 chip`);
    ok(await page.getByRole('button', { name: '群聊设置' }).isVisible(), `群聊 ${width}px：群聊设置入口可见`);
    await page.screenshot({ path: join(HEADER_SHOTS, `group-${width}-light.png`) });
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: join(HEADER_SHOTS, `group-${width}-dark.png`) });
    await page.close();
  }
} finally {
  await context.close();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}

for (const name of ['index.html', 'entry.js', 'entry.css', 'utilities.css']) {
  await unlink(join(FIXTURE_DIR, name)).catch(() => {});
}

console.log(`\nA173 闸门：${checks.total - failures.length}/${checks.total} 通过`);
if (failures.length > 0) {
  console.error('失败项：', failures.join('、'));
  process.exitCode = 1;
}
