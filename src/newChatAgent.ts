import { useSyncExternalStore } from 'react';
import { bootPref, pushPrefs } from './prefs';

const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const snapshot = () => bootPref('newChatAgent') ?? '';

/** 用户指定的新会话默认 Agent。空串表示未指定，沿用自动选择。 */
export function useNewChatAgent(): string {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function setNewChatAgent(agentId: string | null): void {
  pushPrefs({ newChatAgent: agentId });
  listeners.forEach(listener => listener());
}
