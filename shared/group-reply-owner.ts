import { ASSISTANT_SESSION_ID } from './assistant-session.js';
import type { OrchestrationMode } from './orchestration.js';

export function isGroupReplyOwner(value: unknown, memberIds: readonly string[]): value is string {
  return typeof value === 'string' && !!value && (value === ASSISTANT_SESSION_ID || memberIds.includes(value));
}

export function groupReplyOwnerOf(value: unknown, memberIds: readonly string[]): string | undefined {
  return isGroupReplyOwner(value, memberIds) ? value : memberIds[0];
}

export function usesGroupReplyOwner(mode?: OrchestrationMode | string | null): boolean {
  return !mode || mode === 'dispatch' || mode === 'discussion' || mode === 'leader' || mode === 'supervisor' || mode === 'research';
}
