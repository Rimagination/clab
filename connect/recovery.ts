// Only this browser tab and pairing can resume these drafts. Attachment bytes
// and credentials never go into the recovery record.
export type PendingSend = { messageId: string; value: string; attached: boolean; queue: boolean };
export type PhoneDraft = { text: string; files?: boolean; pending?: PendingSend; retryId?: string };
export type NewChatDraft = { sessionId: string; agentId: string; text: string; workspace?: string; directoryId?: string; model?: string };
const validId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,120}$/.test(id);
const validText = (text: unknown): text is string => typeof text === 'string' && text.length <= 20_000;

export class TabRecovery {
  readonly drafts = new Map<string, PhoneDraft>();
  readonly notes = new Map<string, string>();
  sessionId?: string;
  taskId?: string;
  newChat?: NewChatDraft;
  private readonly key: string;
  constructor(host: string, readonly deviceId: string) {
    const prefix = 'clab-connect-tab:' + host + ':';
    this.key = prefix + deviceId;
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith(prefix) && key !== this.key) sessionStorage.removeItem(key);
      }
      const data = JSON.parse(sessionStorage.getItem(this.key) ?? 'null');
      if (!data || !Number.isFinite(data.at) || Date.now() - data.at > 12 * 3600_000) {
        sessionStorage.removeItem(this.key);
        return;
      }
      if (validId(data.sessionId)) this.sessionId = data.sessionId;
      if (validId(data.taskId)) this.taskId = data.taskId;
      const chat = data.newChat;
      if (validId(chat?.sessionId) && validText(chat.agentId) && validText(chat.text) &&
          (!chat.workspace || validId(chat.workspace)) && (!chat.directoryId || validId(chat.directoryId)) &&
          (!chat.model || validText(chat.model))) {
        const { sessionId, agentId, text, workspace, directoryId, model } = chat;
        this.newChat = { sessionId, agentId, text, workspace, directoryId, model };
      }
      if (Array.isArray(data.notes)) for (const [id, text] of data.notes.slice(-24)) {
        if (validId(id) && validText(text) && text.length <= 6000) this.notes.set(id, text);
      }
      if (Array.isArray(data.drafts)) for (const [id, draft] of data.drafts.slice(-24)) {
        if (!validId(id) || !validText(draft?.text)) continue;
        const pending = draft.pending;
        if (pending && (!validId(pending.messageId) || !validText(pending.value))) continue;
        this.drafts.set(id, { text: draft.text, files: draft.files === true, pending,
          retryId: validId(draft.retryId) ? draft.retryId : undefined });
      }
    } catch { /* Storage may be disabled or the record may be incomplete. */ }
  }

  save() {
    try {
      sessionStorage.setItem(this.key, JSON.stringify({ at: Date.now(), sessionId: this.sessionId, taskId: this.taskId,
        drafts: [...this.drafts].slice(-24), notes: [...this.notes].slice(-24), newChat: this.newChat }));
      return true;
    } catch { return false; }
  }

  update(id: string, draft: PhoneDraft) {
    this.drafts.delete(id);
    if (draft.text || draft.files || draft.pending) this.drafts.set(id, draft);
    return this.save();
  }

  clear() {
    this.drafts.clear();
    this.notes.clear();
    this.sessionId = this.taskId = undefined;
    this.newChat = undefined;
    try { sessionStorage.removeItem(this.key); } catch { /* Memory only. */ }
  }
}
