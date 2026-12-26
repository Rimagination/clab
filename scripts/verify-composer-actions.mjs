import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromePath } from './lib/chrome.mjs';
import { composerTrigger, composerUsage } from '../src/composerActions.ts';

for (const text of ['user@host', 'https://github.com/a/b#tag', 'a/b', '$42', 'C:/src']) {
  assert.equal(composerTrigger(text, text.length, false), undefined);
}
assert.equal(composerTrigger('@bot', 4, true), undefined);
assert.deepEqual(composerTrigger('before @abc after', 11, false), { kind: '@', start: 7, end: 11, query: 'abc' });
const report = { role: 'assistant', agentId: 'a', tokens: 101, blocks: [{ type: 'raw', entries: [
  { channel: 'acp:usage_update', payload: { used: 32, size: 128 } },
  { channel: 'acp:usage_update', payload: { used: 64, size: 128 } },
] }] };
assert.deepEqual(composerUsage({ messages: [report] }), { context: { used: 64, size: 128 }, tokens: 101 });
assert.deepEqual(composerUsage({ messages: [report], agentId: 'other' }), {});
assert.deepEqual(composerUsage({ messages: [{ ...report, blocks: [] }] }), { tokens: 101 });
console.log('Trigger boundaries and real context usage, separate from per-turn tokens, passed.');

process.env.CLAB_DATA_DIR = await mkdtemp(join(tmpdir(), 'clab-composer-'));
process.env.CLAB_HOST = '127.0.0.1';
process.env.PORT = '0';
delete process.env.CLAB_LOCAL_TOKEN;
const db = await import('../server/db.ts');
const { registry } = await import('../server/agents/registry.ts');
const { startServer } = await import('../server/index.ts');
const id = 'composer-actions';
const cwd = join(process.env.CLAB_DATA_DIR, 'project');
await mkdir(cwd);
await mkdir(join(cwd, 'src'));
await writeFile(join(cwd, 'src', 'target.ts'), 'export const value = 1;');
const date = new Date().toISOString();
for (const sessionId of [id, 'composer-other', 'composer-group']) {
  const group = sessionId === 'composer-group';
  db.createSession({ id: sessionId, title: sessionId, agent_id: group ? null : 'codex', model: 'gpt-5.4',
    sdk_session_id: null, kind: group ? 'group' : 'direct', agent_ids: group ? JSON.stringify(['codex', 'antigravity']) : null,
    orchestration: group ? 'parallel' : null, cwd,
    reasoning_effort: null, scenario_id: null, system_prompt: null, created_at: date, updated_at: date });
  db.createMessage({ id: sessionId + '-previous-reply', session_id: sessionId, role: 'assistant', content: 'Fixture ready',
    model: 'gpt-5.4', author_agent_id: 'codex', created_at: date, tool_calls: null });
}
for (const [name, enabled, blocked] of [['composer-skill', 1, 0], ['hidden', 0, 0], ['blocked', 1, 1]]) {
  db.default.prepare("INSERT INTO extension_item(id,kind,name,title,description,body,content_hash,body_hash,enabled,blocked) VALUES (?,'skill',?,'Fixture','shortcut','private','hash','hash',?,?)")
    .run(name, name, enabled, blocked);
}
const agents = registry.list().filter(agent => ['antigravity', 'codex'].includes(agent.id))
  .map(agent => ({ ...agent, status: { ...agent.status, availability: 'ready' } }));
