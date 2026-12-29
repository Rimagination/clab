import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { pickEnum } from './lib/enum-select.mjs';

process.env.CLAB_AUTO_REFLECT = '0';
process.env.CLAB_USAGE_TEST_KEY = 'fixture-only-key';
const { default: db, createSession } = await import('../server/db.ts');
db.exec(`CREATE TABLE turn_usage (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, round_id TEXT NOT NULL, prompt_id TEXT, message_id TEXT, agent_id TEXT NOT NULL,
  model TEXT, status TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, duration_ms REAL, tokens INTEGER, provider_receipt TEXT
)`);
const sessionId = 'dashboard-test';
const at = Date.now();
const timestamp = new Date(at).toISOString();
createSession({ id: sessionId, title: '看板测试', kind: 'direct', agent_id: 'codex', model: 'requested', created_at: timestamp, updated_at: timestamp });
db.prepare(`INSERT INTO turn_usage (id, session_id, round_id, agent_id, model, status, started, ended, tokens)
  VALUES ('legacy', ?, 'old', 'codex', 'legacy-model', 'ok', ?, ?, 25)`).run(sessionId, at - 2 * 86_400_000, at - 2 * 86_400_000 + 200);

const { HttpAdapter } = await import('../server/agents/adapters/http.ts');
const { AGENT_DEFS } = await import('../server/agents/definitions.ts');
const { registry } = await import('../server/agents/registry.ts');
const { app } = await import('../server/index.ts');
const { startTurnUsage, finishTurnUsage } = await import('../server/turn-records.ts');
const { readAntigravityTurnModel } = await import('../server/agents/antigravity-turn-model.ts');
const { attributeUsage } = await import('../server/usage-attribution.ts');
{
  const agentHome = join(process.env.CLAB_DATA_DIR, 'antigravity-fixture');
  const nativeId = '90000000-0000-4000-8000-000000000080';
  const logs = join(agentHome, 'brain', nativeId, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  mkdirSync(join(agentHome, 'conversations'), { recursive: true });
  const native = new DatabaseSync(join(agentHome, 'conversations', nativeId + '.db'));
  native.exec('CREATE TABLE steps (idx INTEGER, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
  // step metadata 20.3 points to generator 1; generator field 1.19 names the served model.
  native.prepare('INSERT INTO steps VALUES (?, ?)').run(1, Buffer.from([0xa2, 1, 2, 0x18, 1]));
  const model = Buffer.from('gemini-fixture');
  native.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1,
    Buffer.concat([Buffer.from([0x0a, model.length + 3, 0x9a, 1, model.length]), model]));
  native.close();
  writeFileSync(join(logs, 'transcript_full.jsonl'), [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, created_at: new Date(at).toISOString() },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, created_at: new Date(at + 500).toISOString(), output_tokens: 5 },
  ].map(row => JSON.stringify(row)).join('\n'));
  assert.equal(readAntigravityTurnModel(nativeId, at - 200, at + 1500, agentHome), 'gemini-fixture');
  assert.equal(readAntigravityTurnModel(nativeId, at + 2500, at + 6000, agentHome), undefined);
  const route = { id: 'attribution', agent_id: 'opencode', started: at, ended: at + 500,
    model: null, message_model: 'vendor/fixture', native_id: null };
  assert.equal(attributeUsage(route).providerName, 'vendor');
  assert.equal(attributeUsage(route).requestedModel, 'vendor/fixture');
  const explicit = attributeUsage(route, { providerHost: 'reported.example', reportedModel: 'fixture-served' });
  assert.equal(explicit.providerHost, 'reported.example');
  assert.equal(explicit.providerName, undefined);
  assert.equal(explicit.reportedModel, 'fixture-served');
}
const traffic = [];
const gateway = createServer(async (req, res) => {
  let bytes = 0;
  for await (const chunk of req) bytes += chunk.length;
  const outbound = text => { bytes += Buffer.byteLength(text); return text; };
  if (req.url === '/limited' || req.url === '/balance') {
    res.writeHead(req.url === '/limited' ? 429 : 402);
    res.end(outbound(req.url === '/limited' ? 'Too many requests' : 'Insufficient Balance'));
    traffic.push(bytes);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const event = value => res.write(outbound(`data: ${JSON.stringify(value)}\n\n`));
  event({ model: 'deepseek-fixture', choices: [{ delta: { content: '第一段 ' } }] });
  await wait(55);
  event({ choices: [{ delta: { content: 'last' } }] });
  event({ usage: { total_tokens: 120, prompt_tokens: 90, prompt_tokens_details: { cached_tokens: 72 },
    completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 10 } } });
  res.end(outbound('data: [DONE]\n\n'));
  traffic.push(bytes);
}).listen(0, '127.0.0.1');
await once(gateway, 'listening');
const host = `127.0.0.1:${gateway.address().port}`;
const makeAdapter = (name, pathname) => new HttpAdapter({
  descriptor: { id: 'dashboard-fixture', name, kind: 'http', capabilities: ['chat'] },
  http: { dialect: 'openai', url: `http://${host}/${pathname}`, host, defaultModel: 'requested' },
  authEnvs: ['CLAB_USAGE_TEST_KEY'],
});
const targets = { first: makeAdapter('测试渠道甲', 'stream'), second: makeAdapter('测试渠道乙', 'stream'),
  limited: makeAdapter('测试渠道甲', 'limited'), balance: makeAdapter('测试渠道乙', 'balance') };
