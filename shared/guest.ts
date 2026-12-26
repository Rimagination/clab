import { systemSessionIds } from './starter-group.js';

export function guestEligible(id: string, scenario?: string | null, orchestration?: string | null) {
  return !systemSessionIds.has(id) && scenario !== 'image' && orchestration !== 'research';
}

export type GuestView = {
  title: string;
  expiresAt: number;
  allowRequests: boolean;
  running: boolean;
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; at: string }>;
  requests: Array<{ id: string; text: string; status: 'pending' | 'sent' | 'dismissed'; at: number; files: string[] }>;
};

export interface GuestShare {
  id: string;
  sessionId: string;
  name?: string;
  expiresAt: number;
  history: boolean;
  allowRequests: boolean;
  pending: number;
  latestRequest?: string;
}
export type GuestUpload = { name: string; data: string };
export interface GuestReview {
  id: string;
  text: string;
  at: number;
  files: Array<GuestUpload & { type: string; bytes: number }>;
  sending: boolean;
}
export interface GuestList { origin?: string; shares: GuestShare[] }

