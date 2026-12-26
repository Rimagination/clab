// Run after building Clab: node --import tsx scripts/verify-research-book.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { pickEnum } from './lib/enum-select.mjs';

const root = await mkdtemp(join(tmpdir(), 'clab-book-'));
const cwd = join(root, 'book');
await mkdir(join(cwd, 'drafts'), { recursive: true });
await writeFile(join(cwd, 'outline.md'), '### 第 1 章 轨迹数据\n\n### 第 2 章 坐标参考系\n');
const photo = '![原始遥感影像](../visuals/photos/observation.jpg)\n\n*图 1.1 原始影像（某作者，2026）。*';
const code = '```json\n{\n\n"region_id": "fixed"\n}\n```';
const before = `# 第 1 章 轨迹数据\n\n位置要先做时间对齐。\n\n时间字段需要检查。\n\n${code}\n\n${photo}\n\n## 参考文献\n\n某作者, 2026. 资料。\n`;
await writeFile(join(cwd, 'drafts', 'ch01.md'), before);
process.env.CLAB_DATA_DIR = join(root, 'data');
process.env.CLAB_HOST = '127.0.0.1';
process.env.CLAB_LOCAL_TOKEN = 'research-book-fixture';
process.env.PORT = '0';
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { startServer } = await import('../server/index.ts');
const { getCompletedBookRuns } = await import('../server/research-book.ts');

const id = 'book-fixture';
const chapterPath = `/api/research/${id}/book/ch01`;
const question = '本章先用秒还是先用帧编号介绍时间轴？';
const firstInstruction = '把轨迹数据的例子讲透，保留时间参数';
const adjustment = '补充要求：这轮请保留地面时刻，用秒级时间轴演示。';
const calls = [];
const now = new Date().toISOString();
const members = ['codex', 'zcode', 'antigravity', 'gemini'];
db.createSession({ id, title: '轨迹数据课题组', agent_id: null, model: 'default-model', sdk_session_id: null, kind: 'group', cwd,
  agent_ids: JSON.stringify(members), orchestration: 'research', created_at: now, updated_at: now });
db.updateSession(id, { group_memory: '术语约定：统一使用时间轴。' });
registry.prewarm = () => {};
registry.probeAll = async () => [];
registry.needsProbe = () => false;
let transientFailure = true;
let redrawNeeded = true;
let finishReview;
const reviewGate = new Promise(resolve => { finishReview = resolve; });
registry.stream = async function* (agent, { prompt }) {
  await sleep(40);
  let data;
  if (prompt.includes('独立核查编辑')) {
    calls.push(agent);
    if (agent === 'zcode' && transientFailure) {
      transientFailure = false;
      yield { type: 'error', message: '测试连接故障' };
      return;
    }
    if (agent === 'zcode') assert.ok(prompt.includes('250 字以内'));
    data = { summary: '段落事实一致。', findings: [] };
    if (agent === 'codex') yield { type: 'text', content: '我会只查证会影响原意的内容。' };
  } else if (prompt.includes('easyunslop')) {
    calls.push('polish');
    assert.equal(agent, 'antigravity');
    assert.ok(prompt.includes(firstInstruction));
    assert.ok(!prompt.includes('fixed'));
    data = { edits: [{ id: 2, text: prompt.includes(adjustment)
      ? '图 1.1 的位置记录先对齐到同一条秒级时间轴。' : '图 1.1 的位置记录先按帧编号对齐。' },
      { id: 4, text: '检查这列时间的单位。' }] };
  } else if (prompt.includes('你负责科技图书配图')) {
    calls.push('figure');
    assert.equal(agent, 'antigravity');
    assert.ok(prompt.includes('所有原图及署名完整保留'));
    data = { target: 2, title: '位置时间对齐', rows: [{ heading: '处理过程',
      steps: [{ title: '输入', detail: '位置与时刻' }, { title: '对齐', detail: '按秒对齐' }] }] };
  } else {
    calls.push('review');
    assert.equal(agent, 'codex');
    assert.ok(prompt.includes('位置要先做时间对齐。'));
    await reviewGate;
    const answered = prompt.includes('按秒介绍');
    const figureAccepted = !answered || !redrawNeeded;
    if (answered) redrawNeeded = false;
    data = { accepted: [2, 4], figureAccepted, summary: figureAccepted ? '事实清楚，图与稿件一致。' : '配图应标出时间基准。',
      decision: answered ? null : { id: 2, question, reason: '两种方式改变本章教学次序。',
        options: ['按秒介绍', '按帧编号介绍'] } };
  }
  yield { type: 'text', content: JSON.stringify(data) };
  yield { type: 'done', tokens: 30 };
};

