import { v4 as uuidv4 } from 'uuid';

// Keep the existing storage format. Only the prompt text may enter the composer.
const key = 'customAgents';

export interface PromptTemplate {
  id?: string;
  name: string;
  systemPrompt: string;
}

export function exampleTemplates(en: boolean): PromptTemplate[] {
  return en ? [
    { name: 'Academic editing', systemPrompt: 'Polish the following academic passage. Preserve the meaning, terminology, data and citations. Give the revision first, then flag any points that need my confirmation.\n' },
    { name: 'Code review', systemPrompt: 'Review the following changes for bugs, security risks and missing tests. Order findings by severity and include locations, impact and suggested fixes.\n' },
    { name: 'Read a paper', systemPrompt: 'Summarize the research question, methods, evidence, findings and limitations of this paper. Cite page or section numbers for key claims and flag missing information.\n' },
    { name: 'Weekly report', systemPrompt: 'Turn these notes into a short weekly report covering outcomes, blockers and next steps. Keep the figures from my notes and flag anything that needs confirmation.\n' },
  ] : [
    { name: '学术论文润色', systemPrompt: '请润色下面的论文段落，保留原意、术语、数据和引用编号。先给出修改稿，再列出需要我确认的地方。\n' },
    { name: '代码安全审查', systemPrompt: '请审查以下代码改动，关注潜在缺陷、安全风险和遗漏的测试。按严重程度列出问题，标明位置、影响和修复建议。\n' },
    { name: '文献结构化阅读', systemPrompt: '请梳理这篇文献的研究问题、方法、证据、结论和局限。关键结论请标注原文页码或章节，缺少依据的地方请注明。\n' },
    { name: '周报生成', systemPrompt: '请把以下记录整理成一份简短的周报，分为本周成果、遇到的问题和下周计划。保留原始数据，标出需要确认的信息。\n' },
  ];
}

export function readPromptTemplates(): PromptTemplate[] {
  const rows = JSON.parse(localStorage.getItem(key) ?? '[]');
  if (!Array.isArray(rows) || !rows.every(row => typeof row?.id === 'string' && row.id &&
      typeof row.name === 'string' && typeof row.systemPrompt === 'string')) {
    throw new Error('Invalid prompt templates');
  }
  return rows;
}

export function savePromptTemplate({ id, name, systemPrompt }: PromptTemplate) {
  const rows = readPromptTemplates();
  const updatedAt = new Date();
  const fields = { name: name.trim(), systemPrompt, updatedAt };
  if (id) {
    const row = rows.find(item => item.id === id);
    if (!row) throw new Error('Template no longer exists');
    Object.assign(row, fields);
  } else {
    rows.unshift({ id: uuidv4(), ...fields });
  }
  localStorage.setItem(key, JSON.stringify(rows));
  return rows;
}

export function deletePromptTemplate(id: string) {
  const rows = readPromptTemplates().filter(item => item.id !== id);
  localStorage.setItem(key, JSON.stringify(rows));
  return rows;
}
