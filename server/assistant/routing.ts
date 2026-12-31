import { assistantPermission, memberApiAllowed, memberBlock, memberBlockReason } from '../../shared/assistant-routing.js';
import { isContinueRequest } from '../../shared/conversation-continue.js';
import { explicitRecall } from '../context-policy.js';
import { asksForProgress } from '../context-scheduler.js';
import { runHub } from '../run-hub.js';
import type { PermissionMode } from '../../shared/types.js';
import { getSession } from '../db.js';
import type { Express } from 'express';
import type { AssistantPolicy, AssistantRouteMember as Member, AssistantRoutingView } from '../../shared/assistant-routing.js';
import type { AgentQuotaGroup } from '../../shared/agent-quota.js';
import { applicableWindows } from '../../shared/agent-quota.js';
import { getCachedDefaultModelForAgent } from '../agents/modelCatalog.js';
import { ASSISTANT_SESSION_ID as owner } from '../../shared/assistant-session.js';
import { registry } from '../agents/registry.js';
import { loadHiddenAgentIds } from '../agents/hiddenAgents.js';
import { permissionSupportFor } from '../agents/permissions.js';
import { readAgentQuotaGroups } from '../agents/quota-registry.js';
import { boundProvider } from '../shared-providers.js';
import { localManagement } from '../local-access.js';
import { assistantClabToolsAvailable } from './availability.js';
import { assistantUsage, currentPolicy, fixedAgent, initialPolicy, recentCalls, savePolicy, validatePolicy } from './policy.js';
import { parentOf } from './session-links.js';

const snapshots = new Map<string,AgentQuotaGroup>();
const quotaAccounts = new Map<string,string>();
export const quotaSource = { read: readAgentQuotaGroups };

function* delegationChain(session: string) {
  let id: string | undefined = session;
  for (let i=0; id && i<=32; i++) {
    yield id;
    if (id===owner) return;
    id=parentOf(id);
  }
}

export function assistantScope(session: string) {
  for (const id of delegationChain(session)) if (id===owner) return true;
  return false;
}

// A running caller passes on the exact mode it started with. For a new
// delegation, ignore old child session settings and read the composer once.
export function delegationMode(caller: string): PermissionMode | undefined {
  for (const id of delegationChain(caller)) {
    const active = runHub.activeAssistantMode(id);
    if (active) return active;
    if (id === owner) {
      const session=getSession(owner);
      return session && assistantPermission(session.permission_mode);
    }
  }
}

export function quotaLeft(group?: AgentQuotaGroup, now = Date.now(), model?: string): number | null {
  if (!group || !(Date.parse(group.checkedAt) > now - 180000) || group.reading.state !== 'available') return null;
  const values = applicableWindows(group, model, now).map(w => w.remainingPercent);
  return values.length ? Math.min(...values) : null;
}

function available() {
  const hidden = new Set(loadHiddenAgentIds());
  return registry.list().filter(a=>!hidden.has(a.id) && a.capabilities.includes('chat'));
}

async function refresh(ids: string[], force = false) {
  const selected = available().filter(a=>ids.includes(a.id) && a.status.availability==='ready' &&
    a.kind!=='http' && !boundProvider(a.id));
  if (!selected.length) return;
  const reads = quotaSource.read(selected,force,group=>{
    for (const id of group.agentIds) {
      if (group.accountId && quotaAccounts.get(id) !== group.accountId) continue;
      snapshots.set(id,group);
    }
  },{onAccount:(id,accountId)=>{
    if (snapshots.get(id)?.accountId !== accountId) snapshots.delete(id);
    quotaAccounts.set(id,accountId);
  }}).catch(()=>{});
  // The readers share the usage dashboard cache and continue filling it if a
  // CLI is slow. A missing reading never counts as a full allowance.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([reads,new Promise<void>(resolve=>{timer=setTimeout(resolve,force ? 8000 : 1600);})]);
  clearTimeout(timer);
}

export async function refreshAllowance(agent: string) {
  const p=currentPolicy();
  if (!p || (agent!==fixedAgent() && !p.agents.includes(agent))) return;
  // Re-check the account before admitting a task. Quota readers cache the network result.
  await refresh([agent]);
}

function members(usage?: Map<string,number>, route?: {agent: string; model?: string}): Member[] {
  const controller = getSession(owner);
  return available().map(a=>{
    const model = !snapshots.has(a.id) ? undefined : route?.agent === a.id && route.model ? route.model :
      (controller?.agent_id === a.id ? controller.model : undefined) || getCachedDefaultModelForAgent(a.id);
    const provider = boundProvider(a.id);
    const apiRoute = provider ? 'shared:' + provider.id : a.kind === 'http' ? 'direct' : undefined;
    return {id:a.id,name:a.name,ready:a.status.availability==='ready',api:!!apiRoute,apiRoute,providerName:provider?.name,
      capabilities:a.capabilities,modes:permissionSupportFor(a.id,a.status.version,a.status.nativeAutoApproval,a.kind).enforced,
      control:assistantClabToolsAvailable(a.id),
      isolated:registry.supportsIsolatedReview(a.id),remaining:apiRoute?null:quotaLeft(snapshots.get(a.id), Date.now(), model),
      used:usage?.get(a.id) ?? 0};
  });
}

