import { createHash } from 'node:crypto';
import type { ResearchEvidence, ResearchSource, ResearchSourceRevision } from '../shared/research-queue.js';
import { artifactCitation, RESEARCH_CITATION_ID, type ResearchExperiment } from '../shared/research-experiment.js';

export const RESEARCH_EVIDENCE_FORMAT = [
  '实际使用已有检索工具打开来源。优先考虑论文原文、官方记录和原始数据。只把已读到的原文片段列为证据。',
  '只输出一个 JSON 对象：{"sources":[{"url":"原文的 http(s) 链接","title":"原文标题","excerpt":"简短原文摘录","finding":"摘录直接支持的发现，写清适用条件","locator":"页码、章节、表号或日期，找不到则留空"}],"gaps":"没有查到或无法确认的内容"}。',
  '最多 3 条来源。打不开的页面、搜索摘要、凭记忆写出的引文全部留在 gaps。没有可用证据时返回空 sources，并说明原因。',
].join('\n');

function line(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, limit) : '';
}

export function researchSourceUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const raw = value.trim();
  if (raw.length > 1000 || !/^https?:\/\//i.test(raw) || /[\s<>\u0000-\u001f\u007f]/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (!url.username && !url.password) return url.href;
  } catch {
    // Unparseable references are omitted from the evidence register.
  }
}

export function readResearchEvidence(packet: Record<string, unknown> | null): ResearchEvidence {
  const sources: ResearchSource[] = [];
  for (const item of Array.isArray(packet?.sources) ? packet.sources : []) {
    if (sources.length === 3) break;
    const url = researchSourceUrl(item?.url);
    const title = line(item?.title, 140);
    const excerpt = line(item?.excerpt, 480);
    const finding = line(item?.finding, 300);
    const locator = line(item?.locator, 120);
    if (url && title && excerpt && finding) sources.push({ url, title, excerpt, finding, locator });
  }
  const gaps = line(packet?.gaps, 500) || (sources.length ? '' : '检索没有返回可用的原文证据。');
  return { sources, gaps };
}

export function readResearchReview(packet: Record<string, unknown> | null) {
  return {
    assessment: line(packet?.assessment, 650),
    followUp: line(packet?.followUp, 480),
    reason: line(packet?.reason, 360),
  };
}

export function readResearchDecision(value: unknown) {
  if (!value || typeof value !== 'object') return;
  const input = value as Record<string, unknown>;
  if (!Array.isArray(input.options) || input.options.length > 3) return;
  const question = line(input.question, 150);
  const reason = line(input.reason, 240);
  const options = input.options.map(option => line(option, 90));
  if (question && reason && options.length !== 1 && options.every(Boolean) && new Set(options).size === options.length) {
    return { question, reason, options };
  }
}

export function evidenceKey(source: ResearchSource): string {
  return `${source.url.split('#', 1)[0]}\n${source.excerpt.toLowerCase()}`;
}

export function researchText(text: string): string {
  return text.replace(/[\\`*_\[\]<>~|]/g, '\\$&');
}

function sourceLink(label: string, url: string): string {
  const destination = url.replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `[${researchText(label)}](${destination})`;
}

export function renderResearchEvidence(evidence: ResearchEvidence): string {
  const lines = evidence.sources.map(source => [
    `**${sourceLink(source.title, source.url)}**${source.locator ? ` ${researchText(source.locator)}` : ''}`,
    researchText(source.finding),
    `> ${researchText(source.excerpt)}`,
  ].join('\n\n'));
  if (evidence.gaps) lines.push(`**证据缺口**　${researchText(evidence.gaps)}`);
  return ['## 检索记录', ...lines].join('\n\n');
}

export function researchSourceVersion(records: ResearchSource[]) {
  // A new paraphrase of the same text and location does not change the source version.
  const unique = new Set(records.map(record => JSON.stringify([record.url, record.excerpt, record.locator])));
  return createHash('sha256').update(JSON.stringify([...unique].sort())).digest('hex');
}

export function researchRegister(lanes: Array<{ scope: string; evidence: ResearchEvidence }>, revisions: ResearchSourceRevision[] = [],
  experiment?: ResearchExperiment) {
  const sources = new Map<string, ResearchSource & { id: string; artifact?: boolean }>();
  const packets = lanes.map(({ scope, evidence }) => ({
    scope,
    gaps: evidence.gaps,
    records: evidence.sources.map(source => {
      // 同一篇原文的不同锚点共享一个编号，各方向仍保留自己的摘录和定位。
      const key = source.url.split('#', 1)[0];
      let entry = sources.get(key);
      if (!entry) {
        entry = { ...source, id: `S${sources.size + 1}` };
        sources.set(key, entry);
      }
      return { id: entry.id, ...source };
    }),
  }));
  const latest = new Map(revisions.map(revision => [revision.sourceId, revision.records]));
  for (const source of sources.values()) {
    const replacements = latest.get(source.id);
    if (!replacements?.length) continue;
    for (const packet of packets) packet.records = packet.records.filter(record => record.id !== source.id);
    Object.assign(source, replacements[0]);
    packets.push({ scope: `更新来源 ${source.id}`, gaps: '', records: replacements.map(record => ({ id: source.id, ...record })) });
  }
  const recordsById = new Map<string, ResearchSource[]>();
  for (const packet of packets) for (const record of packet.records) {
    const records = recordsById.get(record.id) ?? [];
    records.push(record);
    recordsById.set(record.id, records);
  }
  const versions = Object.fromEntries([...recordsById].map(([id, records]) => [id, researchSourceVersion(records)]));
  for (const step of experiment?.steps ?? []) {
    const records = step.outputs.map(output => {
      const id = artifactCitation(output.id);
      const record = { id, url: '', title: output.path, excerpt: output.excerpt ?? '',
        finding: output.kind === 'table' ? '本地脚本生成的结果表。' : `本地脚本生成的配图。步骤输入 ID：${Object.keys(step.inputs).join(', ') || '无'}。数值须由关联结果表核对。`,
        locator: `${step.id}  SHA-256 ${output.version}`, artifact: true };
      versions[id] = output.version;
      sources.set(id, record);
      return record;
    });
    packets.push({ scope: `实验步骤 ${step.id}（输入 ${Object.keys(step.inputs).map(artifactCitation).join(', ') || '无'}）`, gaps: '', records });
  }
  return { sources: [...sources.values()], packets, versions };
}

export function researchReportBody(text: string): string {
  return text.replace(/^[\s\S]*?【报告正文】\s*/, '').trim();
}

export function renderResearchReport(text: string, sources: ReturnType<typeof researchRegister>['sources']): string {
  const byId = new Map(sources.map(source => [source.id, source]));
  const used = new Set<string>();
  const report = researchReportBody(text);
  const body = report.replace(new RegExp(`\\[\\[(${RESEARCH_CITATION_ID})\\]\\]`, 'gi'), (_match, rawId: string) => {
    const id = rawId.toUpperCase();
    const source = byId.get(id);
    if (!source) return '（引用未找到）';
    used.add(id);
    return source.artifact ? `**${researchText(id)}**` : sourceLink(id, source.url);
  });
  const links = sources.filter(s => !used.size || used.has(s.id)).map(s =>
    s.artifact ? `- **${researchText(s.id)}**：${researchText(s.title)}，${researchText(s.locator)}` : `- ${sourceLink(`${s.id} ${s.title}`, s.url)}`
  );
  return [
    body || '本轮未生成综合报告。',
    used.size ? '## 报告来源' : '## 本轮检索材料\n\n报告未标注可解析的逐条引用。',
    links.join('\n'),
  ].join('\n\n');
}
