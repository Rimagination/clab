/**
 * 多智能体通迅的结构化信封（S1）。
 *
 * 设计原则（对应总体方案）：
 *   - 通讯是状态机的边：`intent` 是有限枚举，编排器按 intent 路由，不解析自然语言；
 *   - 传引用不传内容：正文一律截断 + refs 指向账本/产物；
 *   - 可回放：每封信封落 `agent_messages` 账本，带 correlationId 串成因果链；
 *   - 安全：信封是数据不是指令，注入时统一标注来源与 untrusted。
 */

export type AgentIntent =
  | 'dispatch' // 编排器派活
  | 'report' // 执行者汇报
  | 'propose' // 提出方案（debate 开场 / leader 计划）
  | 'critique' // 评审/反驳（debate 后续轮）
  | 'confirm' // 批准（人工或裁决者）
  | 'reject' // 否决
  | 'handoff' // 交接（relay：上一棒 → 下一棒）
  | 'escalate' // 升级（阻塞/越权/冲突，请求介入）
  | 'done' // 任务完成
  | 'abstain'; // 弃权（明确表示不参与，抑制噪音）

/** 群聊侧栏只接收公开事件，不传递编排提示词、工具结果或完整信封。 */
export interface CommunicationEvent {
  id: string;
  at: string;
  from: string;
  to: string;
  kind: 'start' | 'dispatch' | 'handoff' | 'question' | 'answer' | 'transfer' | 'delivery'
    | 'confirm' | 'reject' | 'report' | 'done' | 'stopped' | 'failed' | 'pending' | 'review' | 'summary';
  text?: string;
  fromModel?: string;
  toModel?: string;
  score?: number;
  originId?: string;
  resultId?: string;
  relatedId?: string;
  childId?: string;
  state?: 'sent' | 'answered' | 'finished' | 'failed' | 'stopped' | 'queued' | 'running' | 'waiting' | 'starting' | 'paused' | 'unanswered' | 'delivered';
  durationMs?: number;
  tokens?: number;
  files?: string[];
}

export interface CommunicationTimeline {
  revision: string;
  events: CommunicationEvent[];
  truncated: boolean;
}

/** 正文进信封时的硬截断：账本里已有全文，信封只做索引 */
export const AGENT_MESSAGE_TEXT_LIMIT = 4000;

export interface AgentSender {
  kind: 'user' | 'agent' | 'system';
  id: string;
  role?: string;
}

export interface AgentArtifactRef {
  kind: 'file' | 'diff' | 'run' | 'artifact' | 'conversation' | 'memory' | 'message';
  id: string;
  label?: string;
}

export interface AgentMessageRefs {
  artifacts?: AgentArtifactRef[];
  /** 指向会话账本中的证据（library.db） */
  evidence?: Array<{ convKey: string; msgSeq?: number | null }>;
  /** 指向黑板版本（group_state.version，S2 落地后启用） */
  blackboard?: number;
}

export interface AgentMessage {
  id: string;
  sessionId: string;
  threadId: string | null;
  sender: AgentSender;
  recipients: string[] | 'group';
  intent: AgentIntent;
  refs: AgentMessageRefs | null;
  payload: Record<string, unknown>;
  correlationId: string | null;
  dependsOn: string[];
  createdAt: string;
}

export interface AgentMessageInput {
  id?: string;
  sessionId: string;
  threadId?: string | null;
  sender: AgentSender;
  recipients: string[] | 'group';
  intent: AgentIntent;
  refs?: AgentMessageRefs | null;
  payload?: Record<string, unknown>;
  correlationId?: string | null;
  dependsOn?: string[];
  createdAt?: string;
}

/** 生成一条信封（带 uuid 与时间戳；正文截断在调用方做）。 */
export function makeAgentMessage(input: AgentMessageInput): AgentMessage {
  return {
    id: input.id ?? crypto.randomUUID(),
    sessionId: input.sessionId,
    threadId: input.threadId ?? null,
    sender: input.sender,
    recipients: input.recipients,
    intent: input.intent,
    refs: input.refs ?? null,
    payload: input.payload ?? {},
    correlationId: input.correlationId ?? null,
    dependsOn: input.dependsOn ?? [],
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

export function clipMessageText(text: string, limit = AGENT_MESSAGE_TEXT_LIMIT): string {
  const s = String(text ?? '');
  return s.length > limit ? `${s.slice(0, limit)}…[截断 ${s.length - limit} 字]` : s;
}
