/**
 * 从其他页面移交给「我的助理」的待发内容。
 *
 * 用户点「交给助理处理」时，App 先把提示词放进这里，再导航到助理会话。
 * ChatPage 挂载/收到新消息后如果助理正空闲，就把队列里的下一条发出去；
 * 如果助理还在跑上一轮，则等它结束再发 —— 不打断用户正在看的回答。
 * 队列只活在当前页面进程里：刷新后不该悄悄重发一条用户没看见的指令。
 */
export interface AssistantHandoff {
  id: string;
  prompt: string;
}

const pending: AssistantHandoff[] = [];
let sequence = 0;
// Settings and schedules can open over an already mounted assistant chat.
const listeners = new Set<() => void>();
export const handoffSequence = () => sequence;
export function subscribeHandoffs(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function queueAssistantHandoff(prompt: string): AssistantHandoff | null {
  const text = prompt.trim();
  if (!text) return null;
  sequence += 1;
  const item: AssistantHandoff = { id: `handoff-${Date.now()}-${sequence}`, prompt: text };
  pending.push(item);
  listeners.forEach(listener => listener());
  return item;
}

export function peekAssistantHandoff(): AssistantHandoff | null {
  return pending[0] ?? null;
}

export function takeAssistantHandoff(id: string): AssistantHandoff | null {
  const head = pending[0];
  if (!head || head.id !== id) return null;
  pending.shift();
  return head;
}
