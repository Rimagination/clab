export interface SkillInstall {
  name: string;
  agentId: string;
  token: string;
  path: string;
  linked: boolean;
  version: string;
  hash: string;
  protected?: string;
  dependents: string[];
  canProvide: boolean;
}

export interface SkillAction {
  target: string;
  source?: string;
}

export interface SkillChange {
  target: string;
  error?: string;
  undo?: string;
  backup?: string;
}

export interface UpstreamSkill {
  name: string;
  repo: string;
  current: string;
  latest: string;
  error?: string;
  agents: string[];
}

/** 只比较正式数字版本。没有可信顺序的内容差异只允许手动选择。 */
export function compareSkillVersions(a: string, b: string): number | undefined {
  const valid = /^v?\d{1,9}(?:\.\d{1,9}){0,3}$/i;
  if (!valid.test(a) || !valid.test(b)) return;
  const left = a.replace(/^v/i, '').split('.').map(Number);
  const right = b.replace(/^v/i, '').split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

export function versionChoices(installs: SkillInstall[], target: SkillInstall) {
  const others = installs.filter(s => s.name === target.name && s.canProvide && s.hash !== target.hash &&
    (compareSkillVersions(s.version, target.version) ?? 0) >= 0);
  const newer = others.filter(s => (compareSkillVersions(s.version, target.version) ?? 0) > 0);
  const best = newer.find(s => others.every(o => o.hash === s.hash ||
    (compareSkillVersions(s.version, o.version) ?? 0) > 0));
  return { others, best };
}
