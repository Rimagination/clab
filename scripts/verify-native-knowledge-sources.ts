import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const fixture = mkdtempSync(path.join(tmpdir(), 'clab-owned-knowledge-'));
process.env.CLAB_DATA_DIR = path.join(fixture,'profile');
process.env.CLAB_KNOWLEDGE_DIR = path.join(fixture,'index');
process.env.CLAB_ONEFIND_HOME = process.env.CLAB_SCANSCI_EVIDENCE_PATH = path.join(fixture,'absent-old-app');
const { addKnowledgeSource, indexKnowledgeSource, listKnowledgeSources, pauseKnowledgeSource, removeKnowledgeSource } =
  await import('../server/knowledge/source-index.js');
const { searchNativeSources } = await import('../server/knowledge/native-sources.js');
const { readFeishu, oneNotePage, feishuAccessState, feishuAuthIssue, feishuSetupTarget, configureFeishu,
  feishuDocumentPage, listFeishuDocuments } = await import('../server/knowledge/source-notes.js');

try {
  assert.deepEqual(await searchNativeSources({ query: '',sources:['materials'] }), { hits:[],warnings:[] });
  assert.equal(existsSync(process.env.CLAB_KNOWLEDGE_DIR), false);
  const notes = path.join(fixture,'notes');
  const papers = path.join(fixture,'papers');
  mkdirSync(notes); mkdirSync(papers);
  writeFileSync(path.join(notes,'plot-7.md'), '# Plot 7\nThe soil moisture probe was read at dawn.\n本周记录了土壤含水量。');
  writeFileSync(path.join(papers,'trial.txt'), 'A trial of soil moisture sensors. The paper describes a calibration experiment.');
  const note = addKnowledgeSource('obsidian',notes,'田间笔记');
  const paper = addKnowledgeSource('papers',papers,'试验论文');
  assert.equal(addKnowledgeSource('obsidian',notes).id,note.id);
  assert.equal((await searchNativeSources({ query:'moisture',sourceIds:[note.id] })).hits.length,0);
  const builds = await Promise.all([indexKnowledgeSource(note.id),indexKnowledgeSource(note.id),indexKnowledgeSource(paper.id)]);
  assert.ok(builds.every(s => s.documents > 0 && s.indexedAt && !s.indexing));
  assert.equal(builds[0].indexedAt,builds[1].indexedAt);
  const search = (query:string) => searchNativeSources({query,sourceIds:[note.id]});
  const zh = await search('土壤');
  process.env.LOCALAPPDATA = fixture;
  const local = await searchNativeSources({ query:'土壤', sourceIds:[note.id], preferEasyRag:true });
  assert.deepEqual(local, zh);
  assert.ok(zh.hits.some(h => h.snippet.includes('含水量') && h.sourceLabel === '田间笔记' && h.locator));
  const all = await searchNativeSources({ query:'soil moisture',sources:['materials','papers'] });
  assert.deepEqual(new Set(all.hits.map(h => h.sourceId)),new Set([note.id,paper.id]));
  const byLabel = (sourceLabel:string) => searchNativeSources({query:'soil moisture',sources:['materials','papers'],sourceLabel});
  assert.deepEqual(new Set((await byLabel('田间笔记')).hits.map(h => h.sourceId)),new Set([note.id]));
  assert.equal((await byLabel('不存在的来源')).hits.length,0);
  const paused = pauseKnowledgeSource(note.id, true);
  assert.equal(listKnowledgeSources().find(s => s.id === note.id)?.paused, true);
  assert.equal((await search('moisture')).hits.length, 0);
  assert.match((await byLabel('田间笔记')).warnings.join(''), /暂停/);
  assert.ok((await searchNativeSources({query:'soil moisture',sources:['materials','papers']})).hits.every(h => h.sourceId !== note.id));
  assert.equal(pauseKnowledgeSource(note.id, false).indexedAt, paused.indexedAt);
  assert.ok((await search('moisture')).hits.length);
  const duplicate = addKnowledgeSource('papers',notes,'田间笔记');
  assert.match((await byLabel('田间笔记')).warnings.join(''),/同名/);
  removeKnowledgeSource(duplicate.id);
  assert.ok((await searchNativeSources({ query:'土壤',sources:['materials'],sourceKinds:['notion'] })).hits.length === 0);
  renameSync(notes,notes + '-offline');
  assert.equal((await search('土壤')).hits[0].id,zh.hits[0].id);
  await assert.rejects(indexKnowledgeSource(note.id));
  assert.equal((await search('土壤')).hits[0].id,zh.hits[0].id);
  renameSync(notes + '-offline',notes);
  writeFileSync(path.join(notes,'plot-7.md'), '# Plot 7\nNew chlorophyll reading.');
  await indexKnowledgeSource(note.id);
  assert.equal((await search('土壤')).hits.length,0);
  assert.ok((await search('chlorophyll')).hits.length);
  removeKnowledgeSource(note.id);
  assert.equal((await search('chlorophyll')).hits.length,0);
  assert.deepEqual(listKnowledgeSources().map(s=>s.id),[paper.id]);
  const section = '{12345678-1234-1234-1234-123456789abc}{1}{B0}';
  assert.throws(() => addKnowledgeSource('onenote', notes));
  assert.equal(addKnowledgeSource('onenote',section).id,addKnowledgeSource('onenote',section.toUpperCase()).id);
  const page = oneNotePage({ name:'标题', id:section, html:'<span>土壤 &amp; 水分</span><br>第二行' });
  assert.equal(page.text,'土壤 & 水分\n第二行');
  const bot = { status: 'not_configured' };
  assert.equal(feishuAccessState({ identities: { user: { available: false }, bot } }), 'setup');
  assert.equal(feishuAccessState({ identities: { user: { available: true }, bot } }), 'ready');
  assert.equal(feishuAccessState({ identities: { user: { available: false } } }), 'login');
  assert.deepEqual(feishuSetupTarget([]), { appId: '', name: '', brand: 'feishu' });
  const profile = { appId: 'cli_example', name: 'work', brand: 'feishu' };
  const active = { ...profile, active: true, effective: true, effectiveSource: 'config' };
  assert.deepEqual(feishuSetupTarget([{ name: 'other', appId: 'cli_other' }, active]), profile);
  assert.equal(feishuSetupTarget([{ ...active, effectiveSource: 'environment' }]), undefined);
  assert.equal(feishuSetupTarget([active, active]), undefined);
  assert.equal(feishuSetupTarget([profile]), undefined);
  assert.equal(feishuSetupTarget(null), undefined);
  assert.deepEqual(await configureFeishu({ appId: '--new', appSecret: 'invalid' }), { error: 'invalidCredentials' });
  assert.deepEqual(await configureFeishu({ appId: 'cli_example', appSecret: 'two\nlines' }), { error: 'invalidCredentials' });
  assert.equal(feishuAuthIssue({ stderr: JSON.stringify({ error: { message: 'The request is missing a required parameter: client_secret.' } }) }), 'setup');
  assert.equal(feishuAuthIssue({ killed: true }), 'timeout');
  assert.equal(feishuAuthIssue({ stderr: 'access_denied' }), 'denied');
  assert.equal(feishuAuthIssue({ stderr: 'dial tcp: no such host' }), 'network');
  assert.equal(feishuAuthIssue({ stdout: '{"device_code":"private"}' }), 'failed');
  const wiki = 'https://example.feishu.cn/wiki/ExamplePage123';
  const hit = (url: string, type = 'DOCX') => ({
    result_meta: { url, doc_types: type, update_time: '1728000000', owner_name: 'private' },
    title_highlighted: '研究<h>笔记</h>', summary_highlighted: 'private',
  });
  assert.deepEqual(feishuDocumentPage({ has_more: true, page_token: 'page2', results: [
    hit(wiki + '?share=private'), hit(wiki), hit('https://example.feishu.cn.invalid/docx/ExampleDoc123'),
    hit('https://example.feishu.cn/wiki/ExampleSheet123', 'SHEET'),
  ] }), { items: [{ url: wiki, title: '研究笔记', updatedAt: '2024-10-04T00:00:00.000Z' }], next: 'page2' });
  assert.equal(feishuDocumentPage({ has_more: false, page_token: 'unused', results: [] }).next, undefined);
  assert.deepEqual(await listFeishuDocuments({ query: 'a'.repeat(31) }), { error: 'searchFailed' });
  assert.deepEqual(await listFeishuDocuments({ query: '', pageToken: 'abc\0def' }), { error: 'searchFailed' });
  assert.throws(() => addKnowledgeSource('feishu','https://feishu.cn.invalid/wiki/ExamplePage123'));
  assert.throws(() => addKnowledgeSource('feishu','https://example.feishu.cn@evil.test/docx/ExamplePage123'));
  const saved = addKnowledgeSource('feishu',wiki + '?share_token=discarded#anchor');
  assert.equal(saved.path,wiki);
  assert.equal(saved.id,addKnowledgeSource('feishu',wiki).id);
  assert.equal(saved.indexedAt,null);
  const calls: string[] = [];
  const result = await readFeishu(wiki,undefined,async (url,_signal,params) => {
    calls.push(url);
    if (params) {
      assert.deepEqual(params,{ token:'ExamplePage123' });
      return { node:{ obj_type:'docx', obj_token:'ExampleDoc123' } };
    }
    return url.endsWith('raw_content') ? { content:'土壤水分' } : { document:{ title:'页面标题' } };
  });
  assert.deepEqual(calls,['wiki/v2/spaces/get_node','docx/v1/documents/ExampleDoc123','docx/v1/documents/ExampleDoc123/raw_content']);
  assert.deepEqual(result,{ id:'ExampleDoc123', title:'页面标题', text:'土壤水分', locator:wiki });
  await assert.rejects(readFeishu(wiki,undefined,async () => ({ node:{ obj_type:'sheet' } })));
  await assert.rejects(readFeishu(wiki,undefined,async () => { throw new Error('Denied'); }));
  assert.ok(existsSync(path.join(notes,'plot-7.md')));
  console.log('Clab-owned indexes passed: raw inputs, source isolation, citation, CJK, offline use, atomic refresh and unbinding.');
} finally {
  rmSync(fixture,{recursive:true,force:true});
}
