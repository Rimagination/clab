import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { createMessage, createSession, createVerification } from '../server/db.ts';
import { beginTurnFiles, captureTurnWorkspace, turnFiles } from '../server/turn-files.ts';
import { fileAcceptanceIssue, fileRecoveryPrompt } from '../server/file-acceptance.ts';
import { finishGroupTurnTiming, finishTurnUsage, getReviewableMessageIds, getTurnReviewTargets, registerTurnRecordRoutes, startGroupTurnTiming, startTurnUsage } from '../server/turn-records.ts';
import { hideFormulaEvidence } from '../shared/formula-review.ts';
import { changedCharacters, compareTurnFiles, textWithRevertedHunks } from '../shared/turn-review-diff.ts';

const root = join(process.env.CLAB_DATA_DIR, 'fixture-project');
mkdirSync(root);
const original = join(root, 'draft.md');
const removable = join(root, 'old.md');
const added = join(root, 'new.md');
const editedLater = join(root, 'notes.md');
for (const file of [original, removable, editedLater]) writeFileSync(file, '原稿\r\n');
const sessionId = 'round-test';
const roundId = 'round-1';
const date = new Date().toISOString();
createSession({ id: sessionId, title: 'Test', model: '', kind: 'group', cwd: root, created_at: date, updated_at: date });
createMessage({ id: 'prompt-1', session_id: sessionId, role: 'user', content: '改稿', created_at: date });
startGroupTurnTiming(sessionId, roundId, Date.now() - 5000);
const finish = await beginTurnFiles(sessionId, roundId, root);
startTurnUsage({ id: 'codex-1', sessionId, roundId, promptId: 'prompt-1', messageId: 'reply-1', agentId: 'codex', model: 'model-1' });
startTurnUsage({ id: 'gemini-1', sessionId, roundId, promptId: 'prompt-1', agentId: 'gemini' });
finishTurnUsage('codex-1', 'ok', { tokens: 128 });
finishTurnUsage('gemini-1', 'error');
writeFileSync(original, '本轮编辑\n');
writeFileSync(editedLater, '本轮编辑\n');
writeFileSync(added, '本轮新增\n');
unlinkSync(removable);
await finish();
writeFileSync(editedLater, '用户后来编辑\n');
const checkDelivery = (round, request, reply, paused = [], tools = []) =>
  fileAcceptanceIssue(sessionId, round, request, [...tools, { type: 'text', text: reply }], paused);
assert.equal(checkDelivery(roundId, '把 `draft.md` 的内容改为「本轮编辑」', '已修改文件。'), undefined);
assert.match(checkDelivery(roundId, '把 `draft.md` 的内容改为「指定内容」', '完成。'), /未找到要求写入的内容/);
assert.match(checkDelivery(roundId, '请修改 missing.md', '已修改 draft.md。'), /missing\.md/);
assert.match(checkDelivery(roundId, '请修改 draft.md 和 missing.md', '文件改好了。'), /missing\.md/);
assert.match(checkDelivery(roundId, '更新 old.md', '已更新 old.md。'), /变更与要求不符/);
assert.equal(checkDelivery(roundId, '删除 old.md', '已删除 old.md。'), undefined);
assert.equal(checkDelivery(roundId, '新建 new.md', '已创建文件。'), undefined);
assert.match(checkDelivery(roundId, '继续任务', '已修改 `../outside.md`。'), /不在当前工作区/);
assert.equal(checkDelivery(roundId, '检查文档', '无需修改 draft.md。'), undefined);
const unchanged = await beginTurnFiles(sessionId, 'unchanged', root);
writeFileSync(original, '改了一下');
writeFileSync(original, '本轮编辑\n');
await unchanged();
assert.match(checkDelivery('unchanged', '继续任务', '文件已经改好了。', ['draft.md']), /draft\.md/);
assert.match(checkDelivery('unchanged', '继续任务', '文件已经改好了。'), /没有文件改动/);
assert.match(checkDelivery('unchanged', '继续任务', '已修改 `draft.md`。'), /draft\.md/);
assert.match(checkDelivery('unchanged', '继续任务', '完成。', [], [
  { type: 'tool', name: 'Edit', input: { file_path: original }, status: 'completed' },
]), /draft\.md/);
assert.equal(checkDelivery('unchanged', '检查 draft.md', '已完成检查，文件无需修改。'), undefined);
assert.equal(checkDelivery('unchanged', '保留可编辑源文件。', '可编辑字幕已完成。', ['progress.txt']), undefined);
assert.equal(checkDelivery(roundId, '读取 source.md 后修改 draft.md', '文件已改好。'), undefined);
assert.equal(checkDelivery(roundId, '修改「' + original + '」', '已修改。'), undefined);
assert.equal(checkDelivery(roundId, '删除 draft.md 中的一行', '已删除。'), undefined);
assert.equal(checkDelivery('unchanged', '怎么修改 draft.md？', '下面是示例。\n```\n已修改 draft.md\n```'), undefined);
console.log('PASS independent file acceptance: path, content, wrong file, restore, simulated tool, read-only answers');
const formula = { path: 'draft.md', startLine: 1, endLine: 1, basis: '样本标准差使用 n−1', check: '输入 1,3，预期和实测均为 √2' };
const answer = '更新了公式。\n```clab-formula-review\n' + JSON.stringify([formula, { ...formula, path: 'unrelated.R' }]) + '\n```';
createMessage({ id: 'reply-1', session_id: sessionId, role: 'assistant', author_agent_id: 'codex', content: answer, created_at: date });

