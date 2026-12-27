/** Native effort values are wire data. Localized labels are never sent to the agent. */
export const effortValues = {
  codex: ['low', 'medium', 'high', 'xhigh'],
  workbuddy: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  qoder: ['auto', 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
  opencode: ['low', 'medium', 'high'],
  deveco: ['low', 'medium', 'high'],
  'grok-build': ['low', 'medium', 'high'],
} as const;

export function nativeEffort<K extends keyof typeof effortValues>(agent: K, value?: string): typeof effortValues[K][number] | undefined {
  return effortValues[agent].find(item => item === value) as typeof effortValues[K][number] | undefined;
}

type Dialect = 'openai' | 'anthropic' | 'gemini';

// Send no extra request fields until the user explicitly chooses a level.
function httpValues(dialect: Dialect, model: string): readonly string[] {
  if (/(?:^|[-_/])non-reasoning(?:$|[-_])|^(?:gpt-4(?:o|[.\-])|claude-3[-.]|gemini-[12]\.)/i.test(model)) return [];
  if (dialect === 'gemini' && /^gemini-3-pro/i.test(model)) return ['low', 'high'];
  return ['low', 'medium', 'high'];
}

export function httpReasoning(dialect: Dialect, model: string) {
  const levels = httpValues(dialect, model).map(value => ({ value, label: effortLabel(value, value) }));
  return levels.length ? { reasoning: { levels } } : { supportsReasoning: false };
}

export function httpEffortFields(dialect: Dialect, model: string, effort?: string) {
  if (!effort || !httpValues(dialect, model).includes(effort)) return {};
  switch (dialect) {
    case 'openai': return { reasoning_effort: effort };
    case 'anthropic': return { output_config: { effort } };
    case 'gemini': return { generationConfig: { thinkingConfig: { thinkingLevel: effort.toUpperCase() } } };
  }
}

const labels: Record<string, [string, string]> = {
  auto: ['自动', 'Auto'], off: ['关闭', 'Off'], none: ['无', 'None'], minimal: ['最小', 'Minimal'],
  low: ['低', 'Low'], medium: ['中', 'Medium'], high: ['高', 'High'], xhigh: ['极高', 'Extra high'],
  max: ['最大', 'Max'], ultra: ['极限', 'Ultra'], persistent: ['持续', 'Persistent'],
};

export function effortLabel(value: string, fallback: string, english = false): string {
  return labels[value]?.[english ? 1 : 0] ?? (fallback || value);
}
