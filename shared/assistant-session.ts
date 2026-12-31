export const ASSISTANT_SESSION_ID = 'clab-personal-assistant';
export const ASSISTANT_SESSION_TITLE = '我的助理';
export const ASSISTANT_MEMORY_SOURCE = `own:${ASSISTANT_SESSION_ID}`;
export const ASSISTANT_MEMORY_LIMIT = 500;

// This namespace is reserved at the database creation boundary. Never infer
// assistant privileges from a title, a project, or a delegation relationship.
export const ASSISTANT_TOPIC_PREFIX = 'clab-topic-';
export function isAssistantTopic(id: unknown): boolean {
  return typeof id === 'string' && /^clab-topic-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);
}
export function isAssistantChat(id: unknown): boolean {
  return id === ASSISTANT_SESSION_ID || isAssistantTopic(id);
}
