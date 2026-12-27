export type RequestedSource = 'history' | 'materials' | 'papers';

export interface KnowledgeRequest {
  sources: RequestedSource[];
  selected?: import('../../shared/blocks.js').KbCitationRef[];
  sourceKinds?: string[];
  sourceLabel?: string;
  query: string;
}
export function knowledgeRequestForPicks(citations: NonNullable<KnowledgeRequest['selected']>): KnowledgeRequest {
  return { selected: citations, sources: [], query: '' };
}

const allSources: RequestedSource[] = ['history', 'materials', 'papers'];
const bindingKinds = ['zotero', 'folder', 'obsidian', 'notion', 'onenote', 'feishu', 'endnote', 'mendeley', 'citavi'];
const paperKinds = ['papers', 'paper-archive'];
const aliases: Array<{pattern: string; groups: RequestedSource[]; kinds?: string[]}> = [
  { pattern: '历史(?:会话|对话)|聊天记录|history', groups: ['history'] },
  { pattern: '论文库|文献库|paper library|my papers', groups: ['materials', 'papers'], kinds: ['zotero', 'endnote', 'mendeley', 'citavi', ...paperKinds] },
  { pattern: 'easyrag', groups: ['materials', 'papers'] },
  { pattern: 'one\\s?note(?:笔记本?)?', groups: ['materials'], kinds: ['onenote'] },
  { pattern: '飞书(?:云文档|文档)|feishu(?: docs)?|lark docs', groups: ['materials'], kinds: ['feishu'] },
  { pattern: '论文目录', groups: ['papers'], kinds: ['papers'] },
  { pattern: '文档(?:目录|库)|资料目录|document folders?', groups: ['materials'], kinds: ['folder'] },
  { pattern: '笔记库|笔记目录|obsidian(?:\\s+vault)?', groups: ['materials'], kinds: ['obsidian'] },
  ...['zotero', 'notion', 'endnote', 'mendeley', 'citavi'].map(kind => ({
    pattern: kind + '(?:\\s*(?:库|文献库|笔记库))?', groups: ['materials'] as RequestedSource[], kinds: [kind],
  })),
  { pattern: '(?:我的|我们的|本地)(?:资料库|资料)|资料库|my (?:materials|library)', groups: ['materials', 'papers'] },
  { pattern: 'onefind', groups: ['materials'] },
  { pattern: 'scansci(?:[ -]+harness)?', groups: ['papers'] },
  { pattern: '(?:本地|工作区)?知识库|knowledge\\s+base', groups: allSources },
];
const namedSource = `(?:${aliases.map(alias => alias.pattern).join('|')})`;
const separator = /\s*(?:、|和|与|及|,|，|\+|\band\b)\s*/iu;
const source = String.raw`(?:${namedSource}(?:${separator.source}${namedSource})*(?:\s*的?知识库)?)`;
const rules = aliases.map(alias => ({ ...alias, matches: new RegExp(`^(?:${alias.pattern})(?:\\s*的?知识库)?$`, 'iu') }));
const search = '(?:搜索|检索|查询|查找|查阅|查一查|查查|搜一搜|搜搜|找找|查|搜|找)(?:一下|一遍)?';
const polite = '(?:我想|请|麻烦|能不能|能否|可不可以|可以)?(?:你)?(?:帮我|给我|替我)?(?:只|仅)?';
const prefix = String.raw`^${polite}\s*`;
const byLabel = new RegExp(prefix + search + String.raw`\s*资料源\s*「(?<label>[^「」\r\n]{1,160})」\s*[:：]\s*(?<query>[\s\S]+)$`, 'iu');
const byCollectionName = new RegExp(prefix + search + String.raw`\s*(?<label>[^「」，,：:\r\n]{1,150}?(?:文献|资料库|知识库|笔记库|论文库|资料集|目录|归档))\s*[,，:：]\s*(?<query>[\s\S]+)$`, 'iu');
const naturalCommands = [
  new RegExp(prefix + String.raw`(?:用|使用)\s*EasyRAG\s*` + search + String.raw`\s*(?:我的|我们的)?\s*(?<source>${source})(?:里(?:面)?|中)?`, 'iu'),
  new RegExp(prefix + search + String.raw`\s*(?:我的|我们的)?(?<source>${source})(?:里(?:面)?|中)?`, 'iu'),
  new RegExp(prefix + String.raw`(?:在|从|到|去|用|使用)\s*(?:我的|我们的)?(?<source>${source})\s*(?:里(?:面)?|中)?\s*` + search, 'iu'),
  new RegExp(prefix + String.raw`(?:用|使用|根据|参考|结合)\s*(?:我的|我们的)?(?<source>${source})(?:的资料|的记录)?\s*[,，]?\s*(?:回答|帮我回答|核对|总结|整理|解释)`, 'iu'),
  new RegExp(String.raw`^(?:please\s+)?(?:search|query|look up in)\s+(?:my\s+|the\s+)?(?<source>${source})(?=$|[\s:：,，])(?:\s+for\b)?`, 'iu'),
];
const slashCommand = new RegExp(String.raw`^/kb(?=$|[\s:：])(?:[\s:：]+(?<source>${source}|materials|papers)(?=$|[\s:：]))?`, 'iu');
const declined = new RegExp(String.raw`(?:不要|不用|别|禁止|无需|不许|暂不|不必|不准|不需要)\s*(?:再|去|自动|主动|调用|使用|打开|${search}|用|动|访问|读取|看|碰|参考|${source})|\b(?:do not|don't|never)\s+(?:use|search|query|access)\b`, 'iu');
const aboutCommand = /^(?:[是的]?\s*(?:这个|这项|这个功能|这个命令|的功能|的用法|的命令)|[会能]不会|[会能]自动|是什么意思|有什么(?:区别|用)|有没有必要|怎么(?:用|开启|关闭)|也是一样|时[，,]|之前[，,]|\s*(?:works? how|automatically)\b)/iu;

