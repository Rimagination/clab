import { createHash } from 'node:crypto';
import type { ResearchEvidence, ResearchSource, ResearchSourceRevision } from '../shared/research-queue.js';
import { artifactCitation, RESEARCH_CITATION_ID, type ResearchExperiment } from '../shared/research-experiment.js';

export const RESEARCH_DRAFT_PREFIX = '> 报告草稿（待验收）\n\n';
export const RESEARCH_EVIDENCE_FORMAT = [
  '实际使用已有检索工具打开来源。优先考虑论文原文、官方记录和原始数据。只把已读到的原文片段列为证据。',
  '只输出一个 JSON 对象：{"sources":[{"url":"原文的 http(s) 链接","title":"原文标题","excerpt":"简短原文摘录","finding":"摘录直接支持的发现，写清适用条件","locator":"页码、章节、表号或日期，找不到则留空","documentId":"原作 DOI 或标准号","datasetId":"原始数据集或队列标识","relation":"original/reprint/reanalysis/correction/retracted 之一"}],"gaps":"没有查到或无法确认的内容"}。',
  '同一文献不同表或不同结论分条记录。保留否定、单位、分母、反例和适用范围。身份或关系不明就省略对应字段，不能猜测。优先返回最关键的原文，每次至多 8 条，每条不超过 2400 字，总计不超过 9000 字。打不开的页面、搜索摘要、凭记忆写出的引文全部留在 gaps。没有可用证据时返回空 sources，并说明原因。',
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
  const omitted = new Set<string>();
  let used = 0;
  for (const item of Array.isArray(packet?.sources) ? packet.sources : []) {
    if (sources.length === 8) { omitted.add('仍有超出本次容量的记录，需另行取回。'); break; }
    const url = researchSourceUrl(item?.url);
    const title = line(item?.title, 180);
    const raw = typeof item?.excerpt === 'string' ? item.excerpt.trim() : '';
    const finding = typeof item?.finding === 'string' ? item.finding.trim() : '';
    const locator = line(item?.locator, 240);
    if (!url || !title || !raw || !finding) continue;
    if (raw.length > 2400 || used + raw.length > 9000 || finding.length > 800 || item.truncated === true ||
        line(item.locator, 241).length > 240) {
      omitted.add('有摘录或定位不完整、过长，未用作证据。请按原文位置分段补取，保留限定条件。');
      continue;
    }
    used += raw.length;
    const identifier = (value: unknown) => {
      const id = line(value, 161);
      return id.length <= 160 && !/^(?:n\/a|unknown|null|无|未知|不详|不明|未提供|-)$/i.test(id) ? id : '';
    };
    const documentId = identifier(item.documentId).replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '');
    const datasetId = identifier(item.datasetId);
    const relation = ['original','reprint','reanalysis','correction','retracted'].includes(item.relation) ? item.relation : undefined;
    sources.push({ url, title, excerpt: raw, finding, locator,
      ...(documentId && { documentId }), ...(datasetId && { datasetId }), ...(relation && { relation }) });
  }
  const gaps = [line(packet?.gaps, 800), ...omitted].filter(Boolean).join(' ') ||
    (sources.length ? '' : '检索没有返回可用的原文证据。');
  return { sources, gaps, ...(omitted.size && { incomplete: true }) };
}

