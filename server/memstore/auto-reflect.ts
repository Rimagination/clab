import { reflectOne } from './reflector.js';
import { importOwn } from '../library/importers.js';
import { eligible, settings } from '../assistant/learning-access.js';
import { getMessage, getSession } from '../db.js';

type Pending = { agent: string; started: number };
const timers = new Map<string, { timer: ReturnType<typeof setTimeout>; pending: Map<string, Pending> }>();

function delayMs(): number {
  const raw = Number(process.env.CLAB_AUTO_REFLECT_DELAY_MS);
  return Number.isFinite(raw) && raw >= 500 ? Math.min(raw, 10 * 60 * 1000) : 20_000;
}

// Debounce the import, not consent. Never rescan unrelated messages in a
// mixed history (e.g. turns sent while paused, in pure mode, or by a visitor).
export function scheduleAutoReflect(sessionId: string, messageId: string, agent: string, started: number): void {
  const prev = timers.get(sessionId);
  if (prev) clearTimeout(prev.timer);
  const pending = prev?.pending ?? new Map<string, Pending>();
  pending.set(messageId, { agent, started });
  const timer = setTimeout(() => {
    timers.delete(sessionId);
    try {
      const { enabled, since } = settings();
      const session = getSession(sessionId);
      if (!enabled || !session || session.archived_at || session.kind !== 'direct') return;
      const allow = eligible();
      const prompts = new Map<number, string>();
      for (const [id, turn] of pending) {
        if (turn.started < since || !allow(sessionId, turn.agent)) continue;
        const message = getMessage(id);
        if (message?.session_id !== sessionId || message.role !== 'user' || message.author_agent_id) continue;
        prompts.set(Date.parse(message.created_at), message.content);
      }
      if (!prompts.size) return;
      importOwn(sessionId);
      // The library renumbers messages after filtering, so match timestamp and content.
      reflectOne('own:' + sessionId, (at, content) => at != null && prompts.get(at) === content);
    } catch (err) {
      console.warn('[Reflect] 自动反思失败（忽略）:', (err as Error).message);
    }
  }, delayMs());
  timer.unref?.();
  timers.set(sessionId, { timer, pending });
}

export function resetAutoReflect(): void {
  for (const { timer } of timers.values()) clearTimeout(timer);
  timers.clear();
}
