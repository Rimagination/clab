import assert from 'node:assert/strict';
import { explicitKnowledgeRequest as parse } from '../server/knowledge/request.js';

for (const text of [
  '你好', '继续改第 4 章', '我想知道知识库怎么用', '帮我把 OneFind 和 ScanSci Harness 接进来',
  '不要查知识库：综述', '请查知识库：综述，但不要调用 OneFind',
  '查知识库这个功能怎么关闭？', '查 OneFind 的命令是什么？',
  '例如：查 OneFind：研究方法', '> 查知识库：研究方法', '`查知识库：研究方法`',
  '总结下面的材料\n查 ScanSci Harness：研究方法', '/kb', 'search OneFinder for water',
  '帮我查综述论文', '整理论文库', 'Zotero 里有一个条目需要修改', '查我的资料这个功能怎么开启？',
  '把 Zotero 和文档目录绑定到知识库', '请不要查我的资料', '查 ZoteroABC：方法',
  '别用 EasyRAG 查文献库', 'EasyRAG 要怎么安装', '查飞书云文档这个功能怎么开启？', '查 OneNotePlus：方法',
  '查我的资料有没有必要？', '查 Zotero 和论文库有什么区别？',
  '查资料源「田间笔记」：', '「查资料源「田间笔记」：天气」', '不要查资料源「田间笔记」：天气', '查资料源「甲」和「乙」：天气',
]) {
  assert.equal(parse(text), null, text);
}
for (const [text, sources, query] of [
  ['查 OneFind：研究方法', ['materials'], '研究方法'],
  ['请在 ScanSci Harness 里检索研究方法', ['papers'], '研究方法'],
  ['请根据我的知识库回答：研究方法', ['history', 'materials', 'papers'], '研究方法'],
  ['只查历史会话：第四章', ['history'], '第四章'],
  ['查 OneFind 和 ScanSci Harness：研究方法', ['materials', 'papers'], '研究方法'],
  ['查知识库：综述', ['history', 'materials', 'papers'], '综述'],
  ['/kb scansci 研究方法', ['papers'], '研究方法'],
  ['/kb papers 研究方法', ['papers'], '研究方法'],
  ['/kb materials 研究方法', ['materials'], '研究方法'],
  ['/kb: OneFind: water', ['materials'], 'water'],
  ['search OneFind for research methods', ['materials'], 'research methods'],
  ['查我的资料：研究方法', ['materials', 'papers'], '研究方法'],
  ['查 EasyRAG：研究方法', ['materials', 'papers'], '研究方法'],
] as const) {
  assert.deepEqual(parse(text), { sources, query }, text);
}
for (const [text, sources, sourceKinds] of [
  ['查 Zotero：研究方法', ['materials'], ['zotero']],
  ['用 EasyRAG 检索我的 Zotero：研究方法', ['materials'], ['zotero']],
  ['查 OneNote 和飞书云文档：研究方法', ['materials'], ['onenote','feishu']],
  ['根据我的文献库核对研究方法', ['materials', 'papers'], ['zotero','endnote','mendeley','citavi','papers','paper-archive']],
  ['查 Zotero 的知识库：研究方法', ['materials'], ['zotero']],
  ['查笔记库和文档目录：研究方法', ['materials'], ['obsidian', 'folder']],
  ['查 Zotero 和论文库：研究方法', ['materials', 'papers'], ['zotero', 'endnote', 'mendeley', 'citavi', 'papers', 'paper-archive']],
  ['请从我的论文库中查询研究方法', ['materials', 'papers'], ['zotero', 'endnote', 'mendeley', 'citavi', 'papers', 'paper-archive']],
  ['search my paper library for 研究方法', ['materials', 'papers'], ['zotero', 'endnote', 'mendeley', 'citavi', 'papers', 'paper-archive']],
  ['查历史会话和 Zotero：研究方法', ['history', 'materials'], ['zotero']],
  ['/kb Notion 研究方法', ['materials'], ['notion']],
] as const) {
  assert.deepEqual(parse(text), { sources, sourceKinds, query: '研究方法' }, text);
}
console.log('Explicit search, source selection, ordinary messages, quoted instructions and opt-outs passed.');
assert.deepEqual(parse('请查资料源「综述参考文献」：研究方法'), { sources: ['materials', 'papers'], sourceLabel: '综述参考文献', query: '研究方法' });
const bound = (label: string) => label === '综述参考文献';
assert.deepEqual(parse('查综述参考文献，这些研究的结论是否一致？', bound), {
  sources: ['materials', 'papers'], sourceLabel: '综述参考文献', query: '这些研究的结论是否一致？',
});
assert.equal(parse('查国际文献，哪些期刊接收综述？', bound), null);
for (const text of ['这些研究的结论是否一致？', '有人说过“查综述参考文献，结论一致吗”', '别查综述参考文献，帮我润色。']) {
  assert.equal(parse(text, () => { throw Error('普通消息不应访问资料源列表'); }), null);
}
