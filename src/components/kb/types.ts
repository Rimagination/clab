/** 知识库 P1 界面用到的类型 —— 字段与 server/kb 的返回体一一对应。 */

type NativeKbSource = 'materials' | 'papers';

export interface KnowledgeBinding {
  paused?: boolean;
  id: string;
  kind: string;
  label: string;
  path: string;
  documents: number;
  indexedAt: string | null;
  indexing?: boolean;
  warningCount?: number;
  warnings?: string[];
  group: NativeKbSource;
}

export type KbDisabledReason = 'user' | 'auto_failure';

export interface KbScopePolicy {
  allowProject: boolean;
  allowAll: boolean;
}

/** 逐 Agent 的 kb.search 开关（默认关闭）。 */
export interface KbToolAgent {
  id: string;
  name: string;
  /** 该通道是否支持在用户要求检索的回合中追加工具查询 */
  supported: boolean;
  enabled: boolean;
}

export interface KbToolPolicy {
  /** 每个 Agent 每轮最多主动检索历史会话的次数 */
  maxPerTurn: number;
  /** 每个 Agent 每轮最多调用论文证据工具的次数（检索/核验/取上下文共用） */
  evidenceMaxPerTurn?: number;
  agents: KbToolAgent[];
}

export interface KbDisabledSession {
  sessionId: string;
  reason: KbDisabledReason | null;
  sourceKind: string;
  consecutiveFailures: number;
  lastError: string | null;
}

/** `GET /api/kb/status`（knowledgeBaseStatus）的返回体。 */
export interface KbStatus {
  /** 索引文件是否已初始化；未建索引时为 false */
  initialized: boolean;
  chunkCount: number;
  sessionCount: number;
  sizeBytes: number;
  lastBackfillAt: string | null;
  scopePolicy: KbScopePolicy;
  policy: KbScopePolicy;
  optedOut: number;
  disabledSessionCount: number;
  disabledByReason: { user: number; autoFailure: number };
  disabledSessions: KbDisabledSession[];
}

export interface KbSessionState {
  session_id: string;
  index_enabled: number;
  source_kind: string;
  visibility: string;
  last_indexed_at: string | null;
  last_message_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  disabled_reason: KbDisabledReason | null;
}

export interface KbSessionPatchResult {
  sessionId: string;
  chunks: number;
  skipped: boolean;
  reason?: string;
  state: KbSessionState | null;
}

export interface KbBackfillResult {
  sessions: number;
  indexedSessions: number;
  skippedSessions: number;
  messages: number;
  chunks: number;
  errors: number;
  since: string | null;
}

/** 会话摘要里的最小字段：排除记录需要「会话标题」。 */
export interface KbSessionSummary {
  id: string;
  title: string;
  kind: 'direct' | 'group';
  createdAt?: string;
}
