export const strategies = {
  solo: '单 Agent', same: '同厂商协作', cross: '跨厂商协作', review: '跨厂商协作与独立验收',
} as const;
export type Strategy = keyof typeof strategies;
export const dimensions = ['完成度', '成果质量', '正确性', '可复现性'] as const;
export interface LabTask { title: string; task: string; material: string; rubric: string }
export interface LabAgent { id: string; name: string; model: string; vendor?: string; isolated: boolean; ready: boolean }
export function researchCriteria(rubric: string) {
  const items = rubric.trim().split(/(?=[①-⑳])/u);
  return items.length > 1 && items.length <= 20 && items.every((s, i) => s.charCodeAt(0) === 0x2460 + i)
    ? items.map(s => s.trim()) : [];
}
export const checkLabels = { pass: '通过', fail: '未通过', unknown: '无法判定' } as const;
export interface LabStats {
  checks?: (keyof typeof checkLabels)[];
  critical?: boolean;
  strategy: Strategy; elapsedMs: number; tokens: number | null; usd: number | null; calls: number;
  models: string[]; checked: boolean; accepted?: boolean; reviewReason?: string;
  marks?: number[]; score?: number; interventions: number;
}
export interface LabCell {
  id: string; state: 'waiting' | 'running' | 'done' | 'failed' | 'stopped';
  answer?: string; error?: string; stats?: LabStats;
}
export interface LabView {
  id: string; created: number; task: LabTask; state: 'running' | 'grading' | 'graded' | 'stopped';
  profiles?: LabAgent[]; limits: { calls: number; usd: number | null; tokens: number | null };
  cells: LabCell[]; templateName?: string;
}
export interface LabHome {
  agents: LabAgent[]; limits: LabView['limits'];
  history: { id: string; title: string; state: LabView['state']; created: number }[];
}
export const capabilities = ['chat','code','tools','write','search','image'] as const;
export type FunctionRole = { title: string; duty: string; capability: typeof capabilities[number]; after?: number };
export interface Blueprint {
  name: string; roles: FunctionRole[]; steps: string[]; tools: string[]; deliverable: string;
  acceptance: string; calls: number; review: boolean; notes: string;
}
export interface BlueprintVersion {
  id: string; family: string; version: number; spec: Blueprint; builtIn?: boolean;
  results?: { runs: number; avg: number };
}
export const featuredBlueprintIds = ['question','review-writing','perspective','paper'];
/** Only the featured built-ins can fall back to a draft when no reviewer is available. */
export function blueprintReviewPolicy(version?: BlueprintVersion) {
  if (!version?.spec.review) return 'optional';
  return version.builtIn && featuredBlueprintIds.includes(version.id) ? 'draft' : 'required';
}
export type BlueprintReviewPolicy = ReturnType<typeof blueprintReviewPolicy>;
export interface Assignment {
  role: string; agent?: string; name?: string; suggested?: string; tools: string[];
}
export interface BlueprintHome {
  /** 保存的群协调人、当前预览的协调人及其实际绑定的 Agent。 */
  coordinator: string;
  previewCoordinator: string;
  coordinatorAgent?: string;
  memberNames: { id: string; name: string }[];
  reviewers: { id: string; name: string }[];
  versions: BlueprintVersion[]; active?: string; previous?: string;
  previews: Record<string, Assignment[]>; members: string[];
  options: { id: string; name: string; capabilities: string[] }[];
  picks?: string[];
}