export function taskNeeds(text: string) {
  const input = text.slice(0,4000);
  const needs: string[] = [];
  if (/委派|分派|分工|找.{0,10}帮忙|交给.{0,15}处理|多.{0,3}agent.{0,4}协作|delegate\b/i.test(input)) needs.push('control');
  if (/(生成|画|绘制|制作|设计).{0,6}(插画|图片|封面|海报|张图)|generate an? image/i.test(input)) needs.push('image');
  if (/联网|上网|搜一下|搜索|查一下最新|检索|web search|browse the web/i.test(input)) needs.push('search');
  if (/代码|编程|编译|调试|函数|重构|修复|单元测试|脚本|报错|\b(bug|debug|refactor|python|typescript|javascript|sql)\b/i.test(input)) needs.push('code');
  if (/修改.{0,10}(文件|项目|代码)|工作区|运行.{0,6}(命令|测试|脚本)|读写文件|执行命令|创建文件|[A-Z]:\\|run tests/i.test(input)) needs.push('tools');
  if (/润色|翻译|撰写|改写|写一|起草|论文|周报|文章|总结|摘要|文案|translate|summarize/i.test(input)) needs.push('write');
  return needs;
}

export function rejection(p: AssistantPolicy, row: Member, permission: PermissionMode, requireSelection = true) {
  const block = memberBlock(p, row, permission, requireSelection);
  const reason = memberBlockReason(block, row, p);
  return reason && row.name + ' ' + reason;
}

export function rankMembers(p: AssistantPolicy, rows: Member[], fixed: string,
  text: string, permission: PermissionMode, required?:string, delegated = false) {
  const needs = taskNeeds(text);
  const candidates=rows.filter(row=>(!required || row.id===required) && (p.delegate || row.id===fixed));
  const ranked = candidates.flatMap(row=>{
    if (memberBlock(p,row,permission)) return [];
    const has = (skill:string)=>skill==='control' ? p.delegate && (row.id!==fixed || row.control) : row.capabilities.includes(skill);
    if (needs.some(skill=>!has(skill) && ['tools','control','image','search'].includes(skill))) return [];
    const matches = needs.filter(has);
    // Plain conversation stays with the controller. The user's default only takes tasks.
    const preferred = row.id===p.preferred && (delegated || needs.length>0);
    const score = (preferred ? 10000 : 0) + matches.length * 150 + (row.remaining ?? -5) + (fixed===row.id ? (needs.length ? 12 : 150) : 0);
    const reason = [...preferred ? ['preferred'] : [],...matches.length ? matches : ['chat'],permission,row.remaining === null ? 'unknown' : row.remaining+'%'].join(' ');
    return [{agent:row.id,permission,score,reason}];
  }).sort((a,b)=>b.score-a.score || a.agent.localeCompare(b.agent));
  return ranked[0];
}

// An automatic member starts an empty conversation. Keep contextual replies
// with the controller instead of passing private chat history to a new agent.
function needsConversation(text: string) {
  const input = text.trim();
  if (isContinueRequest(input) || explicitRecall(input) || asksForProgress(input)) return true;
  // Short replies without an independent task are not a reason to switch agents.
  if (input.length <= 80 && taskNeeds(input).length === 0) return true;
  return /刚才|刚刚|上一[轮条次步]|上面说|前面说|你说的|按你|接着|不记得|还记得|忘了|那个问题|这件事|这个问题|按原计划|之前的|继续处理|^(?:那就|请|帮我|直接)*修复一下|\b(?:previous|as discussed|that query)\b/i.test(input.slice(0, 200));
}

export function addressedMember(text: string) {
  // Only an explicit leading address is a binding choice. Discussing an
  // agent in the body of a question must not redirect the conversation.
  const target=text.match(/^\s*(?:[@＠]|(?:请)?(?:交给|派给|让|使用|用)\s*)([a-z][\w-]*)(?:\s+Code\b)?(?=$|[\s,，:：]|[\u4e00-\u9fff])/i)?.[1]?.toLowerCase();
  const named=target && registry.list().find(a=>a.id===target || a.name.toLowerCase()===target);
  return named ? named.id : /^\s*[@＠]/.test(text) ? target : undefined;
}