export function readResearchReview(packet: Record<string, unknown> | null) {
  const summary = line(packet?.summary, 301);
  const nextStep = line(packet?.nextStep, 241);
  return {
    assessment: line(packet?.assessment, 650),
    ...(summary && summary.length <= 300 ? { summary } : {}),
    ...(nextStep && nextStep.length <= 240 ? { nextStep } : {}),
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
  const unique = new Set(records.map(record => JSON.stringify([record.url, record.excerpt, record.locator,
    ...([record.documentId, record.datasetId, record.relation].some(Boolean) ? [record.documentId, record.datasetId, record.relation, !!record.supplied] : [])])));
  return createHash('sha256').update(JSON.stringify([...unique].sort())).digest('hex');
}

export function researchRegister(lanes: Array<{ scope: string; evidence: ResearchEvidence }>, revisions: ResearchSourceRevision[] = [],
  experiment?: ResearchExperiment) {
  const sources = new Map<string, ResearchSource & { id: string; artifact?: boolean; fragments?: (ResearchSource & { id: string })[] }>();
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
  // Replay locator allocation in revision order so insertion, removal or
  // reordering can never reassign an old reference to a different table.
  const locations = new Map<string, Map<string, number>>();
  function location(id: string, record: ResearchSource) {
    const key = record.locator.trim() || record.url.split('#')[1];
    if (!key) return;
    const slots = locations.get(id) ?? new Map<string, number>();
    if (!slots.has(key)) slots.set(key, slots.size + 1);
    locations.set(id, slots);
    return id + '.' + slots.get(key);
  }
  for (const packet of packets) for (const record of packet.records) location(record.id, record);
  for (const revision of revisions) for (const record of revision.records) location(revision.sourceId, record);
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
  const byId = new Map([...sources.values()].map(s => [s.id, s]));
  const identities = new Map<string, Set<string>>();
  const keys = (record: ResearchSource) => [
    record.documentId && 'doc:' + record.documentId.toLowerCase(),
    record.datasetId && 'data:' + record.datasetId.toLowerCase(),
    'text:' + record.excerpt.replace(/\s+/g, ' ').toLowerCase(),
  ].filter((key): key is string => !!key);
  for (const [id, records] of recordsById) for (const record of records) {
    for (const key of keys(record)) {
      if (!identities.has(key)) identities.set(key, new Set());
      identities.get(key)!.add(id);
    }
  }
  for (const [id, records] of recordsById) {
    const source = byId.get(id)!;
    const fragments = new Map<string, ResearchSource[]>();
    for (const record of records) {
      const overlap = new Set(keys(record).flatMap(key => [...identities.get(key)!]));
      overlap.delete(id);
      if (overlap.size) record.overlap = [...overlap];
      const ref = location(id, record);
      if (!ref) continue;
      record.ref = ref;
      if (!fragments.has(ref)) fragments.set(ref, []);
      fragments.get(ref)!.push(record);
    }
    for (const [ref, group] of fragments) {
      versions[ref] = records.some(r => r.relation === 'retracted') ? versions[id] : researchSourceVersion(group);
      (source.fragments ??= []).push({ ...group[0], id: ref });
    }
  }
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

// A source ID alone does not identify the excerpt, position, finding
// or sub-question it supported. Deduplicate only identical records.
export function researchPackets(register: ReturnType<typeof researchRegister>) {
  const seen = new Map<string, string>();
  return register.packets.map(({ scope, gaps, records }, i) => {
    const repeated = new Set<string>();
    const unique = records.flatMap(record => {
      const { url, ...rest } = record;
      const key = JSON.stringify([record.id, url, record.title, record.locator, record.excerpt, record.finding, record.documentId, record.datasetId, record.relation]);
      const prior = seen.get(key);
      if (prior) { repeated.add(prior); return []; }
      seen.set(key, record.id + '（检索记录 ' + (i+1) + '）');
      return [{ ...rest, host: url ? new URL(url).hostname : undefined }];
    });
    return { scope, gaps, records: unique, sameRecords: repeated.size ? [...repeated] : undefined };
  });
}

export function researchReportBody(text: string): string {
  return text.replace(/^[\s\S]*?【报告正文】\s*/, '').trim();
}

export function renderResearchReport(text: string, sources: ReturnType<typeof researchRegister>['sources'], inline = false): string {
  const byId = new Map(sources.map(source => [source.id, source]));
  for (const source of sources) for (const fragment of source.fragments ?? []) byId.set(fragment.id, fragment);
  const used = new Set<string>();
  const report = researchReportBody(text);
  const body = report.replace(new RegExp(`\\[\\[(${RESEARCH_CITATION_ID})\\]\\]`, 'gi'), (_match, rawId: string) => {
    const id = rawId.toUpperCase();
    const source = byId.get(id);
    if (!source) return '（引用未找到）';
    used.add(id.split('.')[0]);
    if (source.supplied) return '**' + id + '（群聊更正）**';
    return source.artifact ? `**${researchText(id)}**` : sourceLink(source.ref && source.locator ? id + ' ' + source.locator : id, source.url);
  });
  if (inline) return body;
  const links = sources.filter(s => !used.size || used.has(s.id)).map(s =>
    s.artifact ? `- **${researchText(s.id)}**：${researchText(s.title)}，${researchText(s.locator)}` : `- ${sourceLink(`${s.id} ${s.title}`, s.url)}`
  );
  return [
    body || '本轮未生成综合报告。',
    used.size ? '## 报告来源' : '## 本轮检索材料\n\n报告未标注可解析的逐条引用。',
    links.join('\n'),
  ].join('\n\n');
}
