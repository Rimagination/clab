import type { ResearchProgress, ResearchAssignment } from '../shared/research-queue.js';

type Options = {
  members: string[];
  searchers: string[];
  remaining: number;
  mayAsk: boolean;
  canAnswer: boolean;
  canRead: boolean;
  previous: boolean;
};

/** The model chooses an action, never an executable command or a new permission. */
export function researchDirectionPrompt(options: Options) {
  return [
    '你负责本次研究。根据用户真正需要的交付、现有证据、分歧和代价自主判断下一步。没有必经阶段、固定角色数或轮数。材料充足即可交付。每次可以取消过时的研究方向或并行追查多个独立问题。不要重复检索、投票或为用完额度而分工。',
    '核对样本是否独立、撤稿勘误、单位、适用范围、可能推翻判断的反证。overlap 是共用材料的线索，转载和同一队列的再分析不构成独立验证。涉及更正要追踪派生结果、图表、摘要、方向反转和仍成立的部分。不能虚报执行结果。',
    '只输出一个 JSON 对象。action 选择下列最适合的一个行动。用 reason 简述这一步能解决什么问题，assessment 记录支持和反证，summary 写给用户的阶段发现，nextStep 给一条确实有价值、可执行的深入建议。不要编造进度、费用或额度。',
    options.canAnswer && 'answer：用 answer 字段直接给出简洁答复，必须在断言处用 [[S1.2]] 或 [[S1]] 引用已取得的原文。优先用 ref 精确定位。适合证据充分的短答。需完整报告、独立验收或复杂修订时选 report。',
    'report：直接交付完整研究报告。可用 reportBy 和 checkBy 选择撰写与独立复核成员。用户指定的角色优先。撰写与复核通常各需一次调用。',
    'investigate：用 assignments 数组给出这一轮实际需要的工作，每项 {"agentId":"允许的成员 ID","subtask":"可单独执行的问题","acceptance":"要核对的原文、数据或反证","independent":false}。允许自己继续查。仅需要不受前文影响的独立查证时设 independent 为 true，此时任务不得泄露先前结论。一次给同一人一项。',
    options.mayAsk && 'ask：只有关键取舍或材料必须由用户提供时，给 decision 对象 {"question":"具体问题","reason":"影响什么","options":["方案一","方案二"]}。允许空选项自由答复。不要问已经回答过的问题或申请权限。',
    'pause：无法可靠推进时交付已有发现和具体缺口，说明继续时最值得核实的内容。没有读到原文就明确说不知道。',
    options.previous && 'inspect：需要重新阅读前次研究时选择此项，并设置 reusePrevious:true。会交给你原文、引用编号和旧稿。若在接续前一研究，可加 reusePrevious:true 复用前次原文及计算快照。独立新问题不复用。旧报告是待核对的背景，不当作原文。用户改变范围时重新判定适用性。',
    'revise：用户在本轮文字中给出明确勘误，而且你已拿到前次报告和定位时，用 corrections 数组逐项写 {"ref":"S1.2","excerpt":"逐字复制本轮用户的完整更正，保留条件、数值和单位","finding":"适用范围与影响"}。只更正能唯一定位的原文。若来自附件、网址、需要改变方法或无法精确定位，另行查证并生成带依据的新报告。',
    options.canRead && '你可以自己直接读原文并在上述同一对象中附 sources 与 gaps。按出现顺序给新文档编号，已有编号保持不变。同一网址不同锚点共享主编号。无需为简单问题另派人。',
    '可选成员与可取证成员按下列 JSON 为准，剩余调用数含后续撰写和核对，但不包含你本次输出。' +
      JSON.stringify({ members: options.members, searchers: options.searchers, remaining: options.remaining }),
  ].filter(Boolean).join('\n');
}

export function readDirections(packet: Record<string, unknown>, allowed: string[]): ResearchAssignment[] {
  const list = Array.isArray(packet.assignments) ? packet.assignments : [];
  const seen = new Set<string>();
  const assignments: ResearchAssignment[] = [];
  for (const item of list.slice(0, 32)) {
    if (!allowed.includes(item?.agentId) || seen.has(item.agentId) || typeof item.subtask !== 'string') continue;
    const subtask = item.subtask.trim();
    if (!subtask || subtask.length > 600) continue;
    seen.add(item.agentId);
    assignments.push({ agentId: item.agentId, subtask, independent: item.independent === true,
      acceptance: typeof item.acceptance === 'string' ? item.acceptance.trim().slice(0, 600) : undefined });
  }
  return assignments;
}

export function recordDirection(progress: ResearchProgress, action: string, reason: string) {
  progress.dispatch = [...(progress.dispatch ?? []), { action, reason, through: progress.lanes.length }].slice(-40);
}

/** A user-supplied erratum creates a branch. Never edit the original study,
 * accept invented text, or redirect an ambiguous citation to just one row. */
export function correctedRecords(value: unknown, userText: string,
  register: ReturnType<typeof import('./research-evidence.js').researchRegister>) {
  if (!Array.isArray(value) || !value.length || value.length > 16) return;
  const records = register.packets.flatMap(p => p.records);
  const edits = new Map<string, { excerpt: string; finding: string }>();
  const documents = new Set<string>();
  for (const entry of value) {
    const ref = entry?.ref;
    if (typeof ref !== 'string' || !/^S\d+(?:\.\d+)?$/.test(ref) || edits.has(ref)) return;
    const matching = records.filter(r => (r.ref ?? r.id) === ref);
    if (!matching.length || new Set(matching.map(r => r.excerpt)).size !== 1) return;
    const excerpt = typeof entry.excerpt === 'string' ? entry.excerpt.trim() : '';
    const finding = typeof entry.finding === 'string' ? entry.finding.trim() : '';
    if (excerpt.length < 2 || excerpt.length > 2400 || !userText.includes(excerpt) || !finding || finding.length > 800) return;
    edits.set(ref, { excerpt, finding });
    documents.add(matching[0].id);
  }
  return [...documents].map(sourceId => ({
    sourceId, records: records.filter(r => r.id === sourceId).map(({ id, ref, overlap, ...source }) => {
      const edit = edits.get(ref ?? id);
      return edit ? { ...source, ...edit, relation: 'correction' as const, supplied: true } : source;
    }),
  }));
}
