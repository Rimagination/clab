// node --import tsx scripts/verify-personal-isolation.mjs
// Use a new process per local profile so SQLite, caches and reopens match the app.
import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

function run(profile, phase) {
  const directory = join(process.env.CLAB_DATA_DIR, profile);
  mkdirSync(directory, { recursive: true });
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    '(' + scenario.toString() + ')(' + JSON.stringify(profile) + ',' + JSON.stringify(phase) + ')'], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, CLAB_DATA_DIR: directory,
      CLAB_AUTO_REFLECT: '1', CLAB_AUTO_REFLECT_DELAY_MS: '500' },
  });
  assert.equal(result.status, 0, result.stdout.slice(-600) + result.stderr.slice(-1200));
  console.log(result.stdout.trim().split('\n').at(-1));
}

async function scenario(profile, phase) {
  const { default: assert } = await import('node:assert/strict');
  const { setTimeout: delay } = await import('node:timers/promises');
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { default: db, createSession, createMessage, setSessionArchived } = await import('./server/db.ts');
  const { observeTurn, learningSnapshot, learningContext, changeLearning } = await import('./server/assistant/learning.ts');
  const { scheduleAutoReflect } = await import('./server/memstore/auto-reflect.ts');
  const { listMemories } = await import('./server/memstore/store.ts');
  const { profileCommand, personalStyle } = await import('./server/assistant-memory.ts');
  const memory = await import('./server/memory.ts');
  const start = '核对清单';
  const next = profile === 'a' ? '编排声部' : '校勘异文';
  const style = profile === 'a' ? '先讲依据' : '先给结论';
  const other = profile === 'a' ? '校勘异文' : '编排声部';
  if (phase === 'seed') {
    assert.equal(memory.assembleMemoryContext(), '');
    assert.deepEqual(learningSnapshot().patterns, []);
    assert.deepEqual(personalStyle(), []);
    const old = '# 用户画像\r\n\r\n- 技术栈偏好：\r\n- 沟通风格：（简洁 / 详细）\r\n- 长期目标：\r\n';
    writeFileSync(memory.USER_PROFILE_PATH, old);
    assert.equal(memory.readUserProfile(), '');
    assert.equal(readFileSync(memory.USER_PROFILE_PATH,'utf8'), old);
    memory.writeUserProfile('我的项目需要' + next);
    assert.ok(memory.assembleMemoryContext().includes(next));
    for (const id of ['one','two','three','group']) {
      const time = new Date().toISOString();
      createSession({ id, kind: id === 'group' ? 'group' : 'direct', title: id, agent_id: 'codex',
        model: '', created_at: time, updated_at: time });
    }
    let index = 0;
    const add = (session, content, enroll = true) => {
      const id = 'prompt-' + ++index;
      const at = Date.now();
      createMessage({ id, session_id: session, role: 'user', author_agent_id: null, content,
        model: null, tool_calls: null, created_at: new Date(at).toISOString() });
      if (enroll && observeTurn(session, id, 'codex', content, at)) scheduleAutoReflect(session, id, 'codex', at);
      return id;
    };
    add('one', '以后清点都要保留旧编号', false);
    add('group', '以后分组都要按原顺序');
    add('one', '以后配对都要保留旧名称');
    changeLearning('pause');
    await delay(600);
    assert.equal(listMemories({status:'candidate'}).length, 0);
    changeLearning('resume');
    add('one', '以后标记都要沿用原序号');
    add('one', '以后编排都要注明变更理由');
    add('two', '以后归档都要抄送所有同事');
    setSessionArchived('two', true);
    await delay(750);
    const candidates = listMemories({status:'candidate'}).map(m => m.claim).sort();
    assert.deepEqual(candidates, ['以后标记都要沿用原序号','以后编排都要注明变更理由'].sort());
    assert.equal(listMemories({status:'active'}).length, 0);
    setSessionArchived('two', false);
    changeLearning('clear');
    for (const session of ['one','two']) {
      const id = add(session, start);
      db.prepare('UPDATE assistant_observations SET signals=? WHERE message=?').run(JSON.stringify({
        work: '旧版预置任务', prefs: [{key:'order', label:'旧版错误推断', correction:true}]
      }), id);
      add(session, next);
    }
    add('three', start);
    profileCommand('以后回答' + style, false);
  }
  const view = learningSnapshot();
  assert.ok(view.offer?.draft.includes(next), JSON.stringify(view));
  assert.ok(view.offer.id.startsWith('sequence:'));
  assert.ok(!JSON.stringify(view).includes('旧版'));
  assert.ok(!JSON.stringify(view).includes(other));
  assert.deepEqual(personalStyle(), ['以后回答' + style]);
  assert.ok(memory.assembleMemoryContext().includes(next));
  assert.ok(!memory.assembleMemoryContext().includes(other));
  assert.equal(learningContext('你好'), undefined);
  console.log('PASS', profile, phase, view.offer.label, personalStyle());
  process.exit(0);
}

for (const phase of ['seed','reopen']) for (const profile of ['a','b']) run(profile, phase);
