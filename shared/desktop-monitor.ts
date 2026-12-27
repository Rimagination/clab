import type { AccentPreset } from './accent-preset.js';

export const startupModes = ['full', 'combined', 'lightweight'] as const;
export type StartupMode = typeof startupModes[number];
export function isStartupMode(value: unknown): value is StartupMode {
  return startupModes.some(mode => mode === value);
}

export type CompactMode = 'bar' | 'icon';
export type MinimizeBehavior = 'taskbar' | 'tray' | 'auto';
export interface MonitorPreferences {
  minimize: MinimizeBehavior;
  edgeHide: boolean;
}
export function isMinimizeBehavior(value: unknown): value is MinimizeBehavior {
  return value === 'taskbar' || value === 'tray' || value === 'auto';
}

export type MonitorTask = {
  delegated?: boolean;
  liveTps?: number;
  tokensPerSecond?: number;
  sessionId: string;
  title: string;
  agentId?: string;
  agentName?: string;
  external?: boolean;
  status: 'approval' | 'decision' | 'failed' | 'interrupted' | 'running' | 'finished';
  activity?: 'thinking' | 'writing' | 'tool' | 'idle';
  since: number;
  finishedAt?: number;
};

export type MonitorEdge = 'left' | 'right' | 'top' | 'bottom';
export const BALL_WINDOW_SIZE = 96;

export interface MonitorState {
  assistantSuggestion?: boolean;
  assistantWaiting?: boolean;
  tasks: MonitorTask[];
  edge?: MonitorEdge;
  overTaskbar?: boolean;
  edgeHide: boolean;
  revision: number;
  online: boolean;
  dark: boolean;
  english: boolean;
  accent: AccentPreset;
}

export const RECENT_MINUTES = 10;
export type MonitorMode = CompactMode | 'panel' | 'tab';
export type MonitorAction = 'ready' | 'disable' | 'open' | 'layout' | 'drag-start' | 'drag-move' | 'drag-end';
