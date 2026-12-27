import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LIBRARY_FILE_PREFIX } from '../shared/chat-media.ts';
import { planAnswer } from '../src/answer/renderPlan.ts';
import { chatFileUrl } from '../shared/chat-files.ts';
import db, { createMessage, createSession } from '../server/db.ts';
import { upsertConversation } from '../server/library/store.ts';
import { app } from '../server/index.ts';

const root = join(process.env.CLAB_DATA_DIR, 'workspace');
const at = new Date().toISOString();
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;

async function check(url, expected = 200) {
  const response = await fetch(origin + url);
  assert.equal(response.status, expected, url);
  return response;
}

try {
  for (const dir of ['中文 报告', 'other']) await mkdir(join(root, dir), { recursive: true });
  for (const kind of ['direct', 'group']) {
    createSession({ id: kind, kind, title: kind, cwd: root, agent_id: 'claude', agent_ids: '["claude","codex"]',
      model: '', created_at: at, updated_at: at });
  }
  const reply = { role: 'assistant', author_agent_id: 'claude', content: '报告', created_at: at };
  for (const [ext, endpoint] of [['png','image'], ['pdf','document'], ['md','document'], ['ts','document'],
    ['html','document'], ['wav','audio'], ['mp4','video']]) {
    const name = '交付 100% 完成.' + ext;
    const file = join(root, '中文 报告', name);
    const other = join(root, 'other', name);
    const bytes = ext === 'png' ? Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
      : Buffer.from('fixture-' + ext);
    await writeFile(file, bytes);
    await writeFile(other, 'wrong file');
    const url = pathToFileURL(file).href;
    const embed = endpoint === 'audio' || endpoint === 'video';
    const text = (embed ? '!' : '') + '[报告](' + url + ')';
    const plan = planAnswer(text, { localFiles: true, figures: true, imageLinks: true, videos: true });
    const sources = plan.flatMap(part => part.kind === 'links' ? part.items.map(item => item.url)
      : part.kind === 'audio' || part.kind === 'video' ? [part.source] : []);
    assert.deepEqual(sources, [url]);
    const key = 'claude:archive-' + ext;
    upsertConversation({ conv_key: key, source: 'claude', source_id: 'archive-' + ext, agent: 'claude',
      title: '本机历史', project_dir: root, message_count: 2, created_at: Date.now(), updated_at: Date.now() }, [
      { seq: 0, role: 'assistant', author: null, content: '无文件', ts: null },
      { seq: 1, role: 'assistant', author: null, content: '报告', segments: [{ kind: 'text', text }], ts: null },
    ]);
    createMessage({ ...reply, id: 'direct-' + ext, session_id: 'direct', blocks: JSON.stringify([{ type: 'text', text }]) });
    createMessage({ ...reply, id: 'group-' + ext, session_id: 'group', blocks: JSON.stringify([
      { type: 'artifact', uri: file.replaceAll('/', '\\'), mediaType: 'application/octet-stream' },
    ]) });
    for (const [id, source] of [['direct-' + ext, file.replaceAll('/', '\\')], ['group-' + ext, sources[0]],
      [LIBRARY_FILE_PREFIX + '1:' + key, file.replaceAll('\\', '/')]]) {
      const request = chatFileUrl(id, source);
      assert.equal(new URL(request, origin).pathname, '/api/chat/' + endpoint);
      const location = await (await check(request + '&locate=1')).json();
      assert.equal(location.path, file);
      assert.equal(location.relative, '中文 报告/' + name);
      assert.deepEqual(Buffer.from(await (await check(request)).arrayBuffer()), bytes);
      await check(chatFileUrl(id, other), 404);
      await check(chatFileUrl(id, other) + '&locate=1', 404);
    }
    await check(chatFileUrl(LIBRARY_FILE_PREFIX + '0:' + key, url), 404);
    createMessage({ ...reply, id: 'example-' + ext, session_id: 'direct', content: '~~~md title=示例\n' + text + '\n![示例](' + url + ')\n~~~~',
      blocks: JSON.stringify([{ type: 'thinking', text }, { type: 'tool_result', content: text }]) });
    await check(chatFileUrl('example-' + ext, file), 404);
    console.log('PASS', ext, 'direct / group / history, read + locate, same-name isolation and hidden examples');
  }
  const outside = join(process.env.CLAB_DATA_DIR, 'elsewhere');
  await mkdir(outside);
  await writeFile(join(outside, 'outside.png'), 'outside');
  await symlink(outside, join(root, 'shortcut'), process.platform === 'win32' ? 'junction' : 'dir');
  createMessage({ ...reply, id: 'shortcut', session_id: 'direct', content: '![图](shortcut/outside.png)' });
  await check(chatFileUrl('shortcut', 'shortcut/outside.png'), 404);
  await check(chatFileUrl('shortcut', 'shortcut/outside.png') + '&locate=1', 404);
  for (const source of ['../hidden.png', 'dir/%2e%2e/hidden.png', '//host/share/x.png', 'file://remote/x.png', 'x%00.png', 'file:///C:/x.png?foo']) {
    assert.equal(chatFileUrl('direct-png', source), undefined);
    await check('/api/chat/image?' + new URLSearchParams({ messageId: 'direct-png', source }), 400);
  }
  await check('/api/chat/document?messageId=direct-png&source=report.png', 400);
  console.log('PASS invalid paths and mismatched endpoints rejected before file access');

  // The native report belongs to Antigravity's own thread, outside the group workspace.
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const oldHome = process.env[homeKey];
  try {
    const home = join(process.env.CLAB_DATA_DIR, 'fixture-home');
    const token = '9b3f1f40-57fe-4c33-b7a5-26540307fcfe';
    const folder = join(home, '.gemini', 'antigravity-cli', 'brain', token);
    const file = join(folder, 'report 01.png');
    await mkdir(folder, { recursive: true });
    await writeFile(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    process.env[homeKey] = home;
    const source = pathToFileURL(file).href;
    const content = '- **报告**：[查看原图](' + source + ')';
    createSession({ id: 'report-group', title: '报告', model: '', kind: 'group', agent_ids: '["antigravity","claude"]',
      orchestration: 'dispatch', created_at: at, updated_at: at });
    for (const [id, author, text] of [['report-request', null, '生成报告'], ['report-answer', 'antigravity', content],
      ['report-uncited', 'antigravity', '完成'], ['report-other', 'claude', content]]) {
      createMessage({ id, session_id: 'report-group', role: author ? 'assistant' : 'user', author_agent_id: author, content: text, created_at: at });
    }
    const image = messageId => '/api/chat/image?' + new URLSearchParams({ messageId, source });
    await check(image('report-answer'), 404);
    db.prepare(`INSERT INTO group_member_sessions (session_id,agent_id,scope,prompt_id,reply_id,history_hash,token)
      VALUES ('report-group','antigravity','fixture','report-request','report-answer','test',?)`).run(token);
    assert.equal((await check(image('report-answer'))).headers.get('content-type'), 'image/png');
    const nativePath = file.replaceAll('\\', '/');
    const locate = (messageId, source) => '/api/chat/image?' + new URLSearchParams({ messageId, source, locate: '1' });
    createMessage({ id: 'report-literal', session_id: 'report-group', role: 'assistant', author_agent_id: 'antigravity',
      content: '`' + nativePath.replaceAll('/', '\\') + '`', created_at: at });
    assert.equal((await (await check(locate('report-literal', nativePath))).json()).path, file);
    await check(image('report-uncited'), 404);
    await check(image('report-other'), 404);
    db.prepare("UPDATE group_member_sessions SET token=? WHERE session_id='report-group'").run(token.replace(/^9/, '8'));
    await check(image('report-answer'), 404);
    await check(locate('report-literal', nativePath), 404);
    console.log('PASS Antigravity images require matching author, native thread and saved reference');

    const output = join(home, 'Desktop', '中文 报告');
    await mkdir(output, { recursive: true });
    const png = join(output, '报告 01.png');
    const other = join(output, '报告 02.png');
    for (const target of [png, other]) await writeFile(target, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    const url = pathToFileURL(png).href;
    const saved = { session_id: 'report-group', role: 'assistant', created_at: at };
    createMessage({ ...saved, id: 'desktop-made', author_agent_id: 'claude', content: '[报告](' + url + ')' });
    createMessage({ ...saved, id: 'desktop-repeated', author_agent_id: 'antigravity',
      content: '`' + png + '`\n`' + other + '`' });
    const link = locate('desktop-made', url);
    await check(link, 404);
    const info = await stat(png);
    const start = Math.floor(info.birthtimeMs) - 1;
    const end = Math.ceil(Math.max(info.birthtimeMs, info.mtimeMs)) + 1;
    db.prepare(`INSERT INTO turn_usage(id,session_id,round_id,message_id,agent_id,status,started,ended)
      VALUES ('desktop-turn','report-group','desktop','desktop-made','claude','ok',?,?)`).run(start,end);
    const delivered = await (await check(link)).json();
    assert.equal(delivered.path, png);
    assert.equal(delivered.relative, null);
    const repeated = locate('desktop-repeated', png.replaceAll('\\', '/'));
    assert.equal((await (await check(repeated)).json()).path, png);
    await check(locate('desktop-repeated', other), 404);
    createMessage({ ...saved, id: 'desktop-example', author_agent_id: 'claude', content: '~~~md title=示例\n![图](' + url + ')\n~~~' });
    await check(locate('desktop-example', png), 404);
    await check(locate('report-uncited', url), 404);
    await check(locate('report-request', url), 404);
    db.prepare("UPDATE turn_usage SET started=? WHERE id='desktop-turn'").run(end + 1);
    await check(link, 404);
    db.prepare("UPDATE turn_usage SET started=?,status='error' WHERE id='desktop-turn'").run(start);
    await check(repeated, 404);
    console.log('PASS desktop images require a matching delivery in this conversation and a current citation');
  } finally {
    if (oldHome == null) delete process.env[homeKey];
    else process.env[homeKey] = oldHome;
  }
} finally {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}