registry.needsProbe = () => false;
registry.prewarm = () => {};
registry.probeAll = async () => [];
registry.stream = (_agentId, ctx) => {
  const target = ctx.prompt.trim().split(/\s+/).at(-1);
  if (target === 'native') return (async function* () {
    yield { type: 'init', sessionId: ctx.sessionId, receipt: { source: 'agent', providerName: 'OpenAI', requestedModel: 'native-model' } };
    yield { type: 'text', content: 'first' };
    yield { type: 'tool_result', toolId: 'tool-fixture', content: 'done' };
    yield { type: 'text', content: 'last' };
    yield { type: 'done', tokens: 42, outputTokens: 28, textSpanMs: 700, cost: 0.088,
      tokenBreakdown: { input: 12, generated: 30, cachedInput: 0 } };
  })();
  return targets[target].send(ctx);
};
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  async function callFixture(target) {
    const response = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, agentId: 'codex', message: target }), signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"type":"run_end"/);
  }
  for (const target of Object.keys(targets)) await callFixture(target);
  startTurnUsage({ id: 'skipped', sessionId, roundId: 'skipped', agentId: 'codex' });
  finishTurnUsage('skipped', 'skipped', undefined, { notCalled: true });
  const read = async (query = '') => {
    const response = await fetch(`${base}/api/metrics/usage?${query}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const all = await read();
  assert.equal(all.total, 5);
  assert.equal(all.localState, 'available');
  assert.equal(all.analysis.summary.metrics.tokens.value, 265);
  assert.deepEqual(all.analysis.summary.metrics.traffic, { value: traffic.reduce((a, b) => a + b, 0), samples: 4 });
  assert.equal(all.analysis.summary.metrics.cost.value, null);
  assert.equal(all.analysis.summary.cacheHitRate.value, 0.8);
  assert.equal(all.analysis.summary.failed, 2);
  const legacy = all.requests.find(row => row.id === 'legacy');
  assert.equal(legacy.firstTextMs, null);
  assert.equal(legacy.costUsd, null);
  assert.equal(legacy.inputTokens, null);
  assert.equal(legacy.generatedTokens, null);
  assert.equal(legacy.cacheHitRate, null);
  assert.equal(legacy.trafficBytes, null);
  assert.equal(all.requests.filter(row => row.modelReported && row.model === 'deepseek-fixture').length, 2);
  assert.ok(all.requests.some(row => row.failure === 'rate-limit' && row.provider === '测试渠道甲'));
  assert.ok(all.requests.some(row => row.failure === 'balance' && row.provider === '测试渠道乙'));
  assert.equal(all.channels.reduce((sum, row) => sum + row.rateLimited, 0), 1);
  assert.equal((await read('days=1')).total, 4);
  const filtered = await read('model=deepseek-fixture');
  assert.equal(filtered.channels.length, 2);
  assert.ok(filtered.channels.every(row => row.speedSamples === 1 && row.firstTextSamples === 1));
  assert.ok(filtered.requests.every(row => row.tokens === 120 && row.tokensPerSecond > 0 && row.durationMs > 0));
  assert.ok(filtered.requests.every(row => row.inputTokens === 90 && row.generatedTokens === 30 && row.cacheHitRate === 0.8));
  assert.equal((await read(new URLSearchParams({ channel: filtered.channels[0].id }))).total, 1);
  const byRoute = await read('model=deepseek-fixture&dimension=modelProvider');
  assert.equal(byRoute.analysis.groups.length, 2);
  assert.ok(byRoute.analysis.groups.every(row => row.summary.metrics.tokens.value === 120));
  for (const route of byRoute.analysis.groups) {
    assert.equal(route.buckets.reduce((sum, bucket) => sum + (bucket?.tokens.value ?? 0), 0), 120);
  }
  const routeFilter = new URLSearchParams({ model: 'deepseek-fixture', dimension: 'modelProvider', group: byRoute.analysis.groups[0].id });
  assert.equal((await read(routeFilter)).total, 1);
  assert.doesNotMatch(JSON.stringify(all), /fixture-only-key|Too many requests|Insufficient Balance/);
  await callFixture('native');
  const [native] = (await read('model=native-model')).requests;
  assert.equal(native.provider, 'OpenAI');
  assert.equal(native.requestedModel, 'native-model');
  assert.equal(native.sessionKind, 'direct');
  assert.equal(native.tokens, 42);
  assert.equal(native.inputTokens, 12);
  assert.equal(native.generatedTokens, 30);
  assert.equal(native.cacheHitRate, 0);
  assert.equal(native.tokensPerSecond, 40);
  const withNative = await read('dimension=agent');
  assert.equal(withNative.analysis.summary.cacheHitRate.value, 144 / 192);
  assert.equal(withNative.analysis.summary.metrics.cost.value, .088);
  assert.deepEqual(withNative.analysis.groups.map(group => group.agentId), ['codex']);
  const qoder = AGENT_DEFS.find(def => def.descriptor.id === 'qoder').cli;
  const qoderResult = { type: 'result', total_credits: .019343035771428572, total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  const firstCharge = qoder.createMapper()(qoderResult);
  assert.equal(firstCharge.tokensOmitted, true);
  assert.equal(firstCharge.tokens, undefined);
  assert.equal(firstCharge.qoderCredits, qoderResult.total_credits);
  assert.equal(firstCharge.cost, undefined);
  const resumedCtx = { resumeToken: 'qoder-fixture' };
  const resumedResult = { ...qoderResult, total_credits: .04501915154285714 };
  const resumedCharge = qoder.createMapper(resumedCtx)(resumedResult);
  assert.equal(resumedCharge.qoderCredits, undefined);
  assert.equal(resumedCharge.qoderSessionCredits, resumedResult.total_credits);
  const map = qoder.createMapper(resumedCtx);
  const charged = { type: 'assistant', message: { id: 'msg-1', usage: { request_id: 'r1', credits: .025, original_credits: .1 } } };
  map(charged);
  map(charged);
  assert.equal(map(resumedResult).qoderCredits, .025);
  map({ type: 'assistant', message: { id: 'msg-2', usage: {} } });
  assert.equal(map(resumedResult).qoderCredits, undefined);
  assert.equal(qoder.createMapper()({ ...qoderResult, usage: { input_tokens: 3, output_tokens: 4 } }).tokens, 7);
  for (const [id, usage] of [['qoder-first', firstCharge], ['qoder-resume', resumedCharge]]) {
    startTurnUsage({ id, sessionId, roundId: id, agentId: 'qoder' });
    finishTurnUsage(id, 'ok', usage);
  }
  const qoderRows = (await read()).requests.filter(row => row.agentId === 'qoder');
  assert.equal(qoderRows.length, 2);
  assert.ok(qoderRows.every(row => row.tokensOmitted && row.tokens === null && row.costUsd === null));
  assert.equal(qoderRows.find(row => row.id === 'qoder-first').qoderCredits, qoderResult.total_credits);
  assert.equal(qoderRows.find(row => row.id === 'qoder-resume').qoderSessionCredits, resumedResult.total_credits);
  const providerGroups = (await read('dimension=provider')).analysis.groups;
  assert.ok(providerGroups.some(group => group.agentId === 'qoder' && group.provider === null));
  if (process.env.CLAB_WEB_DIR) {
    const { chromium } = await import('playwright-core');
    const { resolveChromePath } = await import('./lib/chrome.mjs');
    browser = await chromium.launch({ executablePath: resolveChromePath() });
    const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
    let loadedOldMetrics = false;
    page.on('request', req => { if (req.url().endsWith('/api/metrics/overview')) loadedOldMetrics = true; });
    await page.goto(`${base}/insights?view=cost`);
    const usageNav = page.locator('[data-nav-rail]').getByRole('button', { name: '用量与性能', exact: true });
    await page.getByRole('heading', { name: '用量与性能', exact: true }).waitFor();
    assert.equal(await usageNav.getAttribute('aria-current'), 'page');
    assert.equal(await page.locator('[data-workspace-sidebar]').getAttribute('data-list-visible'), null);
    await usageNav.click();
    await page.waitForURL(`${base}/insights`);
    await page.getByRole('heading', { name: '请求记录' }).waitFor();
    assert.equal(await page.getByRole('tab', { name: '性能与请求' }).getAttribute('aria-selected'), 'true');
    await page.getByRole('columnheader', { name: '缓存命中' }).waitFor();
    await page.getByRole('cell', { name: '80.00%', exact: true }).first().waitFor();
    await page.getByRole('cell', { name: '0.01934 Credits', exact: true }).waitFor();
    await page.getByRole('cell', { name: '会话累计 0.04502 Credits', exact: true }).waitFor();
    assert.ok(await page.getByRole('row').filter({ hasText: '80.00%' }).first()
      .evaluate(row => row.getBoundingClientRect().height <= 36));
    const columns = page.getByRole('button', { name: '全部列' });
    await columns.waitFor();
    assert.equal(await page.getByRole('columnheader', { name: '请求模型' }).count(), 0);
    await columns.click();
    await page.getByRole('columnheader', { name: '请求模型' }).waitFor();
    await page.getByRole('cell', { name: '单聊', exact: true }).first().waitFor();
    await columns.click();
    assert.equal(await page.getByRole('columnheader', { name: '请求模型' }).count(), 0);
    await page.getByRole('cell', { name: '余额不足', exact: true }).waitFor();
    await page.locator('[data-usage-kpi="cache"]').getByText('75%', { exact: true }).waitFor();
    await page.locator('[data-usage-plot="bar"] canvas').waitFor();
    // Switch themes without remounting the canvas. Its marks and the DOM legend must agree.
    const plot = page.locator('.usage-trend');
    const original = await page.evaluate(() => document.documentElement.dataset.accentPreset);
    const palette = new Set();
    for (const dark of [false, true]) {
      for (const preset of ['graphite','wechat','tsinghua','claude','ocean']) {
        const primary = await plot.evaluate(async (el, { preset, dark }) => {
          const root = document.documentElement;
          root.dataset.accentPreset = preset;
          root.classList.toggle('dark',dark);
          root.setAttribute('theme-mode',dark ? 'dark' : 'light');
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const canvas = el.querySelector('canvas');
          const pixels = canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
          const color = getComputedStyle(el.querySelector('.usage-breakdown-label i')).backgroundColor;
          const [r,g,b] = color.match(/\d+/g).map(Number);
          for (let i=0; i<pixels.length; i+=4) {
            if (pixels[i+3]===255 && pixels[i]===r && pixels[i+1]===g && pixels[i+2]===b) return color;
          }
          throw Error('Missing legend color in canvas: '+color);
        }, {preset, dark});
        palette.add(primary);
        if (process.env.CLAB_METER_SHOTS) await plot.screenshot({animations:'disabled',
          path:join(process.env.CLAB_METER_SHOTS,'usage-'+preset+(dark?'-dark':'')+'.png')});
      }
    }
    assert.equal(palette.size,10);
    await page.evaluate(preset => {
      const root=document.documentElement;
      root.classList.remove('dark');
      root.setAttribute('theme-mode','light');
      root.dataset.accentPreset=preset ?? 'graphite';
    },original);
    await page.locator('[data-usage-coverage]').filter({hasText:/共 8 条记录.*Token.*已报费用/}).waitFor();
    for (const [label, period] of [['按周','week'], ['按月','month'], ['按日','day'], ['自动分组',null]]) {
      await page.getByRole('combobox', {name:'统计周期'}).click();
      const response = page.waitForResponse(r => r.url().includes('/api/metrics/usage?')
        && new URL(r.url()).searchParams.get('period') === period);
      await page.getByRole('option',{name:label,exact:true}).click();
      assert.ok((await response).ok());
      await page.locator('[data-usage-coverage]').waitFor();
    }
    await page.getByRole('button', { name: '折线图', exact: true }).click();
    await page.locator('[data-usage-plot="line"]').waitFor();
    await page.locator('[data-usage-metric="traffic"]').click();
    await page.getByText('统计 Clab 直连 HTTP 的请求与响应正文', { exact: true }).waitFor();
    await page.locator('[data-usage-dimension="provider"]').click();
    const breakdown = page.locator('[data-usage-breakdown="provider"]');
    await breakdown.getByRole('button', { name: /测试渠道甲/ }).click();
    await page.getByText('显示 2 / 2 条', { exact: true }).waitFor();
    await page.getByRole('button', { name: '全部分组', exact: true }).click();
    await page.getByText('显示 8 / 8 条', { exact: true }).waitFor();
    await page.locator('[data-usage-dimension="model"]').click();
    await page.locator('[data-usage-breakdown="model"]').waitFor();
    await page.locator('[data-usage-metric="tokens"]').click();
    await page.getByRole('button', { name: '柱状图', exact: true }).click();
    const modelFilter = page.getByRole('combobox', { name: '模型', exact: true });
    await pickEnum(modelFilter, 'deepseek-fixture');
    await page.getByText('显示 2 / 2 条', { exact: true }).waitFor();
    await page.getByText('渠道表现', { exact: true }).click();
    await page.getByRole('button', { name: /测试渠道甲/ }).click();
    await page.getByText('显示 1 / 1 条', { exact: true }).waitFor();
    await callFixture('first');
    await page.getByText('显示 2 / 2 条', { exact: true }).waitFor({ timeout: 9000 });
    assert.equal(await modelFilter.getAttribute('data-value'), 'deepseek-fixture');
    assert.equal(await page.getByRole('button', { name: /测试渠道甲/ }).getAttribute('aria-pressed'), 'true');
    await page.setViewportSize({ width: 390, height: 760 });
    const details = page.locator('[data-insights-detail]');
    assert.equal(await details.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    assert.equal(await page.locator('[data-workspace-sidebar]').getAttribute('data-list-visible'), null);
    assert.equal(loadedOldMetrics, false);
    await page.getByRole('button', { name: '全部渠道' }).click();
    await page.getByText('显示 3 / 3 条', { exact: true }).waitFor();
    startTurnUsage({ id: 'live', sessionId, roundId: 'live', agentId: 'codex', model: 'deepseek-fixture' });
    await page.getByRole('cell', { name: '进行中', exact: true }).waitFor({ timeout: 9000 });
    finishTurnUsage('live', 'ok', { tokens: 321 });
    await page.getByRole('cell', { name: '321', exact: true }).waitFor({ timeout: 9000 });
    assert.equal(await page.getByRole('cell', { name: '进行中', exact: true }).count(), 0);
    // Exercise the real one-click path in an empty home, including a case
    // where the only surviving source is a compressed Codex archive.
    const home = join(process.env.CLAB_DATA_DIR, 'empty-home');
    mkdirSync(home, { recursive: true });
    process.env.HOME = process.env.USERPROFILE = process.env.LOCALAPPDATA = process.env.APPDATA = home;
    process.env.CODEX_HOME = process.env.CODEX_SQLITE_HOME = join(home, '.codex');
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    process.env.QODER_CONFIG_DIR = join(home, '.qoder');
    process.env.PI_CODING_AGENT_DIR = join(home, '.pi');
    process.env.CHATMEM_DB_PATH = join(home, 'none.db');
    const archive = join(home, '.codex', 'archived_sessions');
    mkdirSync(archive, { recursive: true });
    const id = '11111111-1111-4111-8111-111111111111';
    const native = [
      { type: 'session_meta', payload: { id } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: 'private question' } },
      { type: 'token_usage_record', payload: { turn_token_usage: { total_tokens: 4567 } } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'private reply' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'private reply 2' } },
    ].map((row,i) => JSON.stringify({ ...row, timestamp: at + i })).join('\n');
    writeFileSync(join(archive, id + '.jsonl.zst'), zstdCompressSync(native));
    const sessions = () => db.prepare('SELECT count(*) AS n FROM sessions').get().n;
    const beforeSetup = sessions();
    const privacy = page.locator('.usage-initialize [role="status"]');
    await privacy.getByText(/不保存对话正文/).waitFor();
    const notice = await privacy.innerText();
    assert.match(notice, /对话副本只存「本机」.*不上传.*不加入单聊/);
    assert.match(notice, /Kimi.*Hermes.*不保存对话正文/);
    const setup = page.getByRole('button', { name: '初始化本机统计' });
    await setup.waitFor();
    assert.equal((await read('scope=local')).total, 0);
    await setup.click();
    await page.getByRole('button',{name:'更新本机统计'}).waitFor({timeout:12000});
    assert.equal(await setup.count(), 0);
    const initialized = await read('scope=local');
    assert.equal(initialized.localState, 'ready');
    assert.equal(initialized.total, 1);
    assert.equal(initialized.analysis.summary.metrics.tokens.value, 4567);
    assert.equal(sessions(), beforeSetup);
    assert(!JSON.stringify(initialized).includes('private'));
    const extra = join(home,'.qwen','projects','sample','chats');
    mkdirSync(extra,{recursive:true});
    writeFileSync(join(extra,'usage.jsonl'), JSON.stringify({type:'assistant',timestamp:at,content:'private',
      model:'qwen-fixture',usageMetadata:{totalTokenCount:123}}));
    assert.equal((await read('scope=local')).total,1);
    await Promise.all([
      page.waitForResponse(res => res.url().endsWith('/api/metrics/usage/initialize') && res.status() === 202),
      page.getByRole('button',{name:'更新本机统计'}).click(),
    ]);
    await page.getByRole('button',{name:'更新本机统计'}).waitFor({timeout:12000});
    const updated = await read('scope=local');
    assert.equal(updated.total,2);
    assert.equal(updated.analysis.summary.metrics.tokens.value,4690);
    assert(!JSON.stringify(updated).includes('private'));
    const scope = page.getByRole('combobox', { name: '记录来源', exact: true });
    await pickEnum(scope, 'local');
    await page.getByText('显示 2 / 2 条', { exact: true }).waitFor();
    await page.getByRole('cell', { name: '已回复', exact: true }).waitFor();
    assert.equal(await details.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    await pickEnum(scope, 'clab');
    await page.getByRole('cell', { name: '321', exact: true }).waitFor();
    assert.equal(await page.getByRole('cell', { name: '已回复', exact: true }).count(), 0);
  }
  const before = await read();
  for (let i = 0; i < 54; i++) {
    const id = `aggregation-window-${i}`;
    startTurnUsage({ id, sessionId, roundId: id, agentId: 'codex', model: 'native-model' });
    finishTurnUsage(id, 'ok', { tokens: 1 });
  }
  const after = await read();
  assert.equal(after.requests.length, 50);
  assert.equal(after.total, before.total + 54);
  assert.equal(after.analysis.summary.metrics.tokens.value, before.analysis.summary.metrics.tokens.value + 54);
  console.log(`Usage dashboard passed migration, streaming, aggregation, traffic, filters and missing-data checks${browser ? ' plus Chromium desktop/mobile checks' : ''}.`);
} finally {
  await browser?.close();
  await Promise.all([server, gateway].map(instance => new Promise(resolve => {
    instance.close(resolve);
    instance.closeAllConnections();
  })));
}
