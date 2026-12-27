export const REMINDER_EXAMPLE_ZH = '明天上午九点提醒我准备会议材料';

export type PersonalKind = 'watch' | 'reminder' | 'todo';
export type PersonalRepeat = 'once' | 'daily' | 'weekdays' | 'weekly';
export interface PersonalItem {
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

export interface PersonalLearning {
  enabled: boolean;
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