export async function routeAssistant(text:string, sessionMode:string, required?:string, callerSession?:string) {
  const policy=currentPolicy();
  if (!policy?.auto) return;
  const permission=assistantPermission(sessionMode);
  const addressed=addressedMember(text);
  const fixed=fixedAgent();
  if (required && addressed && required!==addressed)
    return {policy,permission,fixed,choice:undefined,denied:'当前上下文需要留在原会话，无法转给指定成员'};
  required=required ?? addressed;
  if (!required && !callerSession && needsConversation(text)) required=fixed;
  // A new session ID must not let an automatic delegation return to an ancestor agent.
  const excluded=new Set<string>();
  if (callerSession) {
    for (const id of delegationChain(callerSession)) {
      const agent=getSession(id)?.agent_id;
      if (agent) excluded.add(agent);
    }
    // The controller may hand work to a fresh session of its own agent when the user chose it as
    // the default. Only this first hop is allowed, so deeper members still cannot loop back.
    if (callerSession===owner && policy.preferred) excluded.delete(policy.preferred);
    if (required ? excluded.has(required) : policy.agents.every(id=>excluded.has(id)))
      return {policy,permission,fixed,choice:undefined,denied:'已停止自动分派，避免把任务派回当前成员或上级。请汇报已有进展。'};
  }
  const ids=policy.agents.filter(id=>!excluded.has(id) && (!required||id===required));
  if (ids.length && registry.needsProbe(ids)) await registry.ensureProbed(ids,2200);
  await refresh(ids);
  const rows=members().filter(a=>!excluded.has(a.id));
  const choice=rankMembers(policy,rows,fixed,text,permission,required,!!callerSession);
  if (required && !choice) {
    const row=rows.find(a=>a.id===required);
    const denied=!policy.delegate && required!==fixed ? '已关闭助理委派' :
      row ? rejection(policy,row,permission) || row.name+' 缺少任务所需能力' : '指定成员未授权或不可用';
    return {policy,permission,choice,fixed,denied};
  }
  if (!choice && !callerSession && !rows.some(a=>(policy.delegate || a.id===fixed) && !memberBlock(policy,a,permission))) {
    const row=rows.find(a=>a.id===fixed);
    if (row) return {policy,permission,choice,fixed,denied:rejection(policy,row,permission)};
  }
  return { policy,permission,choice,fixed,denied:undefined };
}

export function permitMember(agent:string, permission:PermissionMode, delegated=false, model?: string) {
  const p = currentPolicy();
  if (!p) {
    if (!members().find(a=>a.id===agent)?.modes.includes(permission)) return delegated ? '成员不支持当前权限' : '主控不支持当前权限';
    return;
  }
  if (delegated && !p.delegate) return '已关闭助理委派';
  const row=members(undefined, model ? {agent, model} : undefined).find(a=>a.id===agent);
  return row ? rejection(p,row,permission,p.auto || delegated) : '未授权该成员';
}

export function routingView(): AssistantRoutingView {
  const fixed=fixedAgent(), config=currentPolicy(), usage=assistantUsage(), agents=members(usage.byAgent);
  const policy=config ?? initialPolicy(fixed);
  // A changed binding needs fresh consent. Never copy an old grant to a new provider.
  if (policy.apiGrants) {
    policy.apiGrants=Object.fromEntries(Object.entries(policy.apiGrants)
      .filter(([id,route])=>agents.some(a=>a.id===id && a.apiRoute===route)));
  }
  return {fixed,mode:assistantPermission(getSession(owner)?.permission_mode),policy,configured:!!config,
    used:usage.total,agents,recent:recentCalls()};
}

export async function checkReviewAllowance(id:string) {
  if (id==='codex' && boundProvider(id)) return '复盘只授权了原生 Codex，当前已绑定共享 API。';
  const p=currentPolicy();
  if (!p) return;
  if (id==='codex') await refresh([id]);
  if (id!=='codex' && (!p.allowApi || !registry.supportsIsolatedReview(id) || registry.get(id)?.kind!=='http'))
    return '复盘通道不可用，未改用其他服务';
  const remaining=id==='codex' ? quotaLeft(snapshots.get(id)) : null;
  if (remaining===null ? !p.allowUnknown : remaining<=p.reserve) return '当前复盘通道的额度不符合设置';
}

export function registerAssistantRouting(app: Express) {
  const path='/api/assistant/routing';
  app.get(path,localManagement,async (req,res)=>{
    const p=currentPolicy();
    if (req.query.refresh==='1') await refresh([fixedAgent(), ...(p?.agents ?? [])],true);
    res.set('Cache-Control','no-store').json(routingView());
  });
  app.put(path,localManagement,(req,res)=>{
    try {
      const rows=members();
      const policy=validatePolicy(req.body,rows);
      const reviewer=rows.find(a=>a.id===policy.reviewAgent);
      if (reviewer?.api && reviewer.id!=='codex' && !policy.allowApi)
        throw new Error('选择 API 复盘前请先允许 API。');
      if (policy.auto && !rows.some(a=>policy.agents.includes(a.id) && memberApiAllowed(policy,a) &&
          a.modes.length)) throw new Error('请至少授权一位支持助理权限模式的成员。');
      savePolicy(policy);
      res.json(routingView());
    } catch (err) { res.status(400).json({error:(err as Error).message}); }
  });
}
