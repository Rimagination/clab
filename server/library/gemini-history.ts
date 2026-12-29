// Gemini's append-only log is a journal. Resolve updates against the current
// message order before copying visible text into the library or task memory.
type Message = { id: string; type: string; content?: unknown };
type RecordData = Record<string, any>;

export function replayGemini(records: Iterable<RecordData>) {
  const messages = new Map<string, Message>();
  const meta: RecordData = {};
  function put(m: RecordData) {
    if (typeof m?.id === 'string' && typeof m.type === 'string') messages.set(m.id, m as Message);
  }
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    if (record.kind === 'subagent' || record.parentSessionId) return { messages: [] };
    if (typeof record.$rewindTo === 'string') {
      let remove = !messages.has(record.$rewindTo);
      for (const id of messages.keys()) {
        if (id === record.$rewindTo) remove = true;
        if (remove) messages.delete(id);
      }
      continue;
    }
    if (record.$patch) {
      const p = record.$patch;
      for (const update of [p, ...(Array.isArray(p.updates) ? p.updates : [])]) {
        const old = messages.get(update?.id);
        if (old && update.content !== undefined) old.content = update.content;
      }
      if (Array.isArray(p.removeIds)) for (const id of p.removeIds) messages.delete(id);
      if (Array.isArray(p.orderIds)) for (const id of new Set<string>(p.orderIds)) {
        const item = messages.get(id);
        if (item) { messages.delete(id); messages.set(id, item); }
      }
      continue;
    }
    const fields = record.$set ?? record;
    if (typeof fields.sessionId === 'string') {
      if (meta.sessionId && meta.sessionId !== fields.sessionId) throw new Error('mixed Gemini sessions');
      meta.sessionId = fields.sessionId;
    }
    for (const k of ['startTime', 'cwd', 'title', 'lastUpdated']) {
      if (fields[k] !== undefined) meta[k] = fields[k];
    }
    if (Array.isArray(fields.messages)) {
      if (record.$set) messages.clear();
      for (const m of fields.messages) put(m);
    } else if (!record.$set) put(record);
  }
  return { ...meta, messages: [...messages.values()] };
}
