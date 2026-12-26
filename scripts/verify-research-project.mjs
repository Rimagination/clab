/** Local, temporary fixtures only. Add --ui for isolated Chromium checks. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import express from 'express';
import unzipper from 'unzipper';

const tmp = await mkdtemp(join(tmpdir(), 'clab-research-project-'));
const cwd = join(tmp, 'fixture');
process.env.CLAB_DATA_DIR = join(tmp, 'store');
const { default: db, createSession } = await import('../server/db.ts');
const { registerResearchProjectRoutes } = await import('../server/research-project.ts');
const { registerResearchQueueRoutes, researchExperimentStore } = await import('../server/research-queue.ts');
const { researchRegister } = await import('../server/research-evidence.ts');
const { bindReportClaims } = await import('../server/research-report.ts');
const { runResearchExperiment, experimentBlob } = await import('../server/research-experiment.ts');

const app = express();
app.use(express.json());
registerResearchQueueRoutes(app);
registerResearchProjectRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const path = '/api/research/team/project';
async function api(url, body, status = 200, requestOrigin = origin) {
  const response = await fetch(origin + url, { method: body ? 'POST' : 'GET',
    headers: { origin: requestOrigin, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  assert.equal(response.status, status, response.status === status ? '' : await response.text());
  return response;
}
async function current() { return (await (await api(path)).json()).task; }
const token = task => ({ taskId: task.id, revision: task.revision });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function bundle(task, includeData = false) {
  const response = await api(path + '/export', { ...token(task), includeData });
  const zip = await unzipper.Open.buffer(Buffer.from(await response.arrayBuffer()));
  const files = new Map();
  for (const file of zip.files) {
    assert(!file.path.startsWith('/') && !file.path.includes('..') && !file.path.includes('\\'));
    files.set(file.path, await file.buffer());
  }
  for (const entry of files.get('SHA256SUMS').toString().trim().split('\n')) {
    assert.equal(sha(files.get(entry.slice(66))), entry.slice(0, 64));
  }
  return files;
}

const now = new Date().toISOString();
function stage(id, progress) {
  db.prepare("INSERT INTO messages (id,session_id,role,content,created_at) VALUES (?,'team','user','fixture',?)").run(id, now);
  db.prepare("INSERT INTO research_tasks VALUES (?,'team','Compare the evidence and its limitations','complete',?)")
    .run(id, JSON.stringify(progress));
}
function save(id, progress) {
  db.prepare('UPDATE research_tasks SET progress=? WHERE id=?').run(JSON.stringify(progress), id);
}

async function verifyPanel() {
  const { build } = await import('esbuild');
  const { chromium } = await import('playwright-core');
  const { resolveChromePath } = await import('./lib/chrome.mjs');
  const bundle = await build({
    stdin: { contents: 'import { createRoot } from "react-dom/client"; import { ResearchProject } from "./src/components/ResearchProject";' +
      'createRoot(document.getElementById("root")).render(<ResearchProject sessionId="team"/>);',
      loader: 'tsx', resolveDir: process.cwd() },
    write: false, outdir: 'memory', bundle: true, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"', 'import.meta.hot': 'false' },
  });
  app.get('/fixture', (_req, res) => res.type('html').send('<!doctype html><meta charset="utf-8"><div id="root"></div>'));
  const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true, args: ['--disable-background-networking'] });
  try {
    for (const [locale, width] of [['zh-CN', 360], ['en-US', 720]]) {
      const en = locale.startsWith('en');
      const page = await browser.newPage({ viewport: { width, height: 700 }, locale });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.setDefaultTimeout(5000);
      await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
      await page.goto(origin + '/fixture');
      await page.evaluate(value => { window.__CLAB_SYSTEM_LOCALE__ = value; }, locale);
      await page.addStyleTag({ content: '*{box-sizing:border-box}#root{padding:8px}body{margin:0}p{margin:0}button{cursor:pointer}' });
      for (const output of bundle.outputFiles) {
        if (output.path.endsWith('.css')) await page.addStyleTag({ content: output.text });
        else await page.addScriptTag({ content: output.text });
      }
      const tab = i => page.locator('.rp-tab').nth(i).click();
      const button = name => page.getByRole('button', { name, exact: true });
      const fits = async () => assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth + 1), 'unexpected overflow at ' + width);
      await tab(1);
      await page.locator('details.rp-box > summary').first().click();
      await button(en ? 'Executed code' : '查看执行代码').first().click();
      await page.locator('pre').filter({ hasText: 'import sys' }).first().waitFor();
      await fits();
      await page.locator('details.rp-box > summary').nth(1).click();
      const figure = page.locator('details.rp-box').nth(1);
      assert(await figure.getByRole('button', { name: en ? 'Confirm' : '确认已核对', exact: true }).isDisabled());
      await figure.getByRole('button', { name: en ? 'Draft follow-up' : '拟定补查问题' }).click();
      assert.match(await page.locator('#rp-question').inputValue(), /A-VIEW/);
      await tab(2);
      await page.getByRole('searchbox').fill('revised');
      await page.locator('blockquote').filter({ hasText: 'Revised text.' }).waitFor();
      await tab(3);
      assert(await button(en ? 'Rerun all' : '全量重跑').isDisabled());
      await button(en ? 'Verify workspace and outputs' : '核对工作目录和产物').click();
      await page.getByText(en ? 'Workspace Changed' : '工作目录 已变化', { exact: false }).first().waitFor();
      await fits();
      await tab(4);
      assert.equal(await page.getByRole('checkbox').isChecked(), false);
      const download = page.waitForEvent('download');
      await button(en ? 'Export ZIP' : '导出交付包').click();
      assert.equal((await download).suggestedFilename(), 'clab-research.zip');
      await fits();
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS project UI', locale, width, 'claim trace, source search, review guard, draft, file checks and ZIP');
    }
  } finally { await browser.close(); }
}

try {
  await mkdir(cwd, { recursive: true });
  for (const id of ['team', 'other']) createSession({ id, title: id, model: '', kind: 'group', agent_id: null,
    sdk_session_id: null, agent_ids: '["a","b"]', cwd, orchestration: 'research', created_at: now, updated_at: now });
  const source = { url: 'https://evidence.invalid/document#p1', title: 'Interview record', excerpt: 'The accounts differed.',
    finding: 'Different views were recorded.', locator: 'p. 1' };
  const lane = { agentId: 'a', scope: 'Identify points of disagreement', evidence: { sources: [
    source, { ...source, url: 'https://evidence.invalid/document#p2', locator: 'p. 2', excerpt: 'The result was inconclusive.' },
  ], gaps: 'Scope unresolved.' }, failed: false, followUp: false };
  const body = '# Report\n\nAccounts diverged [[S1]].\n\nIndependent interpretation.\n\nMissing record [[S90]].';
  const reportDraft = { body, through: 1, accepted: true, claims: bindReportClaims(body, researchRegister([lane]).versions) };
  const progress = { lanes: [lane], plan: [{ agentId: 'a', subtask: 'Compare records' }], assignments: { review: 'b' },
    reportDraft, reportMessageId: 'report' };
  stage('qualitative', progress);
  const first = await current();
  assert.equal(first.sources[0].records.length, 2);
  assert.equal(first.lanes[0].gaps, 'Scope unresolved.');
  assert.deepEqual(first.claims.map(c => c.state), ['linked', 'uncited', 'missing']);
  const review = (task, index, verdict, note) => ({ ...token(task), key: task.claims[index].key, verdict, note });
  await api(path + '/review', review(first, 1, 'confirmed', ''), 400);
  await api(path + '/review', review(first, 1, 'disputed', ''), 400);
  await api(path + '/review', review(first, 0, 'confirmed', 'Checked both pages.'));
  await api(path + '/review', review(first, 0, 'clear', ''), 409);
  const reviewed = await current();
  assert.equal(reviewed.claims[0].review.note, 'Checked both pages.');
  const qualitative = await bundle(reviewed);
  assert(![...qualitative.keys()].some(name => name.startsWith('project/')));
  assert.equal(qualitative.get('report.md').toString(), body);
  progress.sourceRevisions = [{ sourceId: 'S1', records: [{ ...source, excerpt: 'Revised text.' }] }];
  save('qualitative', progress);
  const changed = await current();
  assert.equal(changed.claims[0].state, 'stale');
  assert.equal(changed.claims[0].review, undefined);
  assert.equal(changed.sources[0].records[0].excerpt, 'Revised text.');
  assert.equal(changed.sources[0].previous[0].version, first.sources[0].version);
  assert.equal(changed.sources[0].previous[0].records[0].excerpt, source.excerpt);
  await api(path + '/export', token(reviewed), 409);
  await api(path + '/review', review(changed, 0, 'confirmed', ''), 400);
  await api(path + '/review', review(changed, 0, 'disputed', 'Review the revised wording.'));
  assert.equal((await current()).claims[0].review.verdict, 'disputed');
  console.log('PASS qualitative report, grouped excerpts, missing evidence, version drift, review and export');

  // Two controlled, standard-library Python steps, without packages or downloads.
  const probes = ['python3', 'python'].map(cmd => spawnSync(cmd, ['-I', '-c', 'import sys;print(sys.executable)'],
    { windowsHide: true, encoding: 'utf8', timeout: 5000 }));
  const python = probes.find(result => result.status === 0)?.stdout.trim();
  assert(python, 'Python 3 required for execution fixture');
  process.env.CLAB_PYTHON = python;
  const config = {
    data: [{ id: 'input', path: 'input.txt' }],
    steps: [
      { id: 'count', script: 'count.py', inputs: ['input'], outputs: [{ id: 'summary', kind: 'table', path: 'output/table.csv' }] },
      { id: 'chart', script: 'chart.py', inputs: ['summary'], outputs: [{ id: 'view', kind: 'figure', path: 'view.svg' }] },
    ],
  };
  const code = 'import sys, pathlib\np=pathlib.Path\np(sys.argv[2]).write_text("items\\n"+str(len(p(sys.argv[1]).read_text().splitlines())))\n';
  const plot = 'import sys, pathlib\np=pathlib.Path\np(sys.argv[2]).write_text("<svg><text>"+p(sys.argv[1]).read_text()+"</text></svg>")\n';
  const data = 'A\nB\nC\n';
  await writeFile(join(cwd, 'research-experiment.json'), JSON.stringify(config));
  await writeFile(join(cwd, 'count.py'), code);
  await writeFile(join(cwd, 'chart.py'), plot);
  await writeFile(join(cwd, 'input.txt'), data);
  const run = await runResearchExperiment(cwd, researchExperimentStore, undefined, { mode: 'full' });
  assert(run.steps.every(s => s.ran && s.runtime.binaryVersion.length === 64));
  const reuse = await runResearchExperiment(cwd, researchExperimentStore, run, { mode: 'dependency' });
  assert(reuse.steps.every(s => !s.ran));
  const text = 'There are three records [[A-SUMMARY]] [[A-VIEW]].\n\nSee the figure [[A-VIEW]].';
  const project = { ...progress, experiment: run, reportDraft: { body: text, accepted: true, through: 1,
    claims: bindReportClaims(text, researchRegister([lane], undefined, run).versions) } };
  stage('analysis', project);
  const task = await current();
  assert.deepEqual(task.claims.map(c => c.state), ['linked', 'figureOnly']);
  assert.deepEqual(task.claims[1].steps, ['count', 'chart']);
  assert(!JSON.stringify(task).includes(tmp));
  assert.equal((await (await api(path + '?taskId=qualitative')).json()).task.current, false);
  await api(path + '/review', review(task, 1, 'confirmed', 'Only the graphic'), 400);
  await api(path + '/review', review(task, 0, 'confirmed', 'Checked data and code.'));
  const approved = await current();
  await writeFile(join(cwd, 'count.py'), code + '# new version\n');
  const checked = (await (await api(path + '/check', token(approved))).json()).checks;
  assert.deepEqual(checked.find(item => item.path === 'count.py'),
    { path: 'count.py', kind: 'script', workspace: 'changed', archived: 'same' });
  assert.equal(checked.find(item => item.path === 'input.txt').workspace, 'same');
  const scriptUrl = path + '/file?' + new URLSearchParams({ ...token(approved), kind: 'script', id: 'count', version: run.steps[0].scriptVersion });
  assert.equal((await (await api(scriptUrl)).json()).text, code, 'must expose actual executed code, not a changed working file');
  await api(scriptUrl.replace('id=count', 'id=unknown'), undefined, 404);
  const files = await bundle(approved);
  assert.equal(files.get('project/count.py').toString(), code);
  assert.deepEqual(JSON.parse(files.get('project/research-experiment.json').toString()), config);
  assert(!files.has('project/input.txt'));
  assert.equal(files.get('artifacts/output/table.csv').toString().replace(/\r/g, ''), 'items\n3');
  assert(files.has('artifacts/view.svg'));
  assert.equal((await bundle(approved, true)).get('project/input.txt').toString(), data);
  if (process.argv.includes('--ui')) await verifyPanel();
  const next = await runResearchExperiment(cwd, researchExperimentStore, run, { mode: 'dependency' });
  assert.deepEqual(next.steps.map(s => s.ran), [true, false]);
  assert.equal(next.steps[0].outputs[0].version, run.steps[0].outputs[0].version);
  save('analysis', { ...project, experiment: next });
  const rerun = await current();
  assert.equal(rerun.claims[0].review, undefined, 'changed script invalidates sign-off even with identical output');
  await writeFile(join(cwd, 'input.txt'), 'changed');
  const staleInput = await api(path + '/export', { ...token(rerun), includeData: true }, 409);
  assert.match((await staleInput.json()).error, /input\.txt/);
  assert((await bundle(rerun)).has('project/count.py'));
  const output = next.steps[0].outputs[0];
  await writeFile(experimentBlob(researchExperimentStore, output.version), 'changed');
  const altered = (await (await api(path + '/check', token(rerun))).json()).checks;
  assert.equal(altered.find(item => item.path === 'input.txt').workspace, 'changed');
  assert.equal(altered.find(item => item.path === output.path).archived, 'changed');
  await api(path + '/file?' + new URLSearchParams({ ...token(rerun), kind: 'artifact', id: output.id, version: output.version }), undefined, 409);
  await api(path + '/export', token(rerun), 409);
  console.log('PASS actual execution, transitive lineage, code snapshots, versioned ZIP, explicit data consent and changed-file rejection');

  await api(path, undefined, 403, 'https://other.invalid');
  await api(path + '/export', token(rerun), 403, 'https://other.invalid');
  await api('/api/research/other/project?taskId=analysis', undefined, 404);
  await api('/api/research/team/task/analysis/experiment', { mode: 'dependency' }, 202);
  assert((await current()).experimentPending);
  db.prepare('DELETE FROM sessions WHERE id=?').run('team');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM research_claim_reviews').get().n, 0);
  console.log('PASS local-only routes, session scoping, existing rerun queue integration and review cleanup');
} finally {
  server.closeAllConnections();
  server.close();
  db.close();
  await rm(tmp, { recursive: true, force: true });
}
