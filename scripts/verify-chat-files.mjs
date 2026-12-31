import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { link as hardlink, mkdir, mkdtemp, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LIBRARY_FILE_PREFIX } from '../shared/chat-media.ts';
import { planAnswer } from '../src/answer/renderPlan.ts';
import { chatFileTarget, chatFileUrl } from '../shared/chat-files.ts';
import db, { createMessage, createSession } from '../server/db.ts';
import { upsertConversation } from '../server/library/store.ts';
import { app } from '../server/index.ts';
import { jimengSessionDir } from '../server/jimeng-output.ts';
import { runHub } from '../server/run-hub.ts';
import { previewReferences, readPreviewAssets } from '../electron/chat-preview-assets.ts';
import { requestChatFile } from '../electron/chat-file-request.ts';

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
  for (const [ext, endpoint] of [['png','image'], ['pdf','document'], ['md','document'], ['ts','document'], ['json','document'], ['xml','document'],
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
  const projects = await mkdtemp(join(tmpdir(), 'clab-projects-'));
  const tempKey = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const oldTemp = process.env[tempKey];
  try {
    process.env[tempKey] = join(projects, 'temp');
    const image = join(projects, '参考 图 10.jpeg');
    const folder = pathToFileURL(projects).href;
    const source = pathToFileURL(image).href.replaceAll('%20', ' ');
    const model = folder + '/building.blend';
    const doc = folder + '/brief.md';
    const audio = folder + '/voice.mp3';
    await writeFile(image, 'correct image');
    await writeFile(join(root, '参考 图 10.jpeg'), 'wrong image');
    await writeFile(join(projects, 'building.blend'), 'model');
    await writeFile(join(projects, 'brief.md'), 'report');
    await writeFile(join(projects, 'voice.mp3'), 'audio');
    await writeFile(join(projects, 'outside.png'), 'uncited');
    const content = '[目录](' + folder + ') [白天](' + source + ') [模型](' + model + ') [报告](' + doc + ') [录音](' + audio + ')';
    const items = planAnswer(content, { localFiles: true, desktopLinks: true }).flatMap(s => s.kind === 'links' ? s.items : []);
    assert.deepEqual(items.map(i => i.url), [folder, source, model, doc, audio]);
    assert.deepEqual(items.filter(i => i.revealOnly).map(i => i.url), [folder, model]);
    const desktop = (id, src, activated = true, locate = false) => {
      const url = new URL(chatFileUrl(id, src) ?? '/api/chat/reveal?' + new URLSearchParams({ messageId: id, source: src }), origin);
      if (locate) url.searchParams.set('locate', '1');
      return requestChatFile(url, {}, activated);
    };
    const key = 'claude:other-directory';
    upsertConversation({ conv_key: key, source: 'claude', source_id: 'other-directory', agent: 'claude',
      title: '本机历史', project_dir: root, message_count: 1, created_at: Date.now(), updated_at: Date.now() },
      [{ seq: 0, role: 'assistant', author: null, content, ts: null }]);
    for (const id of ['direct', 'group']) createMessage({ ...reply, id: id + '-external', session_id: id, content });
    for (const id of ['direct-external', 'group-external', LIBRARY_FILE_PREFIX + '0:' + key]) {
      await check(chatFileUrl(id, source), 404);
      await check(chatFileUrl(id, source) + '&desktop=1', 403);
      assert.equal((await desktop(id, source, false)).ok, false);
      assert.equal(await (await desktop(id, source)).text(), 'correct image');
      assert.equal((await (await desktop(id, image, true, true)).json()).path, image);
      assert.equal(await (await desktop(id, doc)).text(), 'report');
      assert.equal((await (await desktop(id, audio, true, true)).json()).external, true);
      assert.equal((await (await desktop(id, folder, true, true)).json()).directory, true);
      assert.equal((await (await desktop(id, model, true, true)).json()).directory, false);
      assert.equal((await desktop(id, folder + '/outside.png')).ok, false);
    }
    for (const dir of [process.env.CLAB_DATA_DIR, tmpdir()]) {
      await mkdir(dir, { recursive: true });
      const file = join(dir, 'private.json');
      await writeFile(file, 'private');
      const id = 'restricted-' + (dir === tmpdir() ? 'temp' : 'app');
      createMessage({ ...reply, id, session_id: 'direct', content: '[文件](' + pathToFileURL(file).href + ')' });
      assert.equal((await desktop(id, file)).ok, false);
    }
    await hardlink(image, join(projects, 'alias.jpeg'));
    assert.equal((await desktop('direct-external', source)).ok, false);
    if (process.platform === 'win32') {
      await hardlink(image, join(root, 'reused.jpeg'));
      assert.equal(await (await desktop('direct-external', source)).text(), 'correct image');
      assert.equal((await desktop('direct-external', source, false)).ok, false);
      await check(chatFileUrl('direct-external', source), 404);
    }
    const table = '| 资料 | 入口 |\n|---|---|\n| [报告](' + doc + ':42) | [目录](./other/) |\n' +
      '| [同一份](' + doc + '#L8-L15) | [示例](https://example.com/a_(b)) |';
    createMessage({ ...reply, id: 'table-links', session_id: 'direct', content: table });
    const [grid, links] = planAnswer(table, { localFiles: true, desktopLinks: true });
    assert.equal(grid.kind, 'table');
    assert.deepEqual([...grid.files.values()].flat().map(link => [link.index, link.line]),
      [[0, 42], [1, undefined], [0, 8]]);
    assert.deepEqual(links.items.map(item => item.url), [doc, './other/']);
    assert.equal(await (await desktop('table-links', doc)).text(), 'report');
    assert.equal((await (await desktop('table-links', './other/', true, true)).json()).path, join(root, 'other'));
    assert.equal((await desktop('table-links', './other/', false, true)).ok, false);
    assert.equal((await desktop('table-links', './shortcut/', true, true)).ok, false);
    await symlink(outside, join(projects, 'shortcut'), process.platform === 'win32' ? 'junction' : 'dir');
    const alias = pathToFileURL(join(projects, 'shortcut', 'outside.png')).href;
    createMessage({ ...reply, id: 'external-alias', session_id: 'direct', content: '[链接](' + alias + ')' });
    assert.equal((await desktop('external-alias', alias)).ok, false);
    createMessage({ ...reply, id: 'external-code', session_id: 'direct', content: '~~~md\n' + content + '\n~~~' });
    assert.equal((await desktop('external-code', doc)).ok, false);
    console.log('PASS explicit desktop actions open only the cited path across projects, no HTTP or automatic access');
  } finally {
    if (oldTemp == null) delete process.env[tempKey];
    else process.env[tempKey] = oldTemp;
    await rm(projects, { recursive: true, force: true });
  }
  for (const source of ['../hidden.png', 'dir/%2e%2e/hidden.png', '//host/share/x.png', 'file://remote/x.png', 'x%00.png', 'file:///C:/x.png?foo']) {
    assert.equal(chatFileUrl('direct-png', source), undefined);
    await check('/api/chat/image?' + new URLSearchParams({ messageId: 'direct-png', source }), 400);
  }
  await check('/api/chat/document?messageId=direct-png&source=report.png', 400);
  console.log('PASS invalid paths and mismatched endpoints rejected before file access');

  const html = pathToFileURL(join(root, 'scene.html')).href;
  const shot = pathToFileURL(join(root, 'other', 'shot.png')).href;
  await writeFile(join(root, 'scene.html'), '<title>Scene</title>');
  await writeFile(join(root, 'other', 'shot.png'), 'PNG');
  const text = '查看 [场景](' + html + ') 和 [画面](' + shot + ')。notes.txt [尚未写完](unfinished.html';
  await writeFile(join(root, 'notes.txt'), 'private');
  await writeFile(join(root, 'unfinished.html'), 'private');
  const plan = planAnswer(text, { streaming: true, inlineFilesOnly: true });
  assert.match(plan[0].text, /#clab-file-0-html.*#clab-file-1-png/);
  assert.deepEqual(plan[1].items.map(i => [i.url, i.inlineOnly]), [[html, true], [shot, true]]);
  const runId = 'live-files';
  runHub.create(runId);
  let seq = 0;
  const publish = event => runHub.publish({ runId, seq: ++seq, ...event });
  publish({ type: 'run_start', sessionId: 'direct', agentId: 'claude', messageId: 'writing' });
  const fileRequest = source => chatFileUrl('writing', source);
  publish({ type: 'block_open', block: { id: 'private', type: 'thinking', text, state: 'done' } });
  await check(fileRequest(html), 404);
  publish({ type: 'block_open', block: { id: 'answer', type: 'text', text, state: 'streaming' } });
  await check(fileRequest(html));
  await check(fileRequest(shot) + '&locate=1');
  await check(fileRequest('notes.txt'), 404);
  await check(fileRequest('unfinished.html'), 404);
  await check(chatFileUrl('another-reply', html), 404);
  publish({ type: 'run_end', status: 'ok' });
  await check(fileRequest(html), 404);
  createMessage({ ...reply, id: 'writing', session_id: 'direct', content: '[画面](' + shot + ')' });
  await check(fileRequest(shot));
  await check(fileRequest(html), 404);
  console.log('PASS only complete links in the active reply, saved citations take over on completion');

  await writeFile(join(outside, 'escape.js'), 'outside');
  await writeFile(join(root, 'other', '图 表.js'), 'ok');
  const refs = previewReferences(Buffer.from(`
    <script src="./other/图%20表.js?v=2"></script><script src="shortcut/escape.js"></script>
    <script src="../escape.js"></script><script src="%2e%2e/escape.js"></script>
    <script src="//localhost/x.js"></script><script src="https://example.org/x.js"></script>
    <script src="file:///some.js"></script><script src="notes.txt"></script>
    <img src="other/shot.png"><!-- <script src="hidden.js"></script> -->`));
  assert.equal(refs.size, 3);
  const assets = await readPreviewAssets(root, refs);
  assert.deepEqual([...assets.keys()], ['/other/' + encodeURIComponent('图 表.js') + '?v=2', '/other/shot.png']);
  await writeFile(join(root, 'other', '图 表.js'), 'changed');
  assert.equal([...assets.values()][0].data.toString(), 'ok');
  console.log('PASS local preview snapshots declared assets only, without parent, network or symlink escapes');

  // A workspace-bound assistant may deliver one temporary image twice in the same reply.
  const scratch = join(process.env.CLAB_DATA_DIR, 'system-temp');
  try {
    process.env[tempKey] = scratch;
    const folder = join(scratch, 'rag-feishu-test');
    await mkdir(folder, { recursive: true });
    const png = join(folder, 'auth-qr.png');
    const other = join(folder, 'private.png');
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    for (const file of [png, other]) await writeFile(file, bytes);
    const source = png.replaceAll('\\', '/');
    const content = '![授权二维码](' + source + ')\n\n二维码文件：`' + png + '`';
    const record = { ...reply, session_id: 'direct', author_agent_id: 'zcode', content };
    createMessage({ ...record, id: 'temp-reply' });
    const url = chatFileUrl('temp-reply', source);
    await check(url, 404);
    const info = await stat(png);
    const start = Math.floor(info.birthtimeMs) - 1;
    const end = Math.ceil(Math.max(info.birthtimeMs, info.mtimeMs)) + 1;
    db.prepare(`INSERT INTO turn_usage(id,session_id,round_id,message_id,agent_id,status,started,ended)
      VALUES ('temp-turn','direct','temp','temp-reply','zcode','ok',?,?)`).run(start,end);
    assert.deepEqual(Buffer.from(await (await check(url)).arrayBuffer()), bytes);
    const location = await (await check(chatFileUrl('temp-reply', png) + '&locate=1')).json();
    assert.equal(location.path, png);
    assert.equal(location.relative, null);
    await check(chatFileUrl('temp-reply', other), 404);
    createMessage({ ...record, id: 'temp-cross', session_id: 'group' });
    await check(chatFileUrl('temp-cross', png), 404);
    createMessage({ ...record, id: 'temp-example', content: '~~~md\n' + content + '\n~~~' });
    await check(chatFileUrl('temp-example', png), 404);
    await utimes(png, new Date(), new Date(end + 10000));
    await check(url, 404);
    console.log('PASS temporary images require an unchanged file, a completed delivery and a same-session citation');

    const types = {
      document: 'pdf doc docx xls xlsx ppt pptx html htm csv tsv odt ods odp rtf pages numbers md markdown txt tex json jsonl log epub zip 7z rar tar gz tgz bz2 xz parquet geojson gpx kml tif tiff heic psd mov mkv avi wmv flv m4b wma ' +
        'js mjs cjs jsx mjsx cjsx ts mts cts tsx mtsx ctsx vue svelte astro css scss less py pyi ipynb r rmd qmd rs go java kt swift m mm c cpp cc h hpp cs rb php sql lua dart scala toml yaml yml xml ini gradle sh ps1',
      audio: 'mp3 wav flac m4a aac ogg oga opus weba',
      video: 'mp4 m4v webm ogv',
      image: 'png jpg jpeg gif webp bmp avif svg ico',
    };
    const tempTurn = db.prepare(`INSERT INTO turn_usage(id,session_id,round_id,message_id,agent_id,status,started,ended)
      VALUES (?,'direct','files',?,'zcode','ok',?,?)`);
    for (const [kind, extensions] of Object.entries(types)) {
      for (const ext of extensions.split(' ')) {
        const id = 'temp-' + ext;
        const file = join(folder, '交付 100% 完成.' + ext);
        const uri = pathToFileURL(file).href;
        const text = '打开 [交付](' + uri + ')。\n\n路径：`' + file + '`';
        const plan = planAnswer(text, { localFiles: true, figures: true, videos: true, imageLinks: true });
        const items = plan.flatMap(part => part.kind === 'links' ? part.items : []);
        assert.deepEqual(items.map(item => item.url), [uri], ext);
        assert.equal(chatFileTarget(uri)?.kind, kind, ext);
        const body = ext === 'html' ? '<link rel="stylesheet" href="style.css"><script src="app.js"></script><img src="changed.png">'
          : 'fixture-' + ext;
        await writeFile(file, body);
        const stats = [await stat(file)];
        if (ext === 'html') {
          for (const name of ['style.css', 'app.js', 'changed.png']) {
            await writeFile(join(folder, name), name);
            stats.push(await stat(join(folder, name)));
          }
        }
        const from = Math.floor(Math.min(...stats.map(s => s.birthtimeMs))) - 1;
        const to = Math.ceil(Math.max(...stats.map(s => Math.max(s.birthtimeMs, s.mtimeMs)))) + 1;
        createMessage({ ...record, id, content: text });
        const request = chatFileUrl(id, items[0].url);
        if (ext === 'pdf') await check(request, 403);
        tempTurn.run(id, id, from, to);
        assert.equal(await (await check(request)).text(), body, ext);
        const location = await (await check(chatFileUrl(id, file) + '&locate=1')).json();
        assert.equal(location.path, file, ext);
        assert.equal(location.relative, null);
        if (ext === 'html') {
          assert.deepEqual(location.delivery, { started: from, ended: to });
          await utimes(join(folder, 'changed.png'), new Date(), new Date(to + 10000));
          const assets = await readPreviewAssets(folder, previewReferences(Buffer.from(body)), location.delivery);
          assert.deepEqual([...assets.keys()], ['/style.css', '/app.js']);
          await check(chatFileUrl(id, join(folder, 'app.js')), 404);
        }
        if (kind === 'audio' || kind === 'video') {
          const range = await fetch(origin + request, { headers: { Range: 'bytes=0-2' } });
          assert.equal(range.status, 206);
          assert.equal(await range.text(), 'fix');
        }
        if (ext === 'docx') {
          createMessage({ ...record, id: 'temp-wrong-session', session_id: 'group', content: text });
          await check(chatFileUrl('temp-wrong-session', uri), 403);
          await hardlink(file, join(folder, 'alias.docx'));
          await check(request, 403);
        }
        if (ext === 'xlsx') {
          createMessage({ ...record, id: 'temp-again', content: '`' + file + '`' });
          await check(chatFileUrl('temp-again', uri));
          createMessage({ ...record, id: 'temp-fenced', content: '~~~md\n' + text + '\n~~~' });
          await check(chatFileUrl('temp-fenced', uri), 404);
        }
        if (ext === 'pptx') {
          const groupFile = join(folder, 'group.pptx');
          await writeFile(groupFile, 'group');
          const group = { ...record, session_id: 'group', author_agent_id: 'claude' };
          createMessage({ ...group, id: 'temp-group', content: '', blocks: JSON.stringify([{ type: 'artifact', uri: groupFile }]) });
          db.prepare(`INSERT INTO turn_usage(id,session_id,round_id,message_id,agent_id,status,started,ended)
            VALUES ('group-files','group','group-files','temp-group','claude','ok',?,?)`).run(from, Date.now() + 100);
          createMessage({ ...group, id: 'temp-member', author_agent_id: 'codex', content: '[报告](' + pathToFileURL(groupFile).href + ')' });
          assert.equal(await (await check(chatFileUrl('temp-member', groupFile))).text(), 'group');
          await check(chatFileUrl('temp-member', uri), 404);
        }
        if (ext === 'pdf') {
          db.prepare("UPDATE turn_usage SET status='error' WHERE id=?").run(id);
          await check(request, 403);
          db.prepare("UPDATE turn_usage SET status='ok',started=? WHERE id=?").run(to + 1, id);
          await check(request, 403);
          db.prepare('UPDATE turn_usage SET started=? WHERE id=?').run(from, id);
          await utimes(file, new Date(), new Date(to + 10000));
          await check(request + '&locate=1', 403);
        }
        if (ext === 'zip') {
          await truncate(file, 64 * 1024 * 1024 + 1);
          db.prepare('UPDATE turn_usage SET ended=? WHERE id=?').run(Date.now() + 1000, id);
          await check(request, 413);
        }
      }
      console.log('PASS temporary', kind, extensions.split(' ').length, extensions);
    }
  } finally {
    if (oldTemp == null) delete process.env[tempKey];
    else process.env[tempKey] = oldTemp;
  }

  // The native report belongs to Antigravity's own thread, outside the group workspace.
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const oldHome = process.env[homeKey];
  const originalCwd = process.cwd();
  try {
    // The default test temp tree lives under the checkout. Keep the projectless
    // fallback workspace separate from the simulated home and its private files.
    process.chdir(root);
    for (const [id, agent, kind] of [['crab','jimeng-canvas','direct'], ['team','jimeng-drama','group']]) {
      createSession({id, kind, title:id, model:'', created_at:at, updated_at:at, agent_id:kind==='group'?null:agent,
        cwd:kind==='group'?root:null, agent_ids:JSON.stringify(['jimeng-drama','jimeng-canvas','codex'])});
      const dir=join(jimengSessionDir(agent,id),'output','1b999716-acf0-45ed-a8e5-ef1b6a53f2e1');
      await mkdir(dir,{recursive:true});
      const media=join(dir,'sample.mp4');
      await writeFile(media,'abcdefgh');
      const url=(suffix,file=media,author=agent,session=id,cited=true)=>{
        const source=file.replaceAll('\\','/');
        const key=id+suffix;
        createMessage({id:key,session_id:session,role:'assistant',author_agent_id:author,
          content:cited?'[视频]('+source+')':'未引用',created_at:at});
        return chatFileUrl(key,source);
      };
      const preview=url('-video');
      assert.equal((await (await check(preview+'&locate=1')).json()).path.replaceAll('\\','/'),media.replaceAll('\\','/'));
      const range=await fetch(origin+preview,{headers:{Range:'bytes=2-5'}});
      assert.equal(range.status,206);
      assert.equal(range.headers.get('content-type'),'video/mp4');
      assert.equal(await range.text(),'cdef');
      await check(url('-other',media,'claude'),403);
      await check(url('-quoted',media,'codex'),kind==='group'?200:403);
      const unrelated=join(dir,'unrelated.mp4');
      await writeFile(unrelated,'unrelated');
      await check(url('-unlisted',unrelated,'codex'),403);
      await check(url('-session',media,agent,'direct'),403);
      await check(url('-uncited',media,agent,id,false),404);
      await check(url('-state',join(jimengSessionDir(agent,id),'latest.json')),403);
      await hardlink(media,join(dir,'alias.mp4'));
      await check(preview,403);
    }
    console.log('PASS Jimeng media, byte ranges, message and session isolation, private job state and hardlinks');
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
    const scratch = join(folder, 'scratch', '核验 100%');
    await mkdir(scratch, { recursive: true });
    const files = ['verify_all_66_refs.json', 'PMC13022338.xml', 'sample.wav', 'sample.mp4'];
    const sources = files.map(name => pathToFileURL(join(scratch, name)).href);
    for (const name of files) await writeFile(join(scratch, name), 'bytes-' + name);
    const text = sources.map((url, i) => '- [' + files[i] + '](' + url + ')').join('\n');
    const report = { ...reply, session_id: 'report-group', author_agent_id: 'antigravity', content: text };
    createMessage({ ...report, id: 'native-files' });
    createMessage({ ...report, id: 'wrong-author', author_agent_id: 'claude' });
    const key = 'antigravity:' + token;
    upsertConversation({ conv_key: key, source: 'antigravity', source_id: token, agent: 'antigravity',
      title: '报告', project_dir: null, message_count: 1, created_at: Date.now(), updated_at: Date.now() },
      [{ seq: 0, role: 'assistant', author: null, content: text, ts: null }]);
    for (const id of ['native-files', LIBRARY_FILE_PREFIX + '0:' + key]) {
      for (const [i, url] of sources.entries()) {
        const request = chatFileUrl(id, url);
        assert.equal(await (await check(request)).text(), 'bytes-' + files[i]);
        assert.equal((await (await check(request + '&locate=1')).json()).path, join(scratch, files[i]));
      }
    }
    const uncited = join(scratch, 'private.json');
    await writeFile(uncited, 'private');
    await check(chatFileUrl('native-files', pathToFileURL(uncited).href), 404);
    const shortcut = join(scratch, 'shortcut');
    await symlink(outside, shortcut, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(join(outside, 'other.json'), 'private');
    const alias = pathToFileURL(join(shortcut, 'other.json')).href;
    createMessage({ ...report, id: 'native-alias', content: '[link](' + alias + ')' });
    await check(chatFileUrl('native-alias', alias), 403);
    await check(chatFileUrl('wrong-author', sources[0]), 403);
    db.prepare("UPDATE group_member_sessions SET token=? WHERE session_id='report-group'").run(token.replace(/^9/, '8'));
    await check(chatFileUrl('native-files', sources[0]), 403);
    await check(chatFileUrl('native-files', sources[1]) + '&locate=1', 403);
    await check(image('report-answer'), 404);
    await check(locate('report-literal', nativePath), 404);
    console.log('PASS Antigravity files require matching author, native thread, exact path and visible reference');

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
    process.chdir(originalCwd);
    if (oldHome == null) delete process.env[homeKey];
    else process.env[homeKey] = oldHome;
  }
} finally {
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}
