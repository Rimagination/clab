export const REMINDER_EXAMPLE_ZH = '明天上午九点提醒我准备会议材料';

export type PersonalKind = 'watch' | 'reminder' | 'todo';
export type PersonalRepeat = 'once' | 'daily' | 'weekdays' | 'weekly';
export interface PersonalItem {
  owner?: string;
  id: number;
  version: number;
  kind: PersonalKind;
  title: string;
  target?: string;
  due?: number;
  repeat: PersonalRepeat;
  paused: boolean;
  state: 'waiting' | 'working' | 'approval' | 'question' | 'suspended' | 'overdue' | 'ready' | 'blocked' | 'done';
  summary?: string;
}
export type PersonalAction =
  | { action: 'add'; kind: PersonalKind; title?: string; target?: string; due?: number; repeat?: PersonalRepeat }
  | { action: 'pause' | 'resume' | 'cancel' | 'done' | 'move'; id: number; version: number; due?: number };
export interface PersonalSnapshot {
  items: PersonalItem[];
  recent: PersonalItem[];
}

export interface LearnedPattern {
  id: string;
  origin?: 'review';
  localOnly?: boolean;
  kind: 'correction' | 'habit' | 'work' | 'sequence';
  label: string;
  count: number;
  sources: { sessionId: string; messageId: string; agentId: string; title: string; at?: number; libraryKey?: string }[];
}

// A discussion quotes an inference. It must never become evidence for that inference.
const discussionStart = {
  zh: { pattern: '我想和你核对这条判断', offer: '我想先聊聊这个建议' },
  en: { pattern: 'Let’s check this inference', offer: 'Let’s discuss this suggestion' },
};
export function isLearningDiscussion(text: string) {
  return Object.values(discussionStart).some(start => text.includes(start.pattern) || text.includes(start.offer));
}

export function discussionDraft(item: LearnedPattern, en: boolean, offer?: string) {
  const context = item.origin
    ? (en ? `daily review of ${item.count} turns` : `每日复盘，依据 ${item.count} 轮对话`)
    : (en ? `seen ${item.count} times locally` : `本机整理，出现 ${item.count} 次`);
  const question = offer
    ? (en ? 'What would you do first, and what do you need from me? Let’s agree on a plan before acting.'
      : '你建议先做哪一步？需要我提供什么？我们先商量，不要直接执行。')
    : item.kind === 'work'
      ? (en ? 'What could you help with next? Ask me what is still open before doing anything.'
        : '这件事你能接手哪一步？如果不确定进展，先问我一个关键问题，暂时不要执行。')
      : (en ? 'Where might this apply and what might be a one-off? Help me refine it. Ask one question if needed.'
        : '你觉得这在哪些情况下适用？哪些可能只是一次性的要求？帮我把它说准确，拿不准的地方先问我一个问题。');
  const start = discussionStart[en ? 'en' : 'zh'][offer ? 'offer' : 'pattern'];
  return [en ? `${start} (${context}).` : `${start}（${context}）。`,
    en ? `“${offer || item.label}”` : `「${offer || item.label}」`,
    offer && (en ? 'Based on the inference “' + item.label + '”' : '对应的判断是「' + item.label + '」'),
    question].filter(Boolean).join('\n');
}

// A short-lived, local preparation suggestion. Never included in learned preferences.
export interface UpcomingPlan {
  id: string;
  sessionId: string;
  messageId: string;
  answerId: string;
  due: number;
  title: string;
  kind: 'meeting' | 'delivery' | 'reply';
  points: string[];
}

export interface PersonalLearning {
  enabled: boolean;
  plan?: UpcomingPlan;
  unavailable?: boolean;
  review?: {
    reviewer: string;
    enabled: boolean;
    running: boolean;
    reviewed: number;
    pending: number;
    budget: { used: boolean; calls: number; chars?: number; maxChars: number; tokens?: number; resets: number };
    native: { enabled: boolean; scanned: number; conversations: number; pairs: number; partial: boolean; candidates: number; reviewed: number };
    last: number;
    next: number;
    error?: string;
  };
  patterns: LearnedPattern[];
  offer?: { id: string; label: string; draft: string };
}
