import type { PermissionMode } from '../../shared/types.js';
import { randomUUID } from 'node:crypto';
import { ASSISTANT_SESSION_ID as owner } from '../../shared/assistant-session.js';
import { getAssistantControlHost } from '../assistant-control.js';
import { deliverConversationTurn } from '../conversation-turn.js';
import { createSession, deleteSession, getMessage, getSession } from '../db.js';
import { projectIdForCwd } from '../project-ownership.js';
import { isSessionWorkActive, runHub } from '../run-hub.js';
import { assistantTaskIds, parentOf, setDelegationLink } from './session-links.js';

export interface DispatchControl { childRun?: string; pausing?: boolean; pausedId?: string }
const active = new Map<string, { controller: string; run: string; reason: string; userId: string; control: DispatchControl }>();
export function dispatchForTurn(id: string, userId: string, runId: string) {
  const entry = active.get(id);
  if (entry?.userId !== userId) return;
  entry.control.childRun = runId;
  return entry;
}

export function pausedDispatch(messageId: string, controller: string = owner) {
  const prompt = getMessage(messageId);
  if (prompt?.role !== 'user' || parentOf(prompt.session_id) !== controller || !assistantTaskIds().includes(prompt.session_id)) return;
  const session = getSession(prompt.session_id);
  if (session?.paused_message_id === messageId && !session.archived_at && !isSessionWorkActive(session.id)) return session;
}

// Run a real member turn even if the coordinator's client has no MCP support.
// The child gets its own session, permissions and receipt. It has no access
// to the coordinator's native thread, private preferences or control token.
export async function dispatchTask(input:{
  controller?:string; run:string; agent:string; model?:string; permission:PermissionMode; message:string;
  cwd?:string|null; reason:string; signal:AbortSignal;
  resumeId?: string; control: DispatchControl;
}) {
  const host=getAssistantControlHost();
  if (!host || input.signal.aborted) throw new Error('助理调度服务未就绪，本轮未派发。');
  const now=new Date().toISOString();
  const controller = input.controller ?? owner;
  const previous = input.resumeId ? pausedDispatch(input.resumeId, controller) : undefined;
  if (input.resumeId && (!previous || previous.agent_id !== input.agent || previous.cwd !== (input.cwd || null))) {
    throw new Error('原委派任务已变更，请在委派任务中核对进度。');
  }
  const id=previous?.id ?? randomUUID();
  const session=previous ?? createSession({
    id,kind:'direct',title:input.message.replace(/\s+/g,' ').trim().slice(0,48) || '助理任务',
    agent_id:input.agent,model:input.model ?? '',cwd:input.cwd || null,permission_mode:input.permission,
    project_id:projectIdForCwd(input.cwd || null), created_at:now,updated_at:now,
    sdk_session_id:null, agent_ids:null,orchestration:null,reasoning_effort:null,scenario_id:null,system_prompt:null,
  });
  if (!setDelegationLink(id,controller,input.run)) {
    if (!previous) deleteSession(id);
    throw new Error('无法建立助理任务。');
  }
  const userId = randomUUID();
  const { control } = input;
  const stop=()=>{
    if (control.childRun) runHub.stop(control.childRun, control.pausing);
  };
  active.set(id,{controller,run:input.run,reason:input.reason,userId,control});
  input.signal.addEventListener('abort',stop,{once:true});
  try {
    const result=await deliverConversationTurn(host,session,input.message,{
      model:input.model,clientMessageId:userId,resumePausedMessageId:input.resumeId,
      onAccepted:()=>{ if (input.signal.aborted) stop(); },
    });
    const reply=result.messageId ? getMessage(result.messageId) : undefined;
    if (control.pausing) {
      // The member commits its checkpoint before run_end. Reflect the same
      // saved progress in the assistant chat, even if it is resumed elsewhere.
      control.pausedId = getSession(id)?.paused_message_id ?? undefined;
      if (control.pausedId && reply?.session_id === id && reply.role === 'assistant' &&
          reply.author_agent_id === input.agent && reply.content.trim()) return reply.content;
    }
    if (input.signal.aborted) throw new Error('已停止。');
    if (result.error) throw new Error(result.error);
    if (!reply || reply.session_id!==id || reply.role!=='assistant' || reply.author_agent_id!==input.agent ||
        !reply.content.trim() || getSession(id)?.archived_at)
      throw new Error('没有收到可核对的成员回复，请在委派任务中查看。');
    return reply.content;
  } finally {
    input.signal.removeEventListener('abort',stop);
    active.delete(id);
  }
}