const app = express();
app.use(express.json());
registerTurnRecordRoutes(app);
const listener = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
const base = `http://127.0.0.1:${listener.address().port}/api/sessions/${sessionId}/turn-records`;
try {
  const { rounds, round } = await (await fetch(base)).json();
  assert.equal(rounds[0].title, '改稿');
  assert.equal(round.elapsedMs, undefined);
  assert.deepEqual(round.entries.map(row => [row.agentId, row.tokens, row.status]),
    [['codex', 128, 'ok'], ['gemini', null, 'error']]);
  const getUsage = async () => (await (await fetch(base + '/usage')).json()).rounds;
  const [active] = await getUsage();
  assert.equal(active.running, true);
  assert.equal(active.elapsedMs, null);
  assert.equal(active.totals.pending, 0);
  startTurnUsage({ id: 'codex-2', sessionId, roundId, promptId: 'prompt-1', agentId: 'codex' });
  startTurnUsage({ id: 'gemini-2', sessionId, roundId, promptId: 'prompt-1', agentId: 'gemini' });
  startTurnUsage({ id: 'qoder-1', sessionId, roundId, promptId: 'prompt-1', agentId: 'qoder' });
  finishTurnUsage('codex-2', 'ok', { tokens: 0 });
  finishTurnUsage('gemini-2', 'ok', { tokens: 11 });
  finishTurnUsage('qoder-1', 'ok', { tokensOmitted: true, qoderSessionCredits: .04501915154285714 });
  finishGroupTurnTiming(roundId);
  createMessage({ id: 'old-prompt', session_id: sessionId, role: 'user', content: '旧任务', created_at: '2025-01-01T00:00:00.000Z' });
  createMessage({ id: 'old-reply', session_id: sessionId, role: 'assistant', content: '旧回答',
    author_agent_id: 'codex', created_at: '2025-01-01T00:00:04.000Z', tokens: 0 });
  const [current, legacy] = await getUsage();
  assert.equal(current.id, roundId);
  assert.equal(current.running, false);
  assert.equal(current.approximate, false);
  assert.ok(current.elapsedMs >= 5000);
  assert.deepEqual(current.messageIds, ['reply-1']);
  assert.equal(current.promptId, 'prompt-1');
  assert.equal(current.totals.tokens, 139);
  assert.equal(current.totals.missingTokens, 1);
  assert.equal(current.totals.omittedTokens, 1);
  assert.deepEqual(current.agents.map(row => [row.agentId, row.calls, row.tokens, row.missingTokens]),
    [['codex', 2, 128, 0], ['gemini', 2, 11, 1], ['qoder', 1, null, 0]]);
  assert.equal(current.agents.find(row => row.agentId === 'qoder').qoderSessionCredits, .04501915154285714);
  assert.equal(legacy.elapsedMs, 4000);
  assert.equal(legacy.approximate, true);
  assert.equal(legacy.history, true);
  assert.equal(legacy.totals.tokens, 0);
  assert.equal(legacy.totals.missingTokens, 0);
  assert.equal(legacy.totals.missingDuration, 1);
  assert.deepEqual(round.files.changes.map(file => [file.path, file.kind]),
    [['draft.md', 'edited'], ['new.md', 'added'], ['notes.md', 'edited'], ['old.md', 'deleted']]);
  const changes = Object.fromEntries(round.files.changes.map(file => [file.path, file.id]));
  const revert = (id, confirmation = id) => fetch(base + '/files/' + id + '/revert', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation }),
  });
  const detail = await (await fetch(base + '/files/' + changes['draft.md'])).json();
  assert.equal(detail.before, '原稿\r\n');
  assert.equal(detail.after, '本轮编辑\n');
  const review = await (await fetch(base + '?messageId=reply-1')).json();
  assert.equal(review.round.id, roundId);
  assert.deepEqual(review.round.formulaEvidence, [formula]);
  assert.deepEqual(getReviewableMessageIds(sessionId), ['reply-1']);
  assert.deepEqual(getTurnReviewTargets(sessionId).reviewRounds.map(row => [row.id, row.roundId]), [['reply-1', roundId]]);
  const edits = async id => (await fetch(base + '/edits/' + id)).json();
  const undo = (id, confirmation) => fetch(base + '/edits/' + id + '/revert', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation }),
  });
  const summary = await edits(roundId);
  assert.deepEqual(summary.files.map(file => [file.path, file.added, file.removed]), [
    ['draft.md', 1, 1], ['new.md', 1, 0], ['notes.md', 1, 1], ['old.md', 0, 1],
  ]);
  assert.ok(!JSON.stringify(summary).includes('原稿') && !('root' in summary));
  const confirmed = summary.files.map(file => file.id);
  assert.equal((await undo(roundId, [])).status, 400);
  assert.equal((await undo(roundId, confirmed.slice(1))).status, 409);
  assert.equal((await undo('foreign', confirmed)).status, 409);
  assert.equal((await undo(roundId, confirmed)).status, 409);
  assert.equal(readFileSync(original, 'utf8'), '本轮编辑\n');
  assert.equal(readFileSync(editedLater, 'utf8'), '用户后来编辑\n');
  assert.ok(existsSync(added) && !existsSync(removable));
  const mark = (key, reviewed) => fetch(base + '/files/' + changes['draft.md'] + '/review-mark', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, reviewed }),
  });
  assert.equal((await mark('3:9', true)).status, 404);
  assert.equal((await mark('0:1', true)).status, 204);
  assert.equal((await mark('0:1', true)).status, 204);
  assert.deepEqual(turnFiles(sessionId, roundId).changes[0].reviewed, ['0:1']);
  assert.equal((await mark('0:1', false)).status, 204);
  assert.deepEqual(turnFiles(sessionId, roundId).changes[0].reviewed, []);
  const status = async () => (await (await fetch(base + '/review-version?messageId=reply-1')).json());
  const { snapshot } = await status();
  assert.match(snapshot, /^[0-9a-f]{64}$/);
  assert.equal((await status()).current, null);
  createVerification({ id: 'review-check', session_id: sessionId, message_id: 'reply-1', command_id: 'test',
    command: 'test', kind: 'test', label: null, status: 'pass', exit_code: 0, duration_ms: 5,
    output: 'ok', output_truncated: 0, workspace_version: snapshot, created_at: date });
  assert.notEqual((await status()).current, snapshot);
  assert.equal((await captureTurnWorkspace(root)).version, (await status()).current);
  writeFileSync(editedLater, '本轮编辑\n');
  assert.equal((await status()).current, snapshot);
  writeFileSync(editedLater, '用户后来编辑\n');
  assert.equal((await (await fetch(base + '?messageId=missing')).json()).round, undefined);
  assert.equal(hideFormulaEvidence(answer).trim(), '更新了公式。');
  assert.equal(hideFormulaEvidence('正文\n```clab-formula-review\n[').trim(), '正文');
  const target = (name, side = 'after') => fetch(base + '/files/' + changes[name] + '/editor?line=1&side=' + side);
  assert.deepEqual(await (await target('draft.md')).json(), { path: original, line: 1 });
  assert.deepEqual(await (await target('notes.md')).json(), { path: editedLater });
  assert.equal((await target('old.md')).status, 404);
  assert.equal((await revert(changes['draft.md'], 'wrong')).status, 400);
  assert.equal((await revert(changes['draft.md'])).status, 200);
  assert.equal((await revert(changes['draft.md'])).status, 200);
  assert.equal(readFileSync(original, 'utf8'), '原稿\r\n');
  assert.deepEqual(await (await target('draft.md', 'before')).json(), { path: original, line: 1 });
  assert.equal(readFileSync(editedLater, 'utf8'), '用户后来编辑\n');
  assert.equal((await revert(changes['notes.md'])).status, 409);
  assert.equal((await revert(changes['new.md'])).status, 200);
  assert.equal(existsSync(added), false);
  assert.equal((await revert(changes['old.md'])).status, 200);
  assert.deepEqual((await edits(roundId)).files.map(file => file.reverted), [true, true, false, true]);
  const done = await beginTurnFiles(sessionId, 'card-undo', root);
  writeFileSync(original, '改稿\n新行\n');
  unlinkSync(removable);
  writeFileSync(added, '新文件');
  await done();
  const cardFiles = (await edits('card-undo')).files;
  assert.deepEqual(cardFiles.map(file => [file.added, file.removed]), [[2, 1], [1, 0], [0, 1]]);
  assert.equal((await undo('card-undo', cardFiles.map(file => file.id))).status, 200);
  assert.ok((await edits('card-undo')).files.every(file => file.reverted));
  assert.equal(readFileSync(original, 'utf8'), '原稿\r\n');
  assert.equal(readFileSync(removable, 'utf8'), '原稿\r\n');
  assert.ok(!existsSync(added));
  assert.equal(readFileSync(removable, 'utf8'), '原稿\r\n');

  const first = await beginTurnFiles(sessionId, 'parallel-1', root);
  const second = await beginTurnFiles(sessionId, 'parallel-2', root);
  writeFileSync(original, '并发改动');
  await first();
  await second();
  assert.equal(turnFiles(sessionId, 'parallel-1').status, 'overlap');
  assert.equal(turnFiles(sessionId, 'parallel-2').status, 'overlap');
  const overlap = checkDelivery('parallel-1', '更新 draft.md', '文件已更新。');
  const unavailable = checkDelivery('no-snapshot', '修改 draft.md', '已完成。');
  assert.match(overlap, /其他任务也在修改/);
  assert.match(unavailable, /无法读取文件的前后版本/);
  for (const uncertain of [overlap, unavailable]) {
    assert.match(fileRecoveryPrompt('更新 draft.md', uncertain), /说明哪些结果能确认/);
    assert.doesNotMatch(fileRecoveryPrompt('更新 draft.md', uncertain), /补齐|重做/);
  }
  assert.doesNotMatch(fileRecoveryPrompt('更新文档', '没有检测到「hidden.md」的改动。'), /hidden/);
  const comparison = compareTurnFiles('start\r\nold\r\nshared\r\nkeep\r\n', 'start\nnew\nshared\ninserted\nkeep\n');
  assert.equal(comparison.aligned, true);
  assert.deepEqual(comparison.rows.map(row => [row.before?.number, row.after?.number, row.changed]), [
    [1, 1, false], [2, 2, true], [3, 3, false], [undefined, 4, true], [4, 5, false],
  ]);
  assert.deepEqual(comparison.hunks.map(hunk => hunk.key), ['1:2', '3:4']);
  assert.deepEqual(changedCharacters('sqrt(s / n)', 'sqrt(s / (n - 1L))'), ['sqrt(s / ', 'n', ')']);

  const source = join(root, 'sample-sd.R');
  const before = 'old divisor\r\nkeep\nold label';
  const after = 'new divisor\r\nkeep\nnew label';
  writeFileSync(source, before);
  const finishBlocks = await beginTurnFiles(sessionId, 'blocks', root);
  writeFileSync(source, after);
  await finishBlocks();
  const [file] = turnFiles(sessionId, 'blocks').changes;
  const decide = (key, action, confirmation = `${file.id}:${key}`) => fetch(`${base}/files/${file.id}/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, reviewed: true, confirmation }),
  });
  assert.equal((await decide('2:3', 'review-mark')).status, 204);
  assert.equal(readFileSync(source, 'utf8'), after);
  assert.equal((await decide('0:1', 'review-mark')).status, 204);
  assert.equal((await decide('0:1', 'revert', file.id)).status, 400);
  assert.equal((await decide('0:1', 'revert')).status, 200);
  assert.equal((await decide('0:1', 'revert')).status, 200);
  const partial = 'old divisor\r\nkeep\nnew label';
  assert.equal(readFileSync(source, 'utf8'), partial);
  assert.deepEqual(turnFiles(sessionId, 'blocks').changes[0].revertedHunks, ['0:1']);
  assert.deepEqual(turnFiles(sessionId, 'blocks').changes[0].reviewed, ['2:3']);
  assert.equal((await decide('0:1', 'review-mark')).status, 404);
  writeFileSync(source, partial + '\nuser change');
  assert.equal((await decide('2:3', 'revert')).status, 409);
  assert.equal(readFileSync(source, 'utf8'), partial + '\nuser change');
  writeFileSync(source, partial);
  const running = await beginTurnFiles(sessionId, 'running', root);
  assert.equal((await decide('2:3', 'revert')).status, 409);
  await running();
  assert.equal((await decide('2:3', 'revert')).status, 200);
  assert.equal(readFileSync(source, 'utf8'), before);

  const undoLast = (before, after) => {
    const comparison = compareTurnFiles(before, after);
    return textWithRevertedHunks(before, after, comparison, new Set([comparison.hunks.at(-1).key]));
  };
  assert.equal(undoLast('keep\r\nold', 'keep'), 'keep\r\nold');
  assert.equal(undoLast('keep', 'keep\r\nadded'), 'keep');
  assert.equal(undoLast('keep\r\n', 'keep\n'), 'keep\r\n');
  assert.equal(undoLast(null, 'added\n'), null);
  assert.equal(undoLast('', null), '');
  console.log('轮次记录通过，覆盖逐块接受、保存、撤回保护及换行保留。');
} finally {
  listener.close();
  listener.closeAllConnections();
}
