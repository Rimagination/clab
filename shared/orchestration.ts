// 每组首项是默认方式。保存时仍使用具体方式，旧群与定时任务不需要重写。
export const GROUP_MODE_CHOICES = [
  ['dispatch', 'discussion', 'debate', 'leader', 'supervisor', 'relay', 'ai-cross'],
  ['broadcast'],
  ['review', 'blind-review'],
  ['research'],
] as const;

export const ORCHESTRATION_MODES = GROUP_MODE_CHOICES.flat();
export type OrchestrationMode = typeof ORCHESTRATION_MODES[number];
export type GroupMode = typeof GROUP_MODE_CHOICES[number][0];

export function groupModeChoices(mode: OrchestrationMode) {
  return GROUP_MODE_CHOICES.find(choices => choices.some(value => value === mode)) ?? GROUP_MODE_CHOICES[0];
}

export function isGroupReviewMode(mode: OrchestrationMode): mode is 'blind-review' | 'review' {
  return mode === 'blind-review' || mode === 'review';
}

// Research has its own task queue and cannot be launched as an ordinary team task.
export function isOrdinaryGroupMode(mode: OrchestrationMode) {
  return mode !== 'research' && mode !== 'ai-cross' && !isGroupReviewMode(mode);
}

export function usesGroupModelDefaults(mode: OrchestrationMode) {
  return mode === 'research' || isOrdinaryGroupMode(mode);
}

export const GROUP_REVIEW_DIMENSIONS = ['review-facts', 'review-structure', 'review-language'] as const;
export type GroupReviewPhase = 'blind-review' | typeof GROUP_REVIEW_DIMENSIONS[number];

export function isGroupReviewPhase(phase: string): phase is GroupReviewPhase {
  return phase === 'blind-review' || GROUP_REVIEW_DIMENSIONS.some(dimension => dimension === phase);
}

export function isOrchestrationMode(value: unknown): value is OrchestrationMode {
  return ORCHESTRATION_MODES.some(mode => mode === value);
}

/** 兼容旧群、旧客户端和定时任务保存的「单人优先」。本轮 @ 点名单独处理。 */
export function parseOrchestrationMode(value: unknown): OrchestrationMode | undefined {
  if (value === 'mention') return 'dispatch';
  return isOrchestrationMode(value) ? value : undefined;
}
