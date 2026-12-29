import { fieldOf } from '../context-policy.js';

// Only suppress an unambiguous, self-contained assignment. Never remove
// a paragraph, a question, an example, or an independent second rule.
export function assignment(text: string) {
  const value = text.trim().replace(/^(?:[-*+]\s+|(?:更正|纠正|correction)[，,:：]\s*)/i, '').replace(/[。.]$/, '');
  if (!value || value.length > 144 || /[，,。；;！!？?\n\x60]|例如|假设|建议|是否|考虑|比如|\b(if|example|maybe)\b/i.test(value)) return;
  if (!/(?:改为|改成|调整为|改用|设置为|设为|定为|采用|格式为|语言为|[=:：])\s*\S/.test(value)) return;
  return fieldOf(value);
}

export function assignedFields(text: string) {
  const fields = new Set<string>();
  let fence = '';
  for (const line of text.split('\n')) {
    const marker = line.trim().match(/^(?:\x60{3}|~~~)/)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker === fence) fence = '';
      continue;
    }
    if (fence || /^\s*>/.test(line)) continue;
    const field = assignment(line);
    if (field) fields.add(field);
  }
  return fields;
}

// Link a first release only to a dated milestone still visible in the current
// project note. A baseline, an example, or simply the earliest date is not proof.
export function releaseMilestones(text: string) {
  const headings = new Set<string>();
  const first = new Set<string>();
  let fence = '';
  let ambiguous = false;
  for (const line of text.split('\n')) {
    const marker = line.trim().match(/^(?:\x60{3}|~~~)/)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker === fence) fence = '';
      continue;
    }
    if (fence || /^\s*>|^(?: {4}|\t)/.test(line)) continue;
    const value = line.trim().replace(/^#{1,6}\s+|^[-*+]\s+/, '');
    const initial = /首批|第一批|第\s*1\s*批|初始目标|最初目标|\b(?:first batch|initial target)\b/i.test(value);
    const dated = /(?:^|[\s:：至为到])v?(\d{1,6}\.\d{1,6}\.\d{1,6})\s*[（(](\d{4}-\d\d-\d\d)[）)]/i.exec(value);
    if (initial && (!dated || /[?？]|取消|示例|例如|假设|可能|作废|错误|并非|不是|不再|撤回|更正|未确定|拟定|计划|\b(?:not|example|obsolete|cancelled)\b/i.test(value) ||
        (value.match(/\d+\.\d+\.\d+/g) ?? []).length > 1)) {
      ambiguous = true;
      continue;
    }
    if (!dated) continue;
    const id = dated[1] + ' (' + dated[2] + ')';
    if (initial) first.add(id);
    if (/^#{1,6}\s+/.test(line) && dated[0] === value) headings.add(id);
  }
  return { headings, first: first.size === 1 ? [...first][0] : undefined, ambiguous: ambiguous || first.size > 1 };
}

export function scopeCore(global: string, project: string) {
  if (!project || /(?:^|\n)\s*(?:\x60{3}|~~~)/.test(global)) return global;
  const fields = assignedFields(project);
  if (!fields.size) return global;
  return global.split('\n').filter(line => !fields.has(assignment(line) ?? '')).join('\n');
}