/** A lookup is a command in the user's own message. Mere mentions, quoted
 * examples and instructions to change the feature must never start a search. */
export function explicitKnowledgeRequest(userText: string, isBound?: (label: string) => boolean): KnowledgeRequest | null {
  const text = userText.trim();
  if (!text || declined.test(text)) return null;
  const named = byLabel.exec(text)?.groups;
  if (named) {
    const sourceLabel = named.label.trim();
    const query = named.query.trim();
    if (!query || !sourceLabel || query.length > 2000) return null;
    return { sources: ['materials', 'papers'], sourceLabel, query };
  }
  const match = slashCommand.exec(text) ?? naturalCommands.map(pattern => pattern.exec(text)).find(Boolean);
  if (!match) {
    const named = byCollectionName.exec(text)?.groups;
    const label = named?.label.trim();
    const query = named?.query.trim();
    if (label && query && query.length <= 2000 && !aboutCommand.test(query) && isBound?.(label)) {
      return { sources: ['materials', 'papers'], sourceLabel: label, query };
    }
    return null;
  }
  const tail = text.slice(match[0].length);
  if (aboutCommand.test(tail.trimStart())) return null;
  // Prevent a partial product-name match from authorizing a different lookup.
  if (/[a-z0-9]$/i.test(match[0]) && /^[a-z0-9_-]/i.test(tail)) return null;
  const query = tail.replace(/^[\s:：,，]+/u, '').trim();
  if (!query || query.length > 2000) return null;
  const selection = match.groups?.source;
  if (!selection) return { sources: [...allSources], query };
  const group = selection.toLowerCase();
  if (group === 'materials' || group === 'papers') return { sources: [group], query };
  const selected = selection.split(separator).flatMap(name => rules.filter(rule => rule.matches.test(name)));
  const sources = allSources.filter(group => selected.some(alias => alias.groups.includes(group)));
  if (!selected.some(alias => alias.kinds)) return { sources, query };
  const sourceKinds = new Set<string>();
  for (const alias of selected) {
    const kinds = alias.kinds ?? [
      ...(alias.groups.includes('materials') ? bindingKinds : []),
      ...(alias.groups.includes('papers') ? paperKinds : []),
    ];
    for (const kind of kinds) sourceKinds.add(kind);
  }
  return { sources, sourceKinds: [...sourceKinds], query };
}