registry.list = () => agents;
registry.prewarm = () => {};
registry.probeAll = async () => agents;
registry.needsProbe = () => false;
let sent = 0;
registry.stream = async function* () { sent++; yield { type: 'done' }; };
const server = startServer();
if (!server.listening) await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ executablePath: resolveChromePath() });
let failed = false;
try {
  const skills = await (await fetch(base + '/api/composer/skills')).json();
  assert.deepEqual(skills, [{ name: 'composer-skill', title: 'Fixture', description: 'shortcut' }]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/agents/*/models', route => route.fulfill({ json: {
    models: [{ modelId: 'gpt-5.4', name: 'GPT 5.4' }], defaultModel: 'gpt-5.4',
  } }));
  await page.route('**/workspace-git/status', route => route.fulfill({ json: { github: 'demo/repo', head: 'abc12345', branches: [] } }));
  await page.route('**/workspace-git/pull-requests', route => route.fulfill({ json: [
    { number: 61, title: 'Refactor composer', headRefName: 'dev', isDraft: false },
  ] }));
  const textarea = page.locator('t-chat-sender textarea');
  const menu = page.locator('[data-composer-actions]');
  const options = menu.getByRole('option');
  async function open(sessionId) {
    await page.goto(base + '/chat/' + sessionId);
    await page.getByText('Fixture ready', { exact: true }).first().waitFor();
    await textarea.waitFor();
  }
  async function enter(text) {
    await textarea.fill(text);
    await options.first().waitFor();
    await textarea.press('Enter');
  }
  await open(id);
  const legacy = { id: 'old', name: '整理会议纪要', systemPrompt: '请列出结论和待办事项。', permissionMode: 'fullAccess' };
  await page.evaluate(row => localStorage.setItem('customAgents', JSON.stringify([row])), legacy);
  const search = menu.getByRole('textbox', { name: '搜索模板' });
  const editor = page.locator('[data-prompt-template-editor]');
  await textarea.fill('/');
  await options.filter({ hasText: '提示词模板' }).click();
  await search.waitFor();
  assert.equal(await options.count(), 5);
  if (process.env.CLAB_TEMPLATE_SHOTS) {
    await menu.screenshot({ path: join(process.env.CLAB_TEMPLATE_SHOTS, 'clab-prompt-templates.png') });
  }
  await search.fill('周报');
  await search.press('Enter');
  assert.match(await textarea.inputValue(), /整理成一份简短的周报/);
  await enter('保留这段 /模板');
  await search.press('Escape');
  assert.equal(await textarea.inputValue(), '保留这段 ');
  assert.equal(await textarea.evaluate(el => el.matches(':focus')), true);
  await enter('我的草稿 /template');
  await menu.getByRole('button', { name: '将草稿存为模板' }).click();
  await editor.locator('input').fill('草稿复用');
  assert.equal(await editor.locator('textarea').inputValue(), '我的草稿');
  await editor.locator('textarea').fill('请概括主要观点。\n');
  await editor.getByRole('button', { name: '保存' }).click();
  await options.filter({ hasText: '草稿复用' }).waitFor();
  assert.equal(await textarea.inputValue(), '我的草稿 ');
  await menu.getByRole('button', { name: '编辑草稿复用' }).click();
  await editor.locator('input').fill('提取观点');
  await editor.getByRole('button', { name: '保存' }).click();
  await options.filter({ hasText: '提取观点' }).waitFor();
  await search.press('Escape');
  assert.equal(sent, 0);
  console.log('Prompt template menu, search, insertion, cancellation, creation and editing passed.');
  await textarea.fill('/good-motion');
  assert.equal(await menu.count(), 0);
  await textarea.fill('/');
  await options.first().waitFor();
  await textarea.press('ArrowDown');
  assert.equal(await options.nth(1).getAttribute('aria-selected'), 'true');
  await textarea.press('Escape');
  assert.equal(await textarea.inputValue(), '/');
  await page.locator('[data-attach-toggle]').click();
  await page.locator('[data-composer-commands]').click();
  await options.first().waitFor();
  await textarea.press('Escape');
  await textarea.fill('please $shortcut');
  await options.filter({ hasText: 'composer-skill' }).waitFor();
  await textarea.press('Tab');
  assert.match(await textarea.inputValue(), /^please .*\$composer-skill/);
  await enter('review #61');
  assert.equal(await textarea.inputValue(), 'review https://github.com/demo/repo/pull/61 ');
  console.log('Keyboard, mouse, enabled skill search and GitHub PR references passed.');
  await textarea.fill('use @gpt');
  const gptOption = options.filter({ hasText: 'GPT 5.4' });
  await gptOption.locator('[data-brand-avatar]').waitFor();
  await gptOption.click();
  assert.equal(await textarea.inputValue(), 'use @gpt-5.4 ');
  await textarea.fill('find @composer');
  await options.filter({ hasText: '引用会话' }).click();
  const palette = page.locator('[data-workbench-palette]');
  await palette.waitFor();
  assert.equal(await palette.getByRole('combobox').inputValue(), 'composer');
  assert.equal(await textarea.inputValue(), 'find ');
  await page.keyboard.press('Escape');
  await palette.waitFor({ state: 'hidden' });
  for (const [query, category, expected] of [
    ['src/target', '引用文件', 'src/target.ts'],
    ['project', '引用项目', 'project'],
    ['codex', '引用 Agent', 'codex'],
  ]) {
    await textarea.fill('find @' + query);
    await options.filter({ hasText: category }).first().click();
    await palette.waitFor();
    assert.equal(await palette.getByRole('combobox').inputValue(), query);
    await palette.getByRole('option').filter({ hasText: expected }).first().click();
    await palette.waitFor({ state: 'hidden' });
    assert.ok((await textarea.inputValue()).includes(expected));
    assert.ok((await textarea.inputValue()).startsWith('find'));
  }
  await enter('/model');
  await page.locator('[data-model-id="gpt-5.4"]').first().waitFor();
  await page.keyboard.press('Escape');
  await enter('initial prompt /compare');
  const comparison = page.locator('[data-solution-comparison] textarea');
  await comparison.waitFor();
  assert.equal(await comparison.inputValue(), 'initial prompt');
  await page.keyboard.press('Escape');
  await comparison.waitFor({ state: 'hidden' });
  await page.locator('[data-workspace-badge] summary').click();
  await page.locator('[data-workspace-switch]').waitFor();
  assert.equal(await page.locator('[data-workspace-panel]').getByText('新建独立工作树').count(), 0);
  await page.locator('[data-workspace-badge] summary').click();
  await enter('/worktree');
  const worktree = page.getByRole('dialog', { name: '新建独立工作树' });
  await worktree.waitFor();
  await worktree.getByRole('button', { name: '取消' }).click();
  await worktree.waitFor({ state: 'hidden' });
  await enter('test /context');
  await menu.getByText('Agent 未报告上下文占用。').waitFor();
  await textarea.press('Escape');
  console.log('Model, chat, project, agent and file references, model menu, comparison and usage fallback passed.');
  await page.locator('t-chat-sender input[type="file"]').first().setInputFiles({
    name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture'),
  });
  await page.locator('[data-attachment]').waitFor();
  await enter('draft one /stash');
  await page.locator('[data-attachment]').waitFor({ state: 'hidden' });
  assert.equal(await textarea.inputValue(), '');
  await enter('draft two /stash');
  await open('composer-other');
  await enter('/drafts');
  await menu.getByText(/还没有暂存草稿/).waitFor();
  await open(id);
  await enter('/drafts');
  await options.filter({ hasText: 'draft one' }).waitFor();
  assert.equal(await options.count(), 2);
  await menu.getByRole('button', { name: '删除暂存草稿' }).first().click();
  assert.equal(await options.count(), 1);
  await textarea.press('Enter');
  assert.equal(await textarea.inputValue(), 'draft one');
  await page.locator('[data-attachment]').waitFor();
  console.log('Per-chat drafts, persistence, deletion and attachment restoration passed.');
  await textarea.fill('before  after');
  await textarea.evaluate(el => el.setSelectionRange(7, 7));
  await page.keyboard.insertText('/template');
  await options.filter({ hasText: '提示词模板' }).waitFor();
  await textarea.press('Enter');
  await search.fill('待办事项');
  await search.press('Enter');
  assert.equal(await textarea.inputValue(), 'before ' + legacy.systemPrompt + ' after');
  await page.locator('[data-attachment]').waitFor();
  assert.equal(sent, 0);
  await open('composer-group');
  const groupSettings = page.locator('[data-titlebar] [data-right-panel-toggle]');
  await groupSettings.click();
  const panel = page.locator('[data-group-settings]');
  await panel.getByRole('button', { name: '更多工具' }).click();
  await panel.locator('[data-group-schedule]').waitFor();
  assert.equal(await panel.getByText(/多方案对比|引用其他会话/).count(), 0);
  await groupSettings.click();
  await panel.waitFor({ state: 'hidden' });
  await enter('group prompt /compare');
  await comparison.waitFor();
  assert.equal(await comparison.inputValue(), 'group prompt');
  await page.keyboard.press('Escape');
  await comparison.waitFor({ state: 'hidden' });
  await enter('/reference');
  await palette.waitFor();
  await page.keyboard.press('Escape');
  await palette.waitFor({ state: 'hidden' });
  console.log('Group slash commands and direct worktree dialog passed without duplicate menu entries.');
  await enter('/template');
  await options.filter({ hasText: '提取观点' }).click();
  assert.equal(await textarea.inputValue(), '请概括主要观点。\n');
  await enter('/template');
  await menu.getByRole('button', { name: '编辑提取观点' }).click();
  await editor.getByRole('button', { name: '删除模板' }).click();
  await editor.getByRole('button', { name: '确认删除' }).click();
  await search.waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('customAgents'))), [legacy]);
  await options.filter({ hasText: legacy.name }).click();
  assert.equal(await textarea.inputValue(), legacy.systemPrompt);
  console.log('Group and direct templates, legacy data, deletion, attachments and caret insertion passed.');
  await textarea.fill('@');
  await page.locator('[data-composer-mentions]').waitFor();
  assert.equal(await menu.count(), 0);
  await textarea.press('Enter');
  assert.match(await textarea.inputValue(), /^@.+/);
  await page.goto(base + '/settings?section=agents');
  await page.locator('[data-settings-panel="profile"]').waitFor();
  assert.equal(await page.locator('[data-settings-section="agents"]').count(), 0);
  assert.equal(sent, 0);
  assert.deepEqual(errors, []);
  console.log('Group addressing passed. No message was sent.');
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
process.exit(failed ? 1 : 0);