const server = startServer();
if (!server.listening) await once(server, 'listening');
const host = `http://127.0.0.1:${server.address().port}`;
const headers = { 'x-clab-token': process.env.CLAB_LOCAL_TOKEN };
const get = async path => {
  const response = await fetch(host + path, { headers, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response;
};
const chapter = async () => (await (await get(`/api/research/${id}/book`)).json()).chapters[0];
const attention = async () => (await (await get('/api/attention')).json()).items;
const browser = await chromium.launch({ executablePath: resolveChromePath() });
const nativeFetch = globalThis.fetch;
try {
  const page = await browser.newPage({ extraHTTPHeaders: headers, viewport: { width: 400, height: 780 } });
  page.setDefaultTimeout(12000);
  await page.goto(`${host}/chat/${id}`);
  const input = page.locator('t-chat-sender').locator('textarea').first();
  await input.fill(firstInstruction);
  await input.press('Enter');
  await page.getByText(/已绑定第 1 章《轨迹数据》/).first().waitFor();
  const deadline = Date.now() + 10000;
  let checkpoint = await chapter();
  while (checkpoint.stages.review?.status !== 'running' && Date.now() < deadline) {
    await sleep(50);
    checkpoint = await chapter();
  }
  assert.equal(checkpoint.stages.review?.status, 'running');
  assert.equal(checkpoint.status, 'running');
  assert.deepEqual(checkpoint.stages.zcode.attempts.map(({ kind, status }) => [kind, status]),
    [['initial', 'failed'], ['short', 'done']]);
  await input.fill(adjustment);
  await input.press('Enter');
  await page.getByText(/已把这条意见追加到《轨迹数据》/).first().waitFor();
  assert.deepEqual((await chapter()).instructions.map(item => item.text), [firstInstruction, adjustment]);
  assert.deepEqual(await attention(), []);
  finishReview();
  await page.getByRole('button', { name: '智能体协作', exact: true }).click();
  const collaboration = page.getByRole('dialog', { name: '智能体协作' });
  const mode = collaboration.getByRole('combobox', { name: '协作模式' });
  assert.equal(await mode.getAttribute('data-value'), 'research');
  await pickEnum(mode, 'review');
  await pickEnum(collaboration.getByRole('combobox', { name: '评审方式' }), 'blind-review');
  await collaboration.getByRole('button', { name: '切换模式' }).waitFor();
  assert.equal(db.getSession(id).orchestration, 'research');
  await pickEnum(mode, 'research');
  await collaboration.getByRole('button', { name: '当前分工' }).click();
  await collaboration.getByText('按工作流规则分配。', { exact: true }).waitFor();
  const instructions = collaboration.getByRole('region', { name: '协作指令' });
  await instructions.getByText('术语约定：统一使用时间轴。', { exact: true }).waitFor();
  await instructions.getByRole('button', { name: '编辑协作指令' }).click();
  const updatedInstructions = '术语约定：统一使用时间轴。\n说明时间字段的单位。';
  await instructions.getByRole('textbox').fill(updatedInstructions);
  await instructions.getByRole('button', { name: '保存', exact: true }).click();
  await instructions.getByRole('textbox').waitFor({ state: 'hidden' });
  assert.equal(db.getSession(id).group_memory, updatedInstructions);
  await collaboration.getByRole('button', { name: '对照实验', exact: true }).click();
  const experimentModel = collaboration.getByRole('textbox', { name: /GPT 模型 ID/ });
  assert.equal(await experimentModel.isVisible(), false);
  await collaboration.getByText('实验模型与分工', { exact: true }).click();
  await experimentModel.waitFor();
  await collaboration.getByRole('button', { name: '章节', exact: true }).click();
  await page.getByRole('cell', { name: '待写' }).waitFor();
  const table = page.getByRole('table', { name: '书稿章节' });
  assert.ok(await table.evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.getByRole('cell', { name: '待你决定' }).waitFor();
  const items = await attention();
  assert.equal(items.length, 1);
  assert.equal(calls.filter(call => call === 'review').length, 2);
  assert.equal(items[0].chapterId, 'ch01');
  assert.equal(items[0].decision.question, question);
  await page.goto(`${host}/attention`);
  const decisionRow = page.getByRole('listitem').filter({ hasText: question });
  await decisionRow.locator('[data-inbox-toggle]').click();
  await decisionRow.getByRole('button', { name: '查看并答复', exact: true }).click();
  await page.waitForURL(url => url.hash === '#book-decision-ch01');
  await page.getByText(question, { exact: true }).waitFor();
  await page.getByRole('button', { name: '按秒介绍', exact: true }).click();
  await page.getByRole('button', { name: '答复并继续' }).click();
  await page.getByRole('cell', { name: '已完成' }).waitFor();
  await page.getByText('总耗时', { exact: true }).waitFor();
  await page.getByText('未完整上报', { exact: true }).waitFor();
  assert.equal((await attention())[0].decision.answer.text, '按秒介绍');
  assert.deepEqual(calls, ['codex', 'zcode', 'zcode', 'polish', 'figure', 'review', 'polish', 'figure', 'review', 'review', 'figure', 'review']);
  assert.equal(await (await get(`${chapterPath}/artifact/before`)).text(), before);
  const after = await (await get(`${chapterPath}/artifact/after`)).text();
  assert.match(after, /秒级时间轴[\s\S]*\.\/figure\.svg[\s\S]*某作者/);
  assert.ok(after.includes(photo) && after.includes(code));
  assert.match(await (await get(`${chapterPath}/artifact/figure`)).text(), /<svg .*位置时间对齐/is);
  await page.getByRole('checkbox', { name: '采纳改动 1' }).check();
  await page.getByRole('button', { name: '保存采纳稿' }).click();
  await page.getByText('已保存采纳稿', { exact: true }).waitFor();
  const adopted = await (await get(`${chapterPath}/artifact/adopted`)).text();
  assert.match(adopted, /秒级时间轴/);
  assert.ok(adopted.includes('时间字段需要检查。') && adopted.includes(photo) && adopted.includes(code));
  assert.ok(!adopted.includes('./figure.svg') && !adopted.includes('检查这列时间的单位。'));
  const stale = await fetch(host + `${chapterPath}/adoption`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 'stale', ids: [], figure: false }),
  });
  assert.equal(stale.status, 409);
  await page.getByRole('checkbox', { name: /采纳配图/ }).check();
  await page.getByRole('button', { name: '保存采纳稿' }).click();
  await page.getByText('已保存采纳稿', { exact: true }).waitFor();
  assert.match(await (await get(`${chapterPath}/artifact/adopted`)).text(), /\.\/adopted-figure\.svg/);
  assert.match(await (await get(`${chapterPath}/artifact/adopted-figure`)).text(), /<svg .*位置时间对齐/is);
  assert.equal(getCompletedBookRuns(id)[0].totalTokens, null, 'a failed provider attempt did not report its usage');
  const chat = async message => {
    const response = await fetch(host + '/api/group-chat', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: id, message, orchestration: 'research', agentIds: members }) });
    assert.equal(response.status, 200);
    return response.text();
  };
  const waitForCompleted = async count => {
    const deadline = Date.now() + 8000;
    while (getCompletedBookRuns(id).length < count && Date.now() < deadline) await sleep(35);
    const rows = getCompletedBookRuns(id);
    assert.equal(rows.length, count, JSON.stringify((await chapter()).stages));
    return rows[0];
  };
  globalThis.fetch = (url, options) => {
    if (url instanceof URL && url.hostname === 'commons.wikimedia.org') {
      assert.equal(url.searchParams.get('gsrsearch'), 'trajectory diagram');
      return Promise.resolve(Response.json({ query: { pages: [{ title: 'File:Example.svg', imageinfo: [{ mime: 'image/svg+xml',
        descriptionurl: 'https://commons.wikimedia.org/wiki/File:Example.svg', url: 'https://upload.wikimedia.org/example.svg' }] }] } }));
    }
    return nativeFetch(url, options);
  };
  const actual = [];
  let releaseAudit;
  const auditGate = new Promise(resolve => { releaseAudit = resolve; });
  registry.stream = async function* (agent, { prompt }) {
    let pair;
    assert.ok(prompt.includes('术语约定'));
    if (prompt.includes('独立核查编辑')) {
      const stage = prompt.includes('只用输入材料') ? 'check' : 'audit';
      pair = [stage, { summary: '已核对。', findings: [] }];
      await auditGate;
    } else if (prompt.includes('图源检索员')) pair = ['sources', { query: 'trajectory diagram' }];
    else if (prompt.includes('easyunslop')) pair = ['polish', { edits: [{ id: 2, text: '位置先按时间对齐。' }] }];
    else if (prompt.includes('你负责科技图书配图')) pair = ['draw', { target: 2, title: '位置时间对齐', rows: [
      { heading: '处理过程', steps: [{ title: '输入', detail: '位置与时刻' }, { title: '对齐', detail: '按秒对齐' }] }] }];
    else if (prompt.includes('Markdown 排版')) pair = ['layout', { headings: [{ before: 2, title: '时间基准', level: 2 }] }];
    else pair = ['review', { accepted: [2], figureAccepted: true, summary: '已复核。', decision: null }];
    actual.push(pair[0] + '/' + agent);
    yield { type: 'text', content: JSON.stringify(pair[1]) };
    yield { type: 'done', tokens: 30 };
  };
  assert.match(await chat('这次 Codex 负责找图，Antigravity 负责排版，ZCode 负责语言润色'), /下一项新章节任务/);
  assert.match(await chat(firstInstruction), /已绑定第 1 章/);
  assert.match(await chat('这章换 Gemini 润色'), /仅用于《轨迹数据》尚未开始的步骤.*Gemini/);
  assert.match(await chat('这次 Antigravity 负责独立核查'), /下一项新章节任务/);
  releaseAudit();
  const assigned = await waitForCompleted(2);
  assert.deepEqual(actual.slice().sort(), ['audit/codex', 'check/zcode', 'sources/codex', 'polish/gemini',
    'draw/antigravity', 'review/codex', 'layout/antigravity'].sort());
  assert.equal(assigned.totalTokens, 210);
  assert.ok(assigned.elapsedMs > 0 && assigned.result.includes('## 时间基准') && assigned.result.includes(code) && assigned.result.includes(photo));
  assert.match(assigned.imageSources, /commons\.wikimedia\.org[\s\S]+许可未注明/);
  assert.match(assigned.figureSvg, /<svg/);
  assert.equal(assigned.result, await (await get(chapterPath + '/artifact/layout')).text());
  assert.equal(assigned.imageSources, await (await get(chapterPath + '/artifact/image-sources')).text());
  actual.length = 0;
  assert.match(await chat(firstInstruction), /已绑定第 1 章/);
  const second = await waitForCompleted(3);
  assert.deepEqual(actual.slice().sort(), ['audit/codex', 'check/antigravity', 'polish/antigravity', 'draw/antigravity', 'review/codex'].sort());
  assert.equal(second.totalTokens, 150);
  assert.equal(second.inputHash, assigned.inputHash);
  assert.notEqual(second.id, assigned.id);
  db.updateSession(id, { group_memory: '术语约定：统一使用时间戳。' });
  assert.match(await chat(firstInstruction), /已绑定第 1 章/);
  assert.notEqual((await waitForCompleted(4)).inputHash, second.inputHash);
  console.log('PASS research book: live chapter edits, retry and redraw, author decision, adoption, role snapshots, verified image/layout artifacts and comparable measured runs');
} finally {
  finishReview();
  globalThis.fetch = nativeFetch;
  await browser.close();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  process.exitCode ??= 0;
}
