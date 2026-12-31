export const daySeenKey = 'clab.assistant.day.seen';
export type DaySourceKind = 'calendar' | 'mail' | 'document';
export interface DaySource {
  id: string;
  kind: DaySourceKind;
  name: string;
  path: string;
  problem?: string;
}
export interface DayEntry {
  kind: DaySourceKind | 'approval' | 'question' | 'blocked' | 'due' | 'result' | 'todo';
  title: string;
  at?: number;
  session?: string;
  message?: string;
  source?: string;
  revision?: string;
  count?: number;
}
export interface AssistantDay {
  day: string;
  stamp: string;
  entries: DayEntry[];
  sources: DaySource[];
}
