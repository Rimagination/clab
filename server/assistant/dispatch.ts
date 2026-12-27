import type { PermissionMode } from '../../shared/types.js';
import { randomUUID } from 'node:crypto';
import { ASSISTANT_SESSION_ID as owner } from '../../shared/assistant-session.js';
import { getAssistantControlHost } from '../assistant-control.js';
import { deliverConversationTurn } from '../conversation-turn.js';
import { createSession, deleteSession, getMessage, getSession } from '../db.js';
import { projectIdForCwd } from '../project-ownership.js';
import { runHub } from '../run-hub.js';
import { setDelegationLink } from './session-links.js';

const reasons = new Map<string,string>();
export const dispatchReason = (id:string) => reasons.get(id);

// Run a real member turn even if the coordinator's client has no MCP support.
// The child gets its own session, permissions and receipt. It has no access
// to the coordinator's native thread, private preferences or control token.
export async function dispatchTask(input:{
  run:string; agent:string; model?:string; permission:PermissionMode; message:string;
  cwd?:string|null; reason:string; signal:AbortSignal;
}) {
  const host=getAssistantControlHost();
  if (!host || input.signal.aborted) throw new Error('助理调度服务未就绪，本轮未派发。');
  const now=new Date().toISOString();
  const id=randomUUID();
  const session=createSession({
    id,kind:'direct',title:input.message.replace(/\s+/g,' ').trim().slice(0,48) || '助理任务',
    agent_id:input.agent,model:input.model ?? '',cwd:input.cwd || null,permission_mode:input.permission,
    project_id:projectIdForCwd(input.cwd || null), created_at:now,updated_at:now,
    sdk_session_id:null, agent_ids:null,orchestration:null,reasoning_effort:null,scenario_id:null,system_prompt:null,
  });
  if (!setDelegationLink(id,owner,input.run)) {
    deleteSession(id);
    throw new Error('无法建立助理任务。');
  }
  const stop=()=>{
    const active=runHub.activeRuns().find(r=>r.sessionId===id);
    if (active) runHub.stop(active.runId);
  };
  reasons.set(id,input.reason);
  input.signal.addEventListener('abort',stop,{once:true});
  try {
    const result=await deliverConversationTurn(host,session,input.message,{
      model:input.model,onAccepted:()=>{ if (input.signal.aborted) stop(); },
    });
    if (input.signal.aborted) throw new Error('已停止。');
    if (result.error) throw new Error(result.error);
    const reply=result.messageId ? getMessage(result.messageId) : undefined;
    if (!reply || reply.session_id!==id || reply.role!=='assistant' || reply.author_agent_id!==input.agent ||
        !reply.content.trim() || getSession(id)?.archived_at)
      throw new Error('没有收到可核对的成员回复，请在委派任务中查看。');
    return reply.content;
  } finally {
    input.signal.removeEventListener('abort',stop);
    reasons.delete(id);
  }
}
