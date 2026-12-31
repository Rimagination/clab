import { isAssistantTopic } from '../shared/assistant-session.js';
import { readHandoffPreview, type HandoffPreview } from '../shared/session-context.js';
import { DatabaseSync } from 'node:sqlite';
import { createSessionChanges } from './session-changes.js';
import crypto from 'node:crypto';
import path from 'path';
import fs from 'fs';
import { dataDirPath } from './paths.js';
// A98：项目路径归一与显示名。纯函数模块（只依赖 crypto / path），
// 不会反过来 import db.ts，所以这里引用它是安全的。
import { normalizeProjectPath, defaultProjectName } from './project-key.js';
// A131：「最近目录」的忽略清单。它只依赖 paths.ts 与 project-key.ts（两个都不
// import 本文件），所以这里引它不会绕成环。
import { isDismissed } from './dismissed-dirs.js';
// P1 知识库：消息落库后通知索引层。events.ts 零依赖，不会反向 import 本文件。
import { notifyKbPersist } from './kb/events.js';
import type {
  CapabilityKey,
  CapabilityProbe,
  CapabilityProfile,
  EventCapability,
} from '../shared/capabilities.js';
import { capabilityKeyString } from '../shared/capabilities.js';
import { SCENARIOS } from '../shared/scenarios.js';
import { conversationExcerpt } from '../shared/conversation-preview.js';
import { openCodeRefusalOnly } from '../shared/failed-turn.js';

// 路径推导已拆到 `paths.ts`（无副作用），这里只做 re-export：
// 既有 `import { dataDirPath } from './db.js'` 的调用点无需改动，
// 而只想读路径的模块（模型目录缓存等）可以 import `paths.ts`，
// 不会顺带把数据库打开。
export { dataDirPath, imagesDir } from './paths.js';

/** 本地别名：下面建库/建目录仍沿用原来的名字 */
const dataDir = dataDirPath;

const dbPath = path.join(dataDir, 'chat.db');

// 确保数据目录存在
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// 必须走 stderr：本模块会被 kb 的 stdio MCP 子进程（server/kb/mcp-main.ts）
// 一并 import，stdout 是纯 JSON-RPC 通道，任何 stdout 日志都会污染协议
// （Hermes 日志里真实出现过 parse error）。
console.error(`[DB] 数据库文件: ${dbPath}`);

// 创建数据库连接（Node 22 内置 SQLite，无需原生依赖）
const db = new DatabaseSync(dbPath);

// 启用 WAL 模式以提高性能
db.exec('PRAGMA journal_mode = WAL');
// 开启外键约束（SQLite 默认关闭）
db.exec('PRAGMA foreign_keys = ON');

// 初始化数据库表
db.exec(`
  -- 会话表
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    model TEXT NOT NULL,
    agent_id TEXT,
    sdk_session_id TEXT,
    -- 'direct' 一对一 | 'group' 群聊
    kind TEXT NOT NULL DEFAULT 'direct',
    -- 群聊成员 Agent id 的 JSON 数组（direct 会话存单个元素的数组或 NULL）
    agent_ids TEXT,
    -- 群聊协作模式，取值见 shared/orchestration.ts
    orchestration TEXT,
    -- 工作目录（场景/手动指定）。NULL = 用后端进程的 cwd
    cwd TEXT,
    -- A62：推理/思考强度档位值（如 low / xhigh）。NULL = 不显式传，
    -- 用 CLI 自己的默认。合法性由调用方按模型的 reasoning.levels 约束。
    reasoning_effort TEXT,
    -- 场景模板 id（P4 场景包）
    scenario_id TEXT,
    -- 会话级系统提示词（场景注入），发送时优先于 Agent 自带
    system_prompt TEXT,
    group_memory TEXT,
    -- A123：会话级权限模式（default | acceptEdits | plan | bypassPermissions）。
    -- NULL = 没选过 → 按 'default' 跑。这一档以前**只活在内存里一个 useState**：
    -- 芯片显示「全放行」、发出去的却是 'default'，等于一个假控件。加这列来终结它。
    permission_mode TEXT,
    -- 置顶：1 = 钉在消息列表顶部。右键菜单切换
    pinned INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT,
    sidebar_section TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- 消息表
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    model TEXT,
    -- 群聊里标识「这句话是哪个 Agent 说的」，前端据此渲染成独立气泡
    author_agent_id TEXT,
    created_at TEXT NOT NULL,
    tool_calls TEXT,
    -- 生图消息的图片块 JSON 数组（P4-4）。文本消息为 NULL
    images TEXT,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  -- 为会话 ID 创建索引
  CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
  CREATE INDEX IF NOT EXISTS idx_messages_session_time ON messages(session_id, created_at);

  -- 只记录新交付的回复。清空记录或撤回消息时随原消息删除。
  CREATE TABLE IF NOT EXISTS unread_replies (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE
  );

  -- Private checkpoints shared by direct agents and group members. Never export or fork.
  CREATE TABLE IF NOT EXISTS group_member_sessions (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    prompt_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    reply_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
    history_hash TEXT NOT NULL,
    token TEXT,
    fallback_id TEXT,
    PRIMARY KEY(session_id, agent_id)
  );
  CREATE INDEX IF NOT EXISTS idx_member_prompt ON group_member_sessions(prompt_id);
  CREATE INDEX IF NOT EXISTS idx_member_reply ON group_member_sessions(reply_id);

  -- 一次成功的用户切换（模型或 Agent）。单独成表，不混进 messages：
  -- 切换是会话时间线上的只读状态，不是可导出、可计数的聊天消息。
  CREATE TABLE IF NOT EXISTS session_switches (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('model', 'agent')),
    from_agent_id TEXT,
    from_model TEXT NOT NULL DEFAULT '',
    to_agent_id TEXT,
    to_model TEXT NOT NULL DEFAULT '',
    handoff_summary TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_session_switches_session ON session_switches(session_id, created_at);

  CREATE TABLE IF NOT EXISTS chat_followups (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message TEXT NOT NULL,
    scope TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_followups_session ON chat_followups(session_id);

  CREATE TABLE IF NOT EXISTS conversation_forwards (
    id TEXT PRIMARY KEY,
    source_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    source_message_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    context TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_forwards_source ON conversation_forwards(source_session_id);
  CREATE INDEX IF NOT EXISTS idx_forwards_target ON conversation_forwards(target_session_id);

  -- 验证结果（A97）：一次命令执行 = 一行。
  --
  -- 为什么单独一张表而不是塞进 messages.blocks：验证是**事后**发生的
  -- （Agent 说完话之后用户才点「跑测试」），而 blocks 是流式过程中由
  -- Agent 事件投影出来的。混在一起会让「这条消息是不是还在流」的判断
  -- 变得含糊，也会让 blocks 的迁移逻辑多一种半结构化形态。
  --
  -- message_id 可以为 NULL —— 那是「针对整个会话」的验证（比如用户想
  -- 手动确认当前工作区还能不能编译），不挂在某条回答下面。
  CREATE TABLE IF NOT EXISTS verifications (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    message_id TEXT,
    command_id TEXT NOT NULL,
    command TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT,
    -- pass | fail | timeout | error
    status TEXT NOT NULL,
    exit_code INTEGER,
    duration_ms INTEGER,
    output TEXT,
    output_truncated INTEGER NOT NULL DEFAULT 0,
    workspace_version TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_verifications_session
    ON verifications(session_id, created_at);

  -- 项目（A98）：一个「目录」就是一个项目。
  --
  -- 为什么必须补这一层：此前项目这个概念在库里根本不存在，只有
  -- sessions.cwd 一个字符串。于是「项目记忆 / 项目总览 / 任务面板」
  -- 三样东西都没有可挂载的锚点，而记忆只能全局存一份 —— 在两个仓库
  -- 之间切换时，同一份 MEMORY.md 会同时注入到两边，项目规范互相串味。
  --
  -- path 存的是**归一化后**的路径（小写 + 正斜杠 + 去尾斜杠），见
  -- project-key.ts。唯一约束落在它上面，保证「同一目录只有一个项目」。
  -- 展示用的原始路径由归一化函数可逆地还原（除大小写外），不需要另存。
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_opened_at TEXT NOT NULL
  );

  -- 项目任务（A119）：项目详情里那张「任务」面板的落点。
  --
  -- 为什么挂在**项目**上而不是会话上：任务是「这个仓库还要做什么」，
  -- 天然跨会话 —— 一条任务往往横跨好几轮对话。绑到会话上会随会话删除
  -- 一起消失，而且「同一个任务在两轮对话里各记一遍」几乎是必然的。
  --
  -- status 只有三档（todo / doing / done）。任务是「一眼看清还剩什么」，
  -- 档位一多就变成另一个待办 App，维护成本上去了、没人填。
  --
  -- 外键 ON DELETE CASCADE：删项目时任务跟着走（PRAGMA foreign_keys
  -- 在本文件开头已开），不留孤儿行。
  CREATE TABLE IF NOT EXISTS project_tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'todo',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_project_tasks_project
    ON project_tasks(project_id, created_at);

  -- 过程能力档的观测结果（P2）。
  --
  -- 为什么要落库而不是只放内存：这份数据的用途是回答「清单说它有思考，
  -- 那它实际给过吗」——答案必须跨越重启，否则每次开应用都退回「不知道」，
  -- 用户看到的永远只是那份可能撒谎的声明。
  --
  -- cap_key 是 (引擎|模型|网关) 的稳定字符串（见 shared/capabilities.ts）。
  -- 三元组做主键而不是 agent_id：同一个 Codex 接官方模型和接第三方网关
  -- 是两种事件形态，按 Agent 折叠就等于把后者的问题算到前者头上。
  --
  -- 只存最近一次：能力档是"当前事实"，不是审计日志。历史趋势没有第二个
  -- 消费方，存了只会让表无限长。
  CREATE TABLE IF NOT EXISTS agent_capabilities (
    cap_key TEXT PRIMARY KEY,
    engine TEXT NOT NULL,
    model TEXT,
    gateway TEXT NOT NULL,
    declared TEXT,
    observed TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- 真实 CLI 标定结果（P3）。
  --
  -- 为什么不复用上面那张表：observed 是「这一轮真的出现过」，probed 是
  -- 「专门跑一条标定任务得到的结论」。两者来源不同、时间点不同，塞进同一行
  -- 就会出现「用一个时间戳同时表示两件事」—— 那正是 P1/P2 一直在拆的假数据。
  -- 分表之后，观测只覆盖观测，标定只覆盖标定，互不擦除。
  CREATE TABLE IF NOT EXISTS agent_capability_probes (
    cap_key TEXT PRIMARY KEY,
    engine TEXT NOT NULL,
    model TEXT,
    gateway TEXT NOT NULL,
    capabilities TEXT NOT NULL,
    probed_at INTEGER NOT NULL
  );

  -- ── 扩展（A164）：技能与 MCP 的统一管理 ────────────────────────────
  --
  -- 三张表的分工见 PLAN-EXTENSIONS.md §6。这里只重复两条决策：
  --   1. 技能与 MCP **共用**主表，用 kind 区分 —— 用户要「一个入口两个分组」，
  --      共用一张表最省事；将来加「规则文件」只多一个 kind，不改表结构。
  --   2. 挂载状态**独立成表** —— 一个能力对 15 个 Agent 有 15 行状态，塞进主表
  --      就得存 JSON 数组，「哪些 Agent 支持 X」会退化成全表扫 JSON。
  --
  -- ⚠️ content_hash 是**源文件**的指纹，body_hash 是**本地正文**的指纹。
  --    两者分开才能判断「是源变了」还是「我改过」—— 合成一个字段，
  --    冲突处理就只能瞎猜。
  CREATE TABLE IF NOT EXISTS extension_item (
    id               TEXT PRIMARY KEY,
    -- 'skill' | 'mcp'
    kind             TEXT NOT NULL,
    -- 稳定键：技能目录名 / MCP 服务名
    name             TEXT NOT NULL,
    title            TEXT,
    description      TEXT,
    -- 技能正文（MCP 为 NULL）
    body             TEXT,
    -- MCP 配置 JSON（技能为 NULL）
    config_json      TEXT,
    content_hash     TEXT NOT NULL,
    body_hash        TEXT NOT NULL,
    revision         INTEGER NOT NULL DEFAULT 1,
    -- 1 = 用户在 OPC 里改过，重新导入时**不得自动覆盖**
    locally_modified INTEGER NOT NULL DEFAULT 0,
    -- 1 = 命中敏感内容，正文未落库
    blocked          INTEGER NOT NULL DEFAULT 0,
    blocked_reason   TEXT,
    enabled          INTEGER NOT NULL DEFAULT 1,
    created_at       TEXT,
    updated_at       TEXT,
    UNIQUE(kind, name)
  );

  CREATE TABLE IF NOT EXISTS extension_source (
    id           TEXT PRIMARY KEY,
    item_id      TEXT NOT NULL,
    agent_id     TEXT NOT NULL,
    path         TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    seen_at      TEXT,
    UNIQUE(item_id, agent_id, path)
  );

  CREATE TABLE IF NOT EXISTS extension_target (
    id         TEXT PRIMARY KEY,
    item_id    TEXT NOT NULL,
    agent_id   TEXT NOT NULL,
    -- native | flag | prompt | unsupported
    mode       TEXT NOT NULL,
    -- active | pending | error | unknown
    status     TEXT NOT NULL,
    -- 1 = 该 Agent 自己的目录里就有这份（事实，不是能力）
    present    INTEGER NOT NULL DEFAULT 0,
    detail     TEXT,
    checked_at TEXT,
    UNIQUE(item_id, agent_id)
  );

  CREATE INDEX IF NOT EXISTS idx_extension_source_item ON extension_source(item_id);
  CREATE INDEX IF NOT EXISTS idx_extension_target_item ON extension_target(item_id);

  -- M01（绞杀者第 1 期）：最小 run 台账。
  --
  -- 为什么必须落库：助手消息只在**回合收尾**时整条一次写入（见 chat.ts 落库
  -- 注释），harness 中途崩溃时回合既不会留下假完成（没有消息 = 没有伪装），
  -- 也不会留下任何「这一轮发生过」的痕迹。「进行中的回合记中断」要成立，
  -- 就得在回合**开始**时先落一行，收尾时更新；harness 下次启动把残留的
  -- running 清算成 interrupted（见 sweepInterruptedRuns）。
  --
  -- 为什么不外键到 sessions：runs 是**审计台账**不是会话附属数据 —— 会话
  -- 删除后这条 run 仍应可考（谁、何时、怎么结束的），跟随 CASCADE 删掉
  -- 反而丢事实。M03 的正式迁移机制上线后由它接管口径。
  CREATE TABLE IF NOT EXISTS runs (
    id          TEXT PRIMARY KEY,
    session_id  TEXT,
    agent_id    TEXT,
    -- running | finished | failed | stopped | interrupted
    status      TEXT NOT NULL DEFAULT 'running',
    started_at  TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
  CREATE INDEX IF NOT EXISTS idx_runs_session_started ON runs(session_id, started_at);
`);

/**
 * S1：多智能体通讯账本（结构化信封）。
 *
 * 与 messages 表的分工：
 *   - messages 是「给用户看的对话气泡」（用户/assistant 两种角色）；
 *   - agent_messages 是「agent 之间/编排器与 agent 之间的协议事件」：
 *     派活、汇报、交接、升级、完成——用于审计、回放与上下文归因。
 * 两者同会话并存，互不替代。信封正文只存截断版（全文在 messages/账本里）。
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS agent_messages (
    id             TEXT PRIMARY KEY,
    session_id     TEXT NOT NULL,
    thread_id      TEXT,
    sender_kind    TEXT NOT NULL,
    sender_id      TEXT NOT NULL,
    sender_role    TEXT,
    recipients     TEXT NOT NULL,
    intent         TEXT NOT NULL,
    refs           TEXT,
    payload        TEXT NOT NULL,
    correlation_id TEXT,
    depends_on     TEXT,
    created_at     TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_messages_session ON agent_messages(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_agent_messages_corr ON agent_messages(correlation_id);
`);

/**
 * S2：群聊任务黑板（工作记忆，版本化）。
 *
 * 定位见设计：黑板是**当前任务的共享状态**，不是对话也不是长期记忆。
 *   - 与会话同生共死（TTL 由会话管理），高频改写；
 *   - 每次变更追加一个 version（append-only 版本链，可回看）；
 *   - 内容由编排器蒸馏写入，agent 只读；用户可以钉事实。
 * 长期化走记忆治理台（reflector → 候选 → 审批），不直接进 memory.db。
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS group_state (
    id             TEXT PRIMARY KEY,
    session_id     TEXT NOT NULL,
    version        INTEGER NOT NULL,
    plan           TEXT,
    decisions      TEXT,
    open_questions TEXT,
    artifacts      TEXT,
    notes          TEXT,
    evidence       TEXT,
    progress       TEXT,
    stall_count    INTEGER NOT NULL DEFAULT 0,
    resolved_at    TEXT,
    updated_by     TEXT NOT NULL,
    created_at     TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_group_state_session ON group_state(session_id, version DESC);
`);

/**
 * S5/P2：Run 检查点（时间旅行的锚点）。
 *
 * 每个关键相位（一次派活/一条汇报/收口）写一条：记录当时的黑板版本、
 * 协议信封数、消息数，以及一个紧凑 state_json。fork 时按 message_count
 * 截断复制消息、把黑板恢复成当时的版本 —— 这就是「从第 k 步分叉」。
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS run_checkpoints (
    id                 TEXT PRIMARY KEY,
    session_id         TEXT NOT NULL,
    label              TEXT NOT NULL,
    phase              TEXT,
    agent_id           TEXT,
    status             TEXT,
    blackboard_version INTEGER NOT NULL DEFAULT 0,
    envelope_count     INTEGER NOT NULL DEFAULT 0,
    message_count      INTEGER NOT NULL DEFAULT 0,
    state_json         TEXT,
    created_at         TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_run_checkpoints_session ON run_checkpoints(session_id, created_at);
`);

// 老库补列：黑板归档标记（归档一次后不再重复生成候选）
try {
  db.exec('ALTER TABLE group_state ADD COLUMN archived_at TEXT');
} catch {
  /* 已存在 */
}
// 老库补列：S5 进度台账 + 停滞计数
try {
  db.exec('ALTER TABLE group_state ADD COLUMN progress TEXT');
} catch {
  /* 已存在 */
}
try {
  db.exec('ALTER TABLE group_state ADD COLUMN stall_count INTEGER NOT NULL DEFAULT 0');
} catch {
  /* 已存在 */
}

/**
 * 幂等加列：先 PRAGMA 探测再 ALTER。
 *
 * 之前 sdk_session_id / agent_id 两处各写了一遍 try/catch，这次群聊要再加
 * 4 个列，继续复制粘贴会变成 6 份几乎相同的代码。抽成一个函数，
 * 顺便把「静默吞掉错误」改成打印告警 —— 迁移失败却不出声是最难查的一类问题。
 */
function ensureColumn(table: string, column: string, ddl: string): void {
  try {
    const info = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!info.some(col => col.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      // stderr（同上：本模块会被 kb stdio MCP 子进程 import，stdout 是协议通道）
      console.error(`[DB] 迁移：已为 ${table} 添加列 ${column}`);
    }
  } catch (err) {
    console.warn(`[DB] 迁移 ${table}.${column} 失败（已跳过）:`, err);
  }
}

// 历史库迁移：以下列在老库里都不存在，逐个补齐（可安全重复执行）
ensureColumn('sessions', 'sdk_session_id', 'sdk_session_id TEXT');
ensureColumn('chat_followups', 'group_options', 'group_options TEXT');
ensureColumn('group_state', 'resolved_at', 'resolved_at TEXT');
ensureColumn('sessions', 'agent_id', 'agent_id TEXT');
// 群聊三列。kind 用 NOT NULL DEFAULT，老会话自动落成 'direct'，语义正确。
ensureColumn('sessions', 'kind', "kind TEXT NOT NULL DEFAULT 'direct'");
ensureColumn('sessions', 'agent_ids', 'agent_ids TEXT');
ensureColumn('sessions', 'orchestration', 'orchestration TEXT');
ensureColumn('sessions', 'group_reply_owner', 'group_reply_owner TEXT');
ensureColumn('sessions', 'group_auto_review', 'group_auto_review INTEGER NOT NULL DEFAULT 0');
// 只迁移群默认模式，保留协调人、分工和历史消息中的点名记录。
db.exec("UPDATE sessions SET orchestration = 'dispatch' WHERE kind = 'group' AND orchestration = 'mention'");
// P4：工作目录 + 场景绑定。老会话这三列不存在，补齐后为 NULL（= 未指定），语义正确。
ensureColumn('sessions', 'cwd', 'cwd TEXT');
// A62：思考强度档位。老会话为 NULL（= 用 CLI 默认），语义正确。
ensureColumn('sessions', 'reasoning_effort', 'reasoning_effort TEXT');
ensureColumn('sessions', 'scenario_id', 'scenario_id TEXT');
ensureColumn('sessions', 'system_prompt', 'system_prompt TEXT');

// 旧版场景菜单的预设退出会话配置。用户自定义提示词和权限沿用原值。
const clearScenarioPreset = db.prepare(`
  UPDATE sessions
  SET scenario_id = NULL, system_prompt = CASE WHEN system_prompt = ? THEN NULL ELSE system_prompt END
  WHERE scenario_id = ?
`);
for (const scenario of SCENARIOS) clearScenarioPreset.run(scenario.systemPrompt, scenario.id);

ensureColumn('sessions', 'group_memory', 'group_memory TEXT');
ensureColumn('verifications', 'workspace_version', 'workspace_version TEXT');
/**
 * A123：会话级权限模式。老库里为 NULL = 「没选过」，读取侧按 'default' 处理，
 * 语义与迁移前完全一致（迁移前它本来每条消息都是 'default'）。
 *
 * 刻意用可空而不是 `NOT NULL DEFAULT 'default'`：这一档的「没设置过」和
 * 「显式选了 default」目前行为相同，但真到要区分「跟随 Agent 自带档位」时，
 * NULL 才有地方放。`pinned` 那种布尔位才需要 NOT NULL。
 */
ensureColumn('group_member_sessions', 'codex_sync', 'codex_sync TEXT');
// Message IDs of complete deliveries acknowledged by this exact native thread.
ensureColumn('group_member_sessions', 'received', 'received TEXT');
ensureColumn('sessions', 'permission_mode', 'permission_mode TEXT');
ensureColumn('messages', 'author_agent_id', 'author_agent_id TEXT');
ensureColumn('messages', 'assistant_name', 'assistant_name TEXT');
db.exec(`
  DROP TRIGGER IF EXISTS reset_member_sessions;
  DROP TRIGGER IF EXISTS reset_member_scope;
  CREATE TRIGGER reset_member_scope AFTER UPDATE OF cwd, permission_mode, group_memory, scenario_id ON sessions
  WHEN OLD.kind='group' AND (OLD.cwd IS NOT NEW.cwd OR OLD.permission_mode IS NOT NEW.permission_mode
    OR OLD.group_memory IS NOT NEW.group_memory OR OLD.scenario_id IS NOT NEW.scenario_id)
  BEGIN DELETE FROM group_member_sessions WHERE session_id = OLD.id; END;
  CREATE TRIGGER IF NOT EXISTS remove_departed_members AFTER UPDATE OF agent_ids ON sessions
  WHEN OLD.agent_ids IS NOT NEW.agent_ids
  BEGIN
    DELETE FROM group_member_sessions WHERE session_id = OLD.id AND NOT EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(NEW.agent_ids) THEN NEW.agent_ids ELSE '[]' END)
      WHERE value = group_member_sessions.agent_id
    );
  END;
  DROP TRIGGER IF EXISTS reset_edited_member_history;
`);
/**
 * Codex 线程创建时的权限档。
 *
 * 明确指定的沙箱策略在每轮请求时传给 exec。记录线程的权限档，
 * 由聊天路由阻止跨权限复用原生上下文。
 *
 * 老库为 NULL = 迁移前创建的线程，读取侧按 'default' 处理；与显式选择了
 * 非默认档位的本轮请求不一致时会丢掉续接令牌、强制新建线程（宁可丢一次
 * 上下文，也不让权限档位说谎）。
 */
ensureColumn('sessions', 'sdk_thread_permission', 'sdk_thread_permission TEXT');
ensureColumn('sessions', 'pinned', 'pinned INTEGER NOT NULL DEFAULT 0');
ensureColumn('sessions', 'archived_at', 'archived_at TEXT');
ensureColumn('sessions', 'sidebar_section', 'sidebar_section TEXT');
/**
 * A166（P1）：扩展的归一化前原文。
 *
 * `body` 是当前生效的正文（可能是归一化后 / 用户手改的），`body_original`
 * 只在「做过归一化」时非空，用来**一键回滚**。
 *
 * 为什么必须是单独一列而不是「再存一条 item」：归一化是可逆的视图变换，
 * 回滚要恢复的是同一行的同一个字段；拆成两条会让「来源数」「冲突判定」
 * 全部要重新定义（哪条算主？），代价远大于收益。
 *
 * 老库为 NULL = 从没归一化过，回滚按钮不出现，语义正确。
 */
ensureColumn('extension_item', 'body_original', 'body_original TEXT');
ensureColumn('extension_item', 'kept_drift', 'kept_drift TEXT');
/**
 * A98：会话所属项目。
 *
 * 三个值各有含义（A131 起）：**NULL** = 从没算过，交给
 * `backfillSessionProjects()` 按 cwd 回填；**''** = 用户亲手把这个会话从
 * 项目里摘掉了，回填必须跳过；**其它** = 指向 `projects.id`。
 * 刻意**不加外键**：SQLite 不支持给已有表 ALTER 出外键约束，硬加要整表
 * 重建；而这张表是本机唯一的真实对话数据，为了一个可空外键去重建它
 * 风险不对等。代价是读取侧必须容忍「project_id 指向一个不存在的项目」，
 * 这一点在 `getSessionProject()` 里兜住。
 */
ensureColumn('sessions', 'project_id', 'project_id TEXT');
// A226：待消费的会话交接摘要（跨 Agent 转交）。NULL = 没有待交接内容。
// 目标 Agent 成功回复并落库后才消费。切换记录另存当时的只读快照，便于核对。
ensureColumn('sessions', 'handoff_context', 'handoff_context TEXT');
db.exec(`
  -- Disposable per-message task events. Offsets only, no second transcript.
  CREATE TABLE IF NOT EXISTS session_task_events (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    events TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS task_events_by_session ON session_task_events(session_id);
  CREATE TRIGGER IF NOT EXISTS invalidate_task_events AFTER UPDATE OF session_id, role, content, blocks, author_agent_id, assistant_name ON messages
  BEGIN
    DELETE FROM session_task_events WHERE message_id = OLD.id;
  END;
  CREATE TRIGGER IF NOT EXISTS reset_direct_scope AFTER UPDATE OF cwd, permission_mode, system_prompt, scenario_id, kind ON sessions
  WHEN OLD.kind = 'direct' AND (OLD.cwd IS NOT NEW.cwd OR OLD.kind IS NOT NEW.kind
    OR COALESCE(OLD.permission_mode,'default') != COALESCE(NEW.permission_mode,'default')
    OR OLD.system_prompt IS NOT NEW.system_prompt OR OLD.scenario_id IS NOT NEW.scenario_id)
  BEGIN
    DELETE FROM group_member_sessions WHERE session_id = OLD.id;
    UPDATE sessions SET sdk_session_id=NULL, sdk_thread_permission=NULL WHERE id=OLD.id;
  END;
  CREATE TRIGGER IF NOT EXISTS reset_edited_member_history AFTER UPDATE OF content, author_agent_id, assistant_name, blocks ON messages
  WHEN OLD.content IS NOT NEW.content OR OLD.author_agent_id IS NOT NEW.author_agent_id
    OR OLD.assistant_name IS NOT NEW.assistant_name OR OLD.blocks IS NOT NEW.blocks
  BEGIN
    DELETE FROM group_member_sessions WHERE session_id=OLD.session_id;
    UPDATE sessions SET sdk_session_id=NULL, sdk_thread_permission=NULL WHERE id=OLD.session_id AND kind='direct';
  END;
`);

// Independent of sdk_session_id, which rotates on handoff and on a fresh retry.
db.exec(`CREATE TABLE IF NOT EXISTS local_conversation_links (
  conv_key TEXT PRIMARY KEY,
  native_key TEXT UNIQUE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE
);
-- Imported history may be opened after an existing Clab chat has already changed agents.
-- Retain its previous native identity without touching the session or copying messages.
CREATE TRIGGER IF NOT EXISTS remember_local_conversation_v4
AFTER UPDATE OF sdk_session_id, agent_id ON sessions
WHEN OLD.kind = 'direct' AND length(OLD.agent_id) BETWEEN 1 AND 128
 AND OLD.agent_id NOT GLOB '*[^a-zA-Z0-9_-]*'
 AND length(OLD.sdk_session_id) BETWEEN 8 AND 128
 AND OLD.sdk_session_id NOT GLOB '*[^a-zA-Z0-9_-]*'
 AND (OLD.sdk_session_id IS NOT NEW.sdk_session_id OR OLD.agent_id IS NOT NEW.agent_id)
BEGIN
  INSERT OR IGNORE INTO local_conversation_links(conv_key, native_key, session_id)
  VALUES (OLD.agent_id || ':' || OLD.sdk_session_id, OLD.agent_id || ':' || OLD.sdk_session_id, OLD.id);
END;
DROP TRIGGER IF EXISTS remember_local_conversation;
DROP TRIGGER IF EXISTS remember_local_conversation_v2;
DROP TRIGGER IF EXISTS remember_local_conversation_v3;`);
ensureColumn('local_conversation_links', 'native_store', 'native_store TEXT');
ensureColumn('local_conversation_links', 'imported_through', 'imported_through INTEGER');
ensureColumn('local_conversation_links', 'imported_tail_id', 'imported_tail_id TEXT');
ensureColumn('local_conversation_links', 'native_scope', 'native_scope TEXT');
db.exec('CREATE INDEX IF NOT EXISTS local_import_session ON local_conversation_links(session_id) WHERE imported_tail_id IS NOT NULL');

// The import boundary is not a receipt. Only a completed Clab turn establishes one.
export function localImport(sessionId: string) {
  return db.prepare(`SELECT native_key, native_scope, imported_tail_id FROM local_conversation_links
    WHERE session_id = ? AND imported_tail_id IS NOT NULL`).get(sessionId);
}

export function isAntigravityDesktopThread(sessionId: string, token: string): boolean {
  return !!db.prepare(`SELECT 1 FROM local_conversation_links
    WHERE session_id = ? AND native_key = ? AND native_store = 'antigravity'`).get(sessionId, 'antigravity:' + token);
}

ensureColumn('session_switches', 'handoff_summary', 'handoff_summary TEXT');
ensureColumn('session_switches', 'handoff_preview', 'handoff_preview TEXT');
ensureColumn('sessions', 'paused_message_id', 'paused_message_id TEXT');
ensureColumn('sessions', 'paused_reply_id', 'paused_reply_id TEXT');
ensureColumn('sessions', 'paused_permission_mode', 'paused_permission_mode TEXT');
ensureColumn('sessions', 'paused_guidance', 'paused_guidance TEXT');
ensureColumn('sessions', 'paused_dispatch_id', 'paused_dispatch_id TEXT');
// The same pause can also be resolved from the member chat or the task tree.
// Invalidate the controller's shortcut only for that exact child prompt.
for (const [name, event, changed] of [
  ['changed', 'UPDATE OF paused_message_id', 'AND NEW.paused_message_id IS NOT OLD.paused_message_id'],
  ['deleted', 'DELETE', ''],
]) {
  db.exec(`CREATE TRIGGER IF NOT EXISTS paused_dispatch_${name} AFTER ${event} ON sessions
    WHEN OLD.paused_message_id IS NOT NULL ${changed}
    BEGIN
      UPDATE sessions SET paused_message_id=NULL, paused_reply_id=NULL, paused_permission_mode=NULL,
        paused_guidance=NULL, paused_dispatch_id=NULL WHERE paused_dispatch_id=OLD.paused_message_id;
    END`);
}
// A229：项目任务的指派人（Agent id）。NULL = 未指派。
// 刻意**不校验**名册：指给一个还没装的 Agent 是合法的排班，装好即生效。
ensureColumn('project_tasks', 'assignee_agent_id', 'assignee_agent_id TEXT');
// P4-4：生图消息的图片块。老消息为 NULL（纯文本），语义正确。
ensureColumn('messages', 'images', 'images TEXT');
// P6：成本统计三列。老消息为 NULL —— 前端按「无数据」不渲染，不会显示 0 秒/$0 冒充有数据。
ensureColumn('messages', 'duration_ms', 'duration_ms INTEGER');
ensureColumn('messages', 'cost', 'cost REAL');
ensureColumn('messages', 'tokens', 'tokens INTEGER');
/**
 * 有序块序列（E2）。JSON 数组字符串，形如 [{"type":"thinking",...},{"type":"text",...}]。
 *
 * 为什么单独一列而不是继续拼进 content：content 只能表达「一段连续文本」，
 * 而「思考 → 正文 → 工具 → 正文」这种交错顺序是它装不下的。老消息该列为
 * NULL，读取侧用 legacyToBlocks() 从旧字段还原，不需要数据迁移。
 */
ensureColumn('messages', 'blocks', 'blocks TEXT');
ensureColumn('messages', 'kb_refs', 'kb_refs TEXT');
ensureColumn('messages', 'steered_run_id', 'steered_run_id TEXT');

/** node:sqlite 的 changes 在部分版本返回 BigInt，统一转成 number */
function toNumber(value: number | bigint): number {
  return typeof value === 'bigint' ? Number(value) : value;
}

/**
 * 参数归一化。
 *
 * better-sqlite3 会把 undefined / boolean 静默转换成 NULL / 0/1，
 * 而 node:sqlite 会直接抛 ERR_INVALID_ARG_TYPE。
 * 这里补回等价语义，使模板原有调用点无需逐个改造。
 */
type SqlValue = string | number | bigint | null | Uint8Array;

function bind(value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
  ) {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  return String(value);
}

/** SQLite 写入因磁盘空间不足失败（errcode 13 = SQLITE_FULL）。 */
export function isStorageFullError(error: unknown): boolean {
  const row = error as { errcode?: unknown; message?: unknown } | null;
  return row?.errcode === 13 || /SQLITE_FULL|database or disk is full/i.test(String(row?.message ?? ''));
}

// 类型定义
export interface DbSession {
  id: string;
  archived_at?: string | null;
  sidebar_section?: string | null;
  title: string;
  model: string;
  /** 该会话绑定的 Agent id，用于前端反查注册表（头像/状态/能力）。群聊时为 NULL */
  agent_id: string | null;
  sdk_session_id: string | null;
  /** 'direct' 一对一 | 'group' 群聊 */
  kind: string;
  /** 群聊成员 Agent id 的 JSON 数组字符串 */
  agent_ids: string | null;
  /** 群聊编排模式 */
  orchestration: string | null;
  group_reply_owner?: string | null;
  group_auto_review?: number;
  /** 工作目录。NULL = 用后端进程 cwd */
  cwd: string | null;
  /**
   * A62：推理/思考强度档位值（如 `low` / `xhigh`）。NULL = 不显式传参，
   * 用 CLI 自己的默认（等价 config.toml 里那一行）。
   *
   * 存的是**档位值**不是档位名：换语言、官方改译名都不影响已存的数据。
   */
  reasoning_effort: string | null;
  /** 场景模板 id（P4） */
  scenario_id: string | null;
  /** 会话级系统提示词（场景注入） */
  system_prompt: string | null;
  group_memory?: string | null;
  /**
   * A123：会话级权限模式（`'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'`）。
   *
   * NULL / undefined = 没选过 → 按 `'default'` 跑。存的是**枚举值本身**，
   * 不存中文标签（换语言不该让已存的数据失效）。
   *
   * 声明成可选是为了 `createSession()` 的调用点：绝大多数新建会话不指定档位，
   * 让每个调用点写一遍 `permission_mode: null` 只是噪音。
   */
  permission_mode?: string | null;
  /**
   * 创建 SDK 线程时实际生效的权限档（目前只有 Codex 用）。
   *
   * NULL = 迁移前创建的线程（当时没记录）。续接时与本轮档位不一致就强制
   * 新建线程，理由见 `ensureColumn('sessions', 'sdk_thread_permission', ...)`
   * 上方的注释。
   */
  sdk_thread_permission?: string | null;
  /**
   * A98：所属项目 id。NULL = 会话没绑定工作目录，或来自回填之前的旧数据。
   *
   * 可选声明是为了 `createSession()` 的调用点：建会话时通常先落库、
   * 再由路由层按 cwd 关联项目。读取侧请走 `getSessionProject()`，
   * 它会同时处理「列为 NULL」和「指向已删除项目」两种情况。
   */
  project_id?: string | null;
  /**
   * 置顶标记。1 = 钉在消息列表顶部；老库迁移后为 0。
   *
   * 声明成可选是为了 `createSession()` 的调用点：新建会话一定是未置顶的，
   * 让每个调用点都写一遍 `pinned: 0` 只是噪音。读取时列上永远有值
   * （NOT NULL DEFAULT 0），所以 `s.pinned === 1` 判断是安全的。
   */
  pinned?: number | null;
  /**
   * A226：待消费的会话交接摘要（跨 Agent 转交）。NULL = 没有交接。
   * 由 `POST /api/sessions/:id/handoff` 写入、下一轮 /api/chat 消费后清空；
   * 存的是已经裁剪好的纯文本，读取侧不需要再碰消息表。
   */
  handoff_context?: string | null;
  paused_message_id?: string | null;
  paused_reply_id?: string | null;
  paused_permission_mode?: string | null;
  paused_guidance?: string | null;
  /** Original user message in the directly dispatched member session. */
  paused_dispatch_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface DbSessionSwitch {
  id: string;
  session_id: string;
  kind: 'model' | 'agent';
  from_agent_id: string | null;
  from_model: string;
  to_agent_id: string | null;
  to_model: string;
  handoff_summary: string | null;
  handoff_preview?: string | null;
  created_at: string;
}

/** 对外返回用的会话切换记录（camelCase，与前端 `SessionSwitch` 对齐）。 */
export interface SessionSwitchRecord {
  id: string;
  sessionId: string;
  kind: 'model' | 'agent';
  fromAgentId: string | null;
  fromModel: string;
  toAgentId: string | null;
  toModel: string;
  handoffSummary?: string;
  handoffPreview?: HandoffPreview;
  createdAt: string;
}

export interface DbMessage {
  id: string;
  session_id: string;
  role: 'user' | 'assistant';
  content: string;
  model: string | null;
  /** 群聊里这条消息出自哪个 Agent */
  author_agent_id: string | null;
  assistant_name?: string | null;
  created_at: string;
  tool_calls: string | null;
  /** 生图消息的图片块 JSON 数组字符串（P4-4）。纯文本消息为 NULL */
  images: string | null;
  /** 这一轮回复的耗时（毫秒）。P6 成本统计；老消息为 NULL */
  duration_ms: number | null;
  /** 这一轮的费用（美元）。只有平台真给了账单价才有值 */
  cost: number | null;
  /** 这一轮消耗的 token 数。ACP 只有这个，没有费用 */
  tokens: number | null;
  /**
   * 有序内容块（E2）。JSON 数组字符串；老消息为 NULL。
   * 读取侧优先用它，为空再退回 content / tool_calls / images。
   */
  blocks: string | null;
  /** Redacted excerpts supplied for this answer. NULL for ordinary turns, [] for an empty search. */
  kb_refs?: string | null;
  /** An accepted follow-up belongs to this run, not a new unanswered turn. */
  steered_run_id?: string | null;
}

/**
 * 写入用的消息形态。
 *
 * `images` 是 P4-4 才加的列，绝大多数调用点写的是纯文本消息，不该被迫
 * 在每个 INSERT 处补一个 `images: null` —— 那是纯粹的噪音，而且将来再加
 * 一个可选列时会重演一遍。读取侧（`DbMessage`）仍保持严格，因为
 * `SELECT *` 出来的行里这些列一定存在。
 */
/**
 * 写入用的消息形态。
 *
 * `duration_ms` / `cost` / `tokens`（P6 成本统计）是**可选的**：用户消息
 * 和早期消息没有用量数据，缺省即 NULL。让它们必传只会逼着每个调用点
 * 写三个 null，把「没有数据」和「显式写 null」混为一谈。
 */
export type DbMessageInput = Omit<
  DbMessage,
  'images' | 'duration_ms' | 'cost' | 'tokens' | 'blocks'
> & {
  images?: string | null;
  duration_ms?: number | null;
  cost?: number | null;
  tokens?: number | null;
  /** 有序内容块 JSON（E2）。不传 = NULL，读取侧退回旧字段 */
  blocks?: string | null;
};

// ============= 项目操作（A98）=============

export interface DbProject {
  id: string;
  /** 归一化后的绝对路径（小写 + 正斜杠 + 无尾斜杠） */
  path: string;
  name: string;
  created_at: string;
  last_opened_at: string;
}

/**
 * 按归一化路径查项目。传进来的 `cwd` 会先归一化，
 * 所以调用方不需要关心 `E:\a\b` 和 `e:/a/b/` 的差异。
 */
export function getProjectByPath(cwd: string): DbProject | undefined {
  const normalized = normalizeProjectPath(cwd);
  if (!normalized) return undefined;
  const stmt = db.prepare('SELECT * FROM projects WHERE path = ?');
  return stmt.get(normalized) as unknown as DbProject | undefined;
}

export function getProject(id: string): DbProject | undefined {
  const stmt = db.prepare('SELECT * FROM projects WHERE id = ?');
  return stmt.get(id) as unknown as DbProject | undefined;
}

export function listProjects(): DbProject[] {
  return db
    .prepare('SELECT * FROM projects ORDER BY last_opened_at DESC')
    .all() as unknown as DbProject[];
}

/**
 * 取或建。**同一个目录永远只有一个项目** —— 靠 projects.path 的唯一约束
 * 兜底，而不是靠先查后插（并发下那有窗口期）。
 *
 * 这里用 `INSERT ... ON CONFLICT(path) DO UPDATE` 而不是
 * `INSERT OR IGNORE` + 再查：后者要两次往返，而且 ON CONFLICT 可以在
 * 同一条语句里顺手刷新 last_opened_at。
 */
export function getOrCreateProject(cwd: string, name?: string): DbProject | undefined {
  const normalized = normalizeProjectPath(cwd);
  if (!normalized) return undefined;
  const now = new Date().toISOString();
  // 显示名用**原始** cwd 推导（保留大小写），键和唯一约束才用归一化路径
  const displayName = (name ?? '').trim() || defaultProjectName(cwd) || normalized;

  db.prepare(
    `INSERT INTO projects (id, path, name, created_at, last_opened_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET last_opened_at = excluded.last_opened_at`
  ).run(crypto.randomUUID(), normalized, displayName, now, now);

  return getProjectByPath(normalized);
}

/** 刷新「最近打开」，用于项目列表排序 */
export function touchProject(id: string): void {
  db.prepare('UPDATE projects SET last_opened_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    id
  );
}

export function renameProject(id: string, name: string): boolean {
  const clean = String(name ?? '').trim();
  if (!clean) return false;
  const r = db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(clean, id);
  return toNumber(r.changes) > 0;
}

/**
 * 删除项目：先把会话标成「用户主动解除归属」再删行。
 *
 * 为什么手动解绑而不是靠外键级联：project_id 是 ALTER 出来的列，加不了
 * 外键（见上面 ensureColumn 的说明）。这里必须自己收拾干净，
 * 否则会留下指向不存在项目的 session，读取侧就得永远防着。
 *
 * A131：解绑写的是**空串**而不是 NULL，这两个值不是一回事 ——
 * NULL = 「从没算过」（存量数据，交给 `backfillSessionProjects()` 回填），
 * '' = 「算过，而且用户亲手把它从项目里摘掉了」（回填必须跳过）。
 * 以前这里写 NULL，于是启动回填照着还留着的 cwd 把项目**重新建回来**，
 * 用户看到的正是「删掉的项目每次打开又出现」。
 *
 * 读取侧不受影响：`getSessionProject()` 判的是真值，'' 与 NULL 一样会
 * 回落到「按 cwd 现算」，所以记忆分区仍按路径走 —— 摘掉分组不该把
 * 那个目录的记忆一起抹成全局。
 *
 * **不删记忆文件** —— 那是用户的真实内容，删项目行不等于想扔掉记忆。
 */
export function deleteProject(id: string): boolean {
  db.prepare(`UPDATE sessions SET project_id = '' WHERE project_id = ?`).run(id);
  const r = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  return toNumber(r.changes) > 0;
}

// ── 项目任务（A119）──────────────────────────────────────────────────────

/** 任务状态三档。与 project_tasks.status 的取值一一对应。 */
export type ProjectTaskStatus = 'todo' | 'doing' | 'done';

export interface DbProjectTask {
  id: string;
  project_id: string;
  title: string;
  status: ProjectTaskStatus;
  /**
   * A229：指派的 Agent id。NULL = 未指派。
   * 票与成员解耦的落点：票不绑死某个人，改派只是改这个字段，
   * 状态机（todo/doing/done）跟着票走、不跟着人走。
   */
  assignee_agent_id?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * 列表顺序：未完成在前、完成沉底，同档内按创建时间正序。
 *
 * 为什么在 SQL 里排而不是前端排：`status` 是文本，'doing' < 'done' < 'todo'
 * 的字典序恰好不是业务顺序。用 CASE 显式给出优先级，前端拿到的就是终态 ——
 * 否则「列表栏和详情页各排一次」迟早有一处漏改。
 */
const TASK_ORDER_SQL = `
  ORDER BY CASE status WHEN 'doing' THEN 0 WHEN 'todo' THEN 1 ELSE 2 END,
           created_at ASC
`;

export function listProjectTasks(projectId: string): DbProjectTask[] {
  return db
    .prepare(`SELECT * FROM project_tasks WHERE project_id = ? ${TASK_ORDER_SQL}`)
    .all(projectId) as unknown as DbProjectTask[];
}

export function getProjectTask(id: string): DbProjectTask | undefined {
  return db.prepare('SELECT * FROM project_tasks WHERE id = ?').get(id) as unknown as
    | DbProjectTask
    | undefined;
}

export function createProjectTask(projectId: string, title: string): DbProjectTask {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO project_tasks (id, project_id, title, status, created_at, updated_at)
     VALUES (?, ?, ?, 'todo', ?, ?)`
  ).run(id, projectId, title, now, now);
  return getProjectTask(id)!;
}

/**
 * 更新任务。只认 `title` / `status` 两个字段 —— 状态必须是那三档之一。
 *
 * 非法 status 一律**拒绝并返回 undefined**，而不是静默改成 'todo'：
 * 静默纠正会让前端一个写错的按钮看起来「点了有反应」，实际把任务
 * 重置了，最难查的那种。
 */
export function updateProjectTask(
  id: string,
  updates: { title?: string; status?: string; assignee?: string | null }
): DbProjectTask | undefined {
  const fields: string[] = [];
  // A229：assignee 可传 null（撤销指派），值列放宽成 string | null
  const values: Array<string | null> = [];

  if (typeof updates.title === 'string' && updates.title.trim()) {
    fields.push('title = ?');
    values.push(updates.title.trim());
  }
  if (updates.status !== undefined) {
    if (!isProjectTaskStatus(updates.status)) return undefined;
    fields.push('status = ?');
    values.push(updates.status);
  }
  // A229：指派。与 reasoning_effort 同构 —— null = 撤销指派（清成 NULL），
  // undefined = 这一项不动。
  if (updates.assignee !== undefined) {
    fields.push('assignee_agent_id = ?');
    values.push(updates.assignee);
  }
  if (fields.length === 0) return getProjectTask(id);

  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);

  const r = db.prepare(`UPDATE project_tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  if (toNumber(r.changes) === 0) return undefined;
  return getProjectTask(id);
}

export function deleteProjectTask(id: string): boolean {
  const r = db.prepare('DELETE FROM project_tasks WHERE id = ?').run(id);
  return toNumber(r.changes) > 0;
}

export function isProjectTaskStatus(v: unknown): v is ProjectTaskStatus {
  return v === 'todo' || v === 'doing' || v === 'done';
}

/**
 * 取会话所属项目。**容忍三种残缺**：没绑目录、project_id 为空、
 * project_id 指向已删除的项目。三种都返回 undefined，调用方退化成全局记忆。
 */
export function getSessionProject(sessionId: string): DbProject | undefined {
  const session = getSession(sessionId);
  if (!session) return undefined;
  if (session.project_id) {
    const byId = getProject(session.project_id);
    if (byId) return byId;
  }
  // project_id 缺失或已失效：按 cwd 现算一个（不落库，避免读操作写库）
  if (session.cwd) return getProjectByPath(session.cwd);
  return undefined;
}

/**
 * 存量回填：把「从没算过项目归属」的老会话按 cwd 关联到项目。
 *
 * 只吃 `project_id IS NULL`。**空串是另一回事** —— 它表示用户亲手把这个
 * 会话从项目里摘掉了（见 `deleteProject`），回填必须跳过它，否则删除动作
 * 会在下一次启动时被完整撤销。
 *
 * `cwd` 为空的会话（纯问答、没指定目录）保持 NULL —— 它们本来就不属于任何
 * 项目，硬塞一个「当前进程目录」反而会让它们的记忆错误地共享到一个假项目里。
 *
 * A131：目录在磁盘上已经不存在的一律跳过，与 `POST /api/projects` 用**同一把
 * 尺子**（`validateDirectory`）。此前两条路口径不一致：手动建项目要校验存在，
 * 回填不校验 —— 于是用户删掉的文件夹反而每次启动都被复活成一个项目。
 * 跳过时保持 NULL，所以目录哪天回来（外接盘、重新 clone）还能正常关联上。
 */
export function backfillSessionProjects(): number {
  const rows = db
    .prepare(
      `SELECT id, cwd FROM sessions
       WHERE project_id IS NULL AND cwd IS NOT NULL AND cwd != ''`
    )
    .all() as unknown as Array<{ id: string; cwd: string }>;

  let linked = 0;
  let skipped = 0;
  for (const row of rows) {
    if (!fs.existsSync(row.cwd)) {
      skipped++;
      continue;
    }
    const project = getOrCreateProject(row.cwd);
    if (!project) continue;
    db.prepare('UPDATE sessions SET project_id = ? WHERE id = ?').run(project.id, row.id);
    linked++;
  }
  if (skipped > 0) {
    console.log(`[DB] 项目回填：${linked} 个会话已关联，${skipped} 个因目录已不存在而跳过`);
  }
  return linked;
}

// ============= 会话操作 =============

// 获取所有会话
export function getAllSessions(): DbSession[] {
  const stmt = db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC');
  return stmt.all() as unknown as DbSession[];
}

export const sessionChanges = createSessionChanges(db);

export function getSessionsWithMessageCounts(includeArchived = false, includePreview = false, ids?: string[]) {
  const preview = includePreview ? `, (SELECT id FROM messages WHERE session_id = sessions.id
    ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_message_id, (SELECT substr(content, 1, 4096) FROM messages
    WHERE session_id = sessions.id AND content <> '' ORDER BY created_at DESC, rowid DESC LIMIT 1) AS preview,
    CASE WHEN sessions.agent_id='opencode' THEN (
      SELECT CASE WHEN role='assistant' AND author_agent_id='opencode' AND tool_calls IS NULL THEN substr(blocks,1,4096) END
      FROM messages WHERE session_id=sessions.id ORDER BY created_at DESC, rowid DESC LIMIT 1
    ) END AS previewBlocks` : '';
  const rows = db.prepare(`SELECT sessions.*,
    (SELECT source FROM session_client_actions WHERE session_id = sessions.id ORDER BY id DESC LIMIT 1) AS client_source,
    (SELECT COUNT(*) FROM messages WHERE session_id = sessions.id) AS messageCount${preview}
    FROM sessions WHERE (? OR archived_at IS NULL)
    ${ids ? 'AND sessions.id IN (SELECT value FROM json_each(?))' : ''} ORDER BY updated_at DESC`
  ).all(Number(includeArchived), ...(ids ? [JSON.stringify(ids)] : [])) as unknown as Array<DbSession & {
    messageCount: number; preview?: string | null; client_source: string | null; previewBlocks?: string; previewFailure?: string;
  }>;
  if (includePreview) for (const row of rows) {
    const failure = openCodeRefusalOnly(row.previewBlocks);
    delete row.previewBlocks;
    if (failure) row.previewFailure = failure.kind;
    row.preview = conversationExcerpt(failure?.reason ?? row.preview);
  }
  return rows;
}

export function setSessionArchived(id: string, archived: boolean): DbSession | undefined {
  db.prepare(`UPDATE sessions SET archived_at = CASE WHEN ? THEN COALESCE(archived_at, ?) ELSE NULL END
    WHERE id = ?`).run(Number(archived), new Date().toISOString(), id);
  return getSession(id);
}

// 获取单个会话
export function getSession(id: string): DbSession | undefined {
  const stmt = db.prepare('SELECT * FROM sessions WHERE id = ?');
  return stmt.get(id) as unknown as DbSession | undefined;
}

/**
 * A63：最近用过的目录（工作区面板的「最近目录」列表）。
 *
 * 口径：**用过才算**——只从 sessions.cwd 里取，按这些会话的最后活跃时间倒序。
 * 不另建一张「最近目录表」：那样会出现「选过但从没在会话里用过」的幽灵条目，
 * 两份数据还会各说各话。目录被所有会话放弃（cwd 清空）后自然消失。
 *
 * `MAX(updated_at)` 而不是 `ORDER BY updated_at`：同一个目录可能被多个会话
 * 同时引用，GROUP BY 之后取它**最近一次被用到**的时间，才符合「最近」的语义。
 *
 * ## A131：分组键必须是归一化路径，不是原始字符串
 *
 * `sessions.cwd` 存的是用户当初怎么写就怎么落的原样字符串，所以同一个目录会有
 * 好几种写法。实测：`c:/users/me/downloads/ack-v1` 与
 * `C:\Users\me\Downloads\ACK-v1` 并存 —— 列表里于是出现「ack-v1 / ACK-v1」
 * 两条，点掉一条另一条照旧。这里按 `normalizeProjectPath` 归一之后再去重，
 * **代表值取该目录最近一次被使用时的那条原样写法**：显示成 `ack-v1` 还是
 * `ACK-v1` 由用户决定，不由小写化替他决定。
 *
 * 点过 × 的在这里剔除，清单见 `server/dismissed-dirs.ts`。
 */
export function getRecentDirectories(limit = 8): string[] {
  const rows = db
    .prepare(`
      SELECT cwd, MAX(updated_at) AS last_used
      FROM sessions
      WHERE cwd IS NOT NULL AND cwd != ''
      GROUP BY cwd
      ORDER BY last_used DESC
    `)
    .all() as unknown as Array<{ cwd: string }>;

  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    const key = normalizeProjectPath(row.cwd);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (isDismissed(row.cwd)) continue;
    out.push(row.cwd);
    if (out.length >= limit) break;
  }
  return out;
}

// 创建会话
export function createSession(session: DbSession, options?: { assistantTopic: true }): DbSession {
  if (isAssistantTopic(session.id) && !options?.assistantTopic) throw new Error('请从「我的助理」新建对话。');
  const stmt = db.prepare(`
    INSERT INTO sessions (
      id, title, model, agent_id, sdk_session_id,
      kind, agent_ids, orchestration, group_reply_owner, group_auto_review,
      cwd, reasoning_effort, scenario_id, system_prompt, permission_mode, pinned, project_id,
      created_at, updated_at, archived_at, sidebar_section
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    bind(session.id),
    bind(session.title),
    bind(session.model),
    bind(session.agent_id),
    bind(session.sdk_session_id),
    bind(session.kind ?? 'direct'),
    bind(session.agent_ids),
    bind(session.orchestration),
    bind(session.group_reply_owner),
    session.group_auto_review ?? 0,
    bind(session.cwd),
    bind(session.reasoning_effort),
    bind(session.scenario_id),
    bind(session.system_prompt),
    bind(session.permission_mode ?? null),
    bind(session.pinned ?? 0),
    bind(session.project_id),
    bind(session.created_at),
    bind(session.updated_at),
    bind(session.archived_at ?? null),
    bind(session.sidebar_section ?? null)
  );
  return session;
}

// 更新会话
export function updateSession(
  id: string,
  updates: Partial<
    Pick<
      DbSession,
      | 'title'
      | 'model'
      | 'sdk_session_id'
      | 'agent_id'
      | 'kind'
      | 'agent_ids'
      | 'orchestration'
      | 'group_reply_owner'
      | 'group_auto_review'
      | 'cwd'
      | 'reasoning_effort'
      | 'scenario_id'
      | 'system_prompt'
      | 'group_memory'
      | 'permission_mode'
      | 'sdk_thread_permission'
      | 'pinned'
      | 'sidebar_section'
      | 'project_id'
      | 'handoff_context'
      | 'paused_message_id'
      | 'paused_reply_id'
      | 'paused_permission_mode'
      | 'paused_guidance'
      | 'paused_dispatch_id'
    >
  >
): boolean {
  const fields: string[] = [];
  const values: Array<string | number | null> = [];

  if (updates.title !== undefined) {
    fields.push('title = ?');
    values.push(updates.title);
  }
  if (updates.model !== undefined) {
    fields.push('model = ?');
    values.push(updates.model);
  }
  if (updates.sdk_session_id !== undefined) {
    fields.push('sdk_session_id = ?');
    values.push(updates.sdk_session_id);
  }
  if (updates.agent_id !== undefined) {
    fields.push('agent_id = ?');
    values.push(updates.agent_id);
  }
  if (updates.kind !== undefined) {
    fields.push('kind = ?');
    values.push(updates.kind);
  }
  if (updates.agent_ids !== undefined) {
    fields.push('agent_ids = ?');
    values.push(updates.agent_ids);
  }
  if (updates.orchestration !== undefined) {
    fields.push('orchestration = ?');
    values.push(updates.orchestration);
  }
  if (updates.group_reply_owner !== undefined) {
    fields.push('group_reply_owner = ?');
    values.push(updates.group_reply_owner);
  }
  if (updates.group_auto_review !== undefined) {
    fields.push('group_auto_review = ?');
    values.push(updates.group_auto_review);
  }
  if (updates.cwd !== undefined) {
    fields.push('cwd = ?');
    values.push(updates.cwd);
  }
  // A62：与 cwd 同构 —— 传 null 是「清空档位回到 CLI 默认」，
  // 不能和 undefined（这一项不更新）混为一个语义。
  if (updates.reasoning_effort !== undefined) {
    fields.push('reasoning_effort = ?');
    values.push(updates.reasoning_effort);
  }
  if (updates.scenario_id !== undefined) {
    fields.push('scenario_id = ?');
    values.push(updates.scenario_id);
  }
  if (updates.system_prompt !== undefined) {
    fields.push('system_prompt = ?');
    values.push(updates.system_prompt);
  }
  if (updates.group_memory !== undefined) {
    fields.push('group_memory = ?');
    values.push(updates.group_memory);
  }
  // A123：与 reasoning_effort 同构 —— null = 清空（回到「没选过」），
  // undefined = 这一项不动。合法性由路由层校验，这里不认值只认列。
  if (updates.permission_mode !== undefined) {
    fields.push('permission_mode = ?');
    values.push(updates.permission_mode);
  }
  // 线程创建档位：与 permission_mode 同构，null = 清空（下次续接一律新建）。
  if (updates.sdk_thread_permission !== undefined) {
    fields.push('sdk_thread_permission = ?');
    values.push(updates.sdk_thread_permission);
  }
  // A226：交接摘要。与上面两列同构 —— null = 消费完毕（清空），undefined = 不动。
  if (updates.handoff_context !== undefined) {
    fields.push('handoff_context = ?');
    values.push(updates.handoff_context);
  }
  if (updates.paused_message_id !== undefined) {
    fields.push('paused_message_id = ?');
    values.push(updates.paused_message_id);
    fields.push('paused_dispatch_id = ?');
    values.push(updates.paused_dispatch_id ?? null);
  }
  if (updates.paused_reply_id !== undefined) {
    fields.push('paused_reply_id = ?');
    values.push(updates.paused_reply_id);
  }
  if (updates.paused_permission_mode !== undefined) {
    fields.push('paused_permission_mode = ?');
    values.push(updates.paused_permission_mode);
  }
  if (updates.paused_guidance !== undefined) {
    fields.push('paused_guidance = ?');
    values.push(updates.paused_guidance);
  }
  if (updates.pinned !== undefined) {
    fields.push('pinned = ?');
    values.push(updates.pinned ? 1 : 0);
  }
  if (updates.sidebar_section !== undefined) {
    fields.push('sidebar_section = ?');
    values.push(updates.sidebar_section);
  }
  // A98：换工作目录时项目跟着换。传 null = 解除项目绑定（cwd 被清空）。
  if (updates.project_id !== undefined) {
    fields.push('project_id = ?');
    values.push(updates.project_id);
  }

  if (fields.length === 0) return false;

  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);

  const stmt = db.prepare(`UPDATE sessions SET ${fields.join(', ')} WHERE id = ?`);
  const result = stmt.run(...values.map(bind));
  return toNumber(result.changes) > 0;
}

/**
 * A212：作废一个 Agent 全部会话的 CLI 续接令牌（`sdk_session_id` 置 null）。
 *
 * WorkBuddy 换数据根后，旧根时代发出的令牌指向旧根下的 CLI 会话 —— 在新根
 * 里读不到转录、后端也没登记，续接只会得到 `No conversation found`。这里
 * 一次性作废整批，代价是这些会话下轮起从全新 CLI 会话开始（聊天记录不动）。
 *
 * 单聊、群聊均按 agent_id 精确匹配。
 */
export function invalidateAgentResumeTokens(agentId: string): number {
  db.prepare('DELETE FROM group_member_sessions WHERE agent_id = ?').run(agentId);
  const stmt = db.prepare(
    'UPDATE sessions SET sdk_session_id = NULL WHERE agent_id = ? AND sdk_session_id IS NOT NULL'
  );
  const result = stmt.run(bind(agentId));
  return toNumber(result.changes);
}

// 删除会话
export function deleteSession(id: string): boolean {
  let changed: boolean;
  db.exec('BEGIN');
  try {
    changed = toNumber(db.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes) > 0;
    // Older profiles may have a messages table without ON DELETE CASCADE.
    // Keep cleanup scoped to a session we actually deleted in this transaction.
    if (changed) db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
    for (const table of ['agent_messages', 'group_state', 'run_checkpoints', 'session_switches']) {
      db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  if (changed) notifyKbPersist({ type: 'session-deleted', sessionId: id });
  return changed;
}

/**
 * 清空一个会话的所有消息，**保留会话本身**（P7「删除聊天记录」）。
 *
 * 与 `deleteSession` 的区别是意图：退出群聊/删除会话走 deleteSession
 * （整条记录消失，列表里再也看不到）；删除聊天记录走这里 ——
 * 群还在、成员还在、绑定场景还在，只是消息从头开始。
 * 外键是 ON DELETE CASCADE，所以别用 deleteSession 的 SQL 顺手做这件事。
 */
export function deleteMessagesBySession(sessionId: string): number {
  let changed: number;
  db.exec('BEGIN');
  try {
    const stmt = db.prepare('DELETE FROM messages WHERE session_id = ?');
    const result = stmt.run(bind(sessionId));
    changed = toNumber(result.changes);
    // 切换状态也是这段对话记录的一部分：删聊天记录时一起清掉，
    // 否则空会话会挂着一条指向旧上下文的切换状态。
    db.prepare('DELETE FROM session_switches WHERE session_id = ?').run(bind(sessionId));
    db.prepare('DELETE FROM chat_followups WHERE session_id = ?').run(bind(sessionId));
    db.prepare(`UPDATE sessions SET handoff_context = NULL, sdk_session_id = NULL, sdk_thread_permission = NULL,
      paused_message_id = NULL, paused_reply_id = NULL, paused_permission_mode = NULL, paused_guidance = NULL,
      paused_dispatch_id = NULL WHERE id = ?`).run(bind(sessionId));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  if (changed > 0) notifyKbPersist({ type: 'messages-deleted', sessionId });
  return changed;
}

export function withTransaction<T>(fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// ============= 消息操作 =============

// A sidebar hover must not load the transcript, tool payloads or attachments.
export function getSessionPreview(sessionId: string) {
  return db.prepare(`SELECT substr(content, 1, 1024) AS text, created_at AS at FROM messages
    WHERE session_id = ? AND content <> '' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(sessionId);
}

// 获取会话的所有消息
export function getMessagesBySession(sessionId: string): DbMessage[] {
  const stmt = db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC');
  return stmt.all(sessionId) as unknown as DbMessage[];
}

// ============= 会话切换记录 =============

function toSessionSwitch(row: DbSessionSwitch): SessionSwitchRecord {
  let handoffPreview: HandoffPreview | undefined;
  if (row.handoff_preview) {
    try { handoffPreview = readHandoffPreview(JSON.parse(row.handoff_preview)); } catch { /* Legacy record. */ }
  }
  return {
    ...(handoffPreview && { handoffPreview }),
    id: row.id,
    sessionId: row.session_id,
    kind: row.kind,
    fromAgentId: row.from_agent_id ?? null,
    fromModel: row.from_model ?? '',
    toAgentId: row.to_agent_id ?? null,
    toModel: row.to_model ?? '',
    ...(row.handoff_summary ? { handoffSummary: row.handoff_summary } : {}),
    createdAt: row.created_at,
  };
}

export function createSessionSwitch(input: {
  sessionId: string;
  kind: 'model' | 'agent';
  fromAgentId?: string | null;
  fromModel?: string | null;
  toAgentId?: string | null;
  toModel?: string | null;
  handoffSummary?: string;
  handoffPreview?: HandoffPreview;
  createdAt?: string;
}): SessionSwitchRecord {
  const row: DbSessionSwitch = {
    id: crypto.randomUUID(),
    session_id: input.sessionId,
    kind: input.kind,
    from_agent_id: input.fromAgentId ?? null,
    from_model: input.fromModel ?? '',
    to_agent_id: input.toAgentId ?? null,
    to_model: input.toModel ?? '',
    handoff_summary: input.handoffSummary || null,
    handoff_preview: input.handoffPreview ? JSON.stringify(input.handoffPreview) : null,
    created_at: input.createdAt ?? new Date().toISOString(),
  };
  db.prepare(`
    INSERT INTO session_switches (id, session_id, kind, from_agent_id, from_model, to_agent_id, to_model, handoff_summary, handoff_preview, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    bind(row.id),
    bind(row.session_id),
    bind(row.kind),
    bind(row.from_agent_id),
    bind(row.from_model),
    bind(row.to_agent_id),
    bind(row.to_model),
    bind(row.handoff_summary),
    bind(row.handoff_preview ?? null),
    bind(row.created_at)
  );
  return toSessionSwitch(row);
}

export function getSwitchesBySession(sessionId: string): SessionSwitchRecord[] {
  const rows = db.prepare(
    'SELECT * FROM session_switches WHERE session_id = ? ORDER BY created_at ASC, rowid ASC'
  ).all(bind(sessionId)) as unknown as DbSessionSwitch[];
  return rows.map(toSessionSwitch);
}

// ============= S1：多智能体通讯账本 =============

import type { AgentMessage } from '../shared/agent-messages.js';

interface DbAgentMessageRow {
  id: string;
  session_id: string;
  thread_id: string | null;
  sender_kind: string;
  sender_id: string;
  sender_role: string | null;
  recipients: string;
  intent: string;
  refs: string | null;
  payload: string;
  correlation_id: string | null;
  depends_on: string | null;
  created_at: string;
}

function rowToAgentMessage(r: DbAgentMessageRow): AgentMessage {
  let recipients: string[] | 'group' = 'group';
  try {
    const parsed = JSON.parse(r.recipients);
    recipients = parsed === 'group' ? 'group' : (parsed as string[]);
  } catch {
    /* 保持 group */
  }
  let refs = null;
  try {
    refs = r.refs ? JSON.parse(r.refs) : null;
  } catch {
    refs = null;
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = r.payload ? (JSON.parse(r.payload) as Record<string, unknown>) : {};
  } catch {
    payload = {};
  }
  let dependsOn: string[] = [];
  try {
    dependsOn = r.depends_on ? (JSON.parse(r.depends_on) as string[]) : [];
  } catch {
    dependsOn = [];
  }
  return {
    id: r.id,
    sessionId: r.session_id,
    threadId: r.thread_id,
    sender: { kind: r.sender_kind as AgentMessage['sender']['kind'], id: r.sender_id, role: r.sender_role ?? undefined },
    recipients,
    intent: r.intent as AgentMessage['intent'],
    refs,
    payload,
    correlationId: r.correlation_id,
    dependsOn,
    createdAt: r.created_at,
  };
}

/** 写一封协议信封（失败不抛：通讯审计不应阻断主链路）。 */
export function insertAgentMessage(m: AgentMessage): void {
  try {
    db.prepare(
      `INSERT OR REPLACE INTO agent_messages
       (id, session_id, thread_id, sender_kind, sender_id, sender_role, recipients, intent, refs, payload, correlation_id, depends_on, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      m.id,
      m.sessionId,
      m.threadId,
      m.sender.kind,
      m.sender.id,
      m.sender.role ?? null,
      JSON.stringify(m.recipients),
      m.intent,
      m.refs ? JSON.stringify(m.refs) : null,
      JSON.stringify(m.payload ?? {}),
      m.correlationId,
      m.dependsOn?.length ? JSON.stringify(m.dependsOn) : null,
      m.createdAt
    );
  } catch (err) {
    console.error('[DB] insertAgentMessage 失败（忽略）:', (err as Error).message);
  }
}

/** 按会话读协议信封（时间升序；回放与审计共用）。 */
export function listAgentMessages(sessionId: string, limit = 500): AgentMessage[] {
  const stmt = db.prepare(
    'SELECT * FROM agent_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?'
  );
  return (stmt.all(sessionId, limit) as unknown as DbAgentMessageRow[]).map(rowToAgentMessage);
}

/** 回放从最早的记录开始，侧栏则只取尚有聊天记录的最近一段。 */
export function recentAgentMessages(sessionId: string, limit: number): AgentMessage[] {
  const rows = db.prepare(`
    SELECT * FROM agent_messages WHERE session_id = ? AND created_at >= (
      SELECT min(created_at) FROM messages WHERE session_id = ? AND role = 'user'
    ) ORDER BY created_at DESC, rowid DESC LIMIT ?
  `).all(sessionId, sessionId, limit);
  return (rows as unknown as DbAgentMessageRow[]).reverse().map(rowToAgentMessage);
}

/**
 * 会话里最近一条用户消息的 id。
 *
 * 知识库工具的「每轮上限」用它当轮次键：用户每发一条消息，键就变一次，
 * 计数自然重置；同一条用户消息触发的多次工具调用共享同一个额度。
 * 不按「进程启动」或「时间窗口」算，是因为 CLI/SDK 进程可能跨轮复用。
 */
export function getLatestUserMessageId(sessionId: string): string | null {
  const row = db
    .prepare(
      `SELECT id FROM messages
       WHERE session_id = ? AND role = 'user'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(bind(sessionId)) as { id?: string } | undefined;
  return row?.id ?? null;
}

/**
 * 按 id 取单条消息（A99）。
 *
 * 文件核对要拿的是**落库的那份 blocks**，不是前端传来的块 —— 前端那份
 * 可能还在流式、也可能被本地补丁改过。核对结论必须基于持久化的记录，
 * 否则「核对」本身就成了另一个不可信的来源。
 */
export function getMessage(id: string): DbMessage | undefined {
  const stmt = db.prepare('SELECT * FROM messages WHERE id = ?');
  return stmt.get(bind(id)) as unknown as DbMessage | undefined;
}

// 创建消息
export function createMessage(message: DbMessageInput, options?: { unread: boolean }): DbMessage {
  const stmt = db.prepare(`
    INSERT INTO messages (id, session_id, role, content, model, author_agent_id, assistant_name, created_at, tool_calls, images, duration_ms, cost, tokens, blocks, kb_refs, steered_run_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    bind(message.id),
    bind(message.session_id),
    bind(message.role),
    bind(message.content),
    bind(message.model),
    bind(message.author_agent_id),
    bind(message.assistant_name),
    bind(message.created_at),
    bind(message.tool_calls),
    bind(message.images),
    bind(message.duration_ms),
    bind(message.cost),
    bind(message.tokens),
    bind(message.blocks),
    bind(message.kb_refs),
    bind(message.steered_run_id)
  );

  if (options?.unread && message.role === 'assistant' && (message.content.trim() || message.images)) {
    db.prepare('INSERT INTO unread_replies (message_id) VALUES (?)').run(message.id);
  }

  // 更新会话的 updated_at
  const updateStmt = db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?');
  updateStmt.run(bind(new Date().toISOString()), bind(message.session_id));

  // 返回值对齐 DbMessage：三个可选列没传就是 NULL，不是 undefined
  return {
    ...message,
    images: message.images ?? null,
    duration_ms: message.duration_ms ?? null,
    cost: message.cost ?? null,
    tokens: message.tokens ?? null,
    blocks: message.blocks ?? null,
    kb_refs: message.kb_refs ?? null,
  };
}

// Resolve only the latest preview per unread session. Never scan the transcript
// or count imported history, user prompts, tool events and orchestration notes.
export function unreadReplies() {
  return db.prepare(`WITH counts AS (
    SELECT m.session_id, count(*) AS total, max(u.seq) AS last
    FROM unread_replies u CROSS JOIN messages m ON m.id = u.message_id GROUP BY m.session_id
  )
  SELECT c.session_id AS sessionId, c.total AS count, c.last AS through, m.id AS messageId,
    m.author_agent_id AS author, m.created_at AS at, substr(m.content, 1, 160) AS preview
  FROM counts c JOIN unread_replies u ON u.seq = c.last JOIN messages m ON m.id = u.message_id`).all();
}

export function markRepliesRead(sessionId: string, through: number) {
  // A reply arriving between the displayed snapshot and this click stays unread.
  db.prepare(`DELETE FROM unread_replies WHERE seq IN (
    SELECT u.seq FROM unread_replies u CROSS JOIN messages m ON m.id = u.message_id
    WHERE u.seq <= ? AND m.session_id = ?
  )`).run(through, sessionId);
}

// 更新消息内容
export function updateMessage(
  id: string,
  updates: Partial<Pick<DbMessage, 'content' | 'tool_calls' | 'images' | 'blocks'>>
): boolean {
  const existing = getMessage(id);
  const fields: string[] = [];
  const values: Array<string | null> = [];

  if (updates.content !== undefined) {
    fields.push('content = ?');
    values.push(updates.content);
  }
  if (updates.tool_calls !== undefined) {
    fields.push('tool_calls = ?');
    values.push(updates.tool_calls);
  }
  if (updates.images !== undefined) {
    fields.push('images = ?');
    values.push(updates.images);
  }
  if (updates.blocks !== undefined) {
    fields.push('blocks = ?');
    values.push(updates.blocks);
  }

  if (fields.length === 0) return false;

  values.push(id);

  const stmt = db.prepare(`UPDATE messages SET ${fields.join(', ')} WHERE id = ?`);
  const result = stmt.run(...values.map(bind));
  const changed = toNumber(result.changes) > 0;
  // 图片/工具字段不影响正文索引；只有 content / blocks 变了才重建切片
  const affectsIndex = updates.content !== undefined || updates.blocks !== undefined;
  if (changed && affectsIndex && existing) {
    notifyKbPersist({ type: 'message-updated', sessionId: existing.session_id, messageId: id });
  }
  return changed;
}

// 删除消息
export function deleteMessage(id: string): boolean {
  const existing = getMessage(id);
  const stmt = db.prepare('DELETE FROM messages WHERE id = ?');
  const result = stmt.run(bind(id));
  const changed = toNumber(result.changes) > 0;
  if (changed && existing) {
    notifyKbPersist({ type: 'message-deleted', sessionId: existing.session_id, messageId: id });
  }
  return changed;
}

// 批量创建消息（用于保存对话）
export function createMessages(messages: DbMessageInput[]): void {
  const stmt = db.prepare(`
    INSERT INTO messages (id, session_id, role, content, model, author_agent_id, assistant_name, created_at, tool_calls, images, duration_ms, cost, tokens, blocks, kb_refs, steered_run_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN');
  try {
    for (const msg of messages) {
      stmt.run(
        bind(msg.id),
        bind(msg.session_id),
        bind(msg.role),
        bind(msg.content),
        bind(msg.model),
        bind(msg.author_agent_id),
        bind(msg.assistant_name),
        bind(msg.created_at),
        bind(msg.tool_calls),
        bind(msg.images),
        bind(msg.duration_ms),
        bind(msg.cost),
        bind(msg.tokens),
        bind(msg.blocks),
        bind(msg.kb_refs),
        bind(msg.steered_run_id)
      );
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

}

// 清空所有数据
export function clearAllData(): void {
  db.exec('DELETE FROM messages');
  db.exec('DELETE FROM sessions');
  notifyKbPersist({ type: 'all-cleared' });
}

// ============= Run 台账（M01）=============

export type RunRowStatus = 'running' | 'finished' | 'failed' | 'stopped' | 'interrupted';

export interface DbRunRow {
  id: string;
  session_id: string | null;
  agent_id: string | null;
  status: RunRowStatus;
  started_at: string;
  finished_at: string | null;
}

/**
 * 回合开始落一行台账。幂等（同一 runId 重复落忽略）：重连/重试路径可能
 * 重放 run_start，台账只关心「这一轮存在过」。
 *
 * 调用方包 try/catch：台账失败绝不能影响聊天主链路 —— 它是记账，不是闸门。
 */
export function markRunStarted(runId: string, sessionId: string | null, agentId: string | null): void {
  db.prepare(`
    INSERT INTO runs (id, session_id, agent_id, status, started_at, finished_at)
    VALUES (?, ?, ?, 'running', ?, NULL)
    ON CONFLICT(id) DO NOTHING
  `).run(bind(runId), bind(sessionId), bind(agentId), bind(new Date().toISOString()));
}

/** 回合收尾更新台账。status 映射：ok→finished、error→failed、aborted→stopped */
export function markRunFinished(
  runId: string,
  status: Exclude<RunRowStatus, 'running' | 'interrupted'>
): void {
  db.prepare('UPDATE runs SET status = ?, finished_at = ? WHERE id = ?').run(
    bind(status),
    bind(new Date().toISOString()),
    bind(runId)
  );
}

/**
 * harness 启动清算：上一代进程没来得及收尾的 run 一律记 interrupted。
 *
 * 这是「进行中的回合记中断、不假装完成」的落库终点 —— 崩溃的回合永远
 * 不会有一条假装跑完的助手消息（消息本就只在收尾时写），这里再把台账
 * 补成诚实状态。返回清算条数（诊断/闸门用）。
 */
export function sweepInterruptedRuns(): number {
  const info = db
    .prepare("UPDATE runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'")
    .run(bind(new Date().toISOString()));
  return Number(info.changes ?? 0);
}

export function listRuns(limit = 50): DbRunRow[] {
  return db
    .prepare('SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?')
    .all(bind(limit)) as unknown as DbRunRow[];
}

export function getLatestSessionRun(sessionId: string): DbRunRow | undefined {
  return db
    .prepare('SELECT * FROM runs WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
    .get(bind(sessionId)) as unknown as DbRunRow | undefined;
}

// ============= 验证结果（A97）=============

export interface DbVerification {
  id: string;
  session_id: string;
  /** 挂在哪条回答下面；NULL = 会话级验证 */
  message_id: string | null;
  command_id: string;
  command: string;
  kind: string;
  label: string | null;
  /** pass | fail | timeout | error */
  status: string;
  exit_code: number | null;
  duration_ms: number | null;
  output: string | null;
  output_truncated: number;
  workspace_version?: string | null;
  created_at: string;
}

/**
 * 写入一条验证结果。
 *
 * 同一 (session, message, command) 的旧结果会被**覆盖**而不是追加：
 * 用户改完代码重跑测试时，看到应该是「当前这次的结果」，而不是一串
 * 历史记录按时间排下来 —— 那样反而要自己判断哪条才是最新的。
 */
export function createVerification(v: DbVerification): DbVerification {
  db.prepare(
    'DELETE FROM verifications WHERE session_id = ? AND command_id = ? AND message_id IS ?'
  ).run(bind(v.session_id), bind(v.command_id), bind(v.message_id ?? null));

  db.prepare(`
    INSERT INTO verifications (
      id, session_id, message_id, command_id, command, kind, label,
      status, exit_code, duration_ms, output, output_truncated, workspace_version, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    bind(v.id),
    bind(v.session_id),
    bind(v.message_id ?? null),
    bind(v.command_id),
    bind(v.command),
    bind(v.kind),
    bind(v.label),
    bind(v.status),
    bind(v.exit_code),
    bind(v.duration_ms),
    bind(v.output),
    bind(v.output_truncated),
    bind(v.workspace_version ?? null),
    bind(v.created_at)
  );

  return v;
}

/** 一个会话下的全部验证结果（按时间升序，前端自行按消息分组） */
export function getVerificationsBySession(sessionId: string): DbVerification[] {
  return db
    .prepare('SELECT * FROM verifications WHERE session_id = ? ORDER BY created_at ASC')
    .all(bind(sessionId)) as unknown as DbVerification[];
}

/** 删掉某条消息的验证结果（消息被删/重生成时用） */
export function deleteVerificationsByMessage(messageId: string): void {
  db.prepare('DELETE FROM verifications WHERE message_id = ?').run(bind(messageId));
}

// ============= 过程能力档（P2） =============

export interface StoredCapabilityProfile extends CapabilityProfile {
  /** run_end 一定给；这里显式收窄，消费方不必再判 undefined */
  observed: EventCapability[];
  updatedAt: number;
}

/**
 * 记下一次 run 的观测结果（按三元组覆盖）。
 *
 * 没有 `observed` 的档不写：那说明调用方在 run_start 阶段就调了，
 * 写进去等于把"声明"记成"事实"——正是这张表要防的事。
 */
export function saveCapabilityProfile(profile: CapabilityProfile): void {
  if (!profile.observed) return;
  const key = capabilityKeyString(profile.key);
  db.prepare(`
    INSERT INTO agent_capabilities (cap_key, engine, model, gateway, declared, observed, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cap_key) DO UPDATE SET
      declared = excluded.declared,
      observed = excluded.observed,
      updated_at = excluded.updated_at
  `).run(
    bind(key),
    bind(profile.key.engine),
    bind(profile.key.model ?? null),
    bind(profile.key.gateway),
    bind(profile.declared ? JSON.stringify(profile.declared) : null),
    bind(JSON.stringify(profile.observed)),
    Date.now()
  );
}

/** 一个引擎最近一次被观测到的档（按 updatedAt 取最新） */
export function latestCapabilityProfileFor(engine: string): StoredCapabilityProfile | undefined {
  const row = db
    .prepare('SELECT * FROM agent_capabilities WHERE engine = ? ORDER BY updated_at DESC LIMIT 1')
    .get(bind(engine)) as Record<string, unknown> | undefined;
  return row ? parseCapabilityRow(row) : undefined;
}

function parseCapabilityRow(row: Record<string, unknown>): StoredCapabilityProfile {
  const parseList = (v: unknown): EventCapability[] | undefined => {
    if (typeof v !== 'string' || !v) return undefined;
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? (parsed as EventCapability[]) : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    key: {
      engine: String(row.engine ?? ''),
      ...(row.model ? { model: String(row.model) } : {}),
      gateway: String(row.gateway ?? ''),
    },
    ...(parseList(row.declared) ? { declared: parseList(row.declared) } : {}),
    observed: parseList(row.observed) ?? [],
    updatedAt: Number(row.updated_at) || 0,
  };
}

// ============= 真实标定结果（P3） =============

/**
 * 记下一次真实标定（按三元组覆盖）。
 *
 * 空能力清单也要写：标定跑成功了、一条过程事件都没给，这是一个**结论**，
 * 和「没标定过」（表里没有这一行）必须能分开。所以这里没有 `if (!length) return`。
 */
export function saveCapabilityProbe(key: CapabilityKey, probe: CapabilityProbe): void {
  db.prepare(`
    INSERT INTO agent_capability_probes
      (cap_key, engine, model, gateway, capabilities, probed_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(cap_key) DO UPDATE SET
      capabilities = excluded.capabilities,
      probed_at = excluded.probed_at
  `).run(
    bind(capabilityKeyString(key)),
    bind(key.engine),
    bind(key.model ?? null),
    bind(key.gateway),
    bind(JSON.stringify(probe.capabilities)),
    probe.at
  );
}

/** 某个三元组最近一次标定结果；没有就是 undefined（= 从没标定过） */
export function loadCapabilityProbe(key: CapabilityKey): CapabilityProbe | undefined {
  const row = db
    .prepare('SELECT capabilities, probed_at FROM agent_capability_probes WHERE cap_key = ?')
    .get(bind(capabilityKeyString(key))) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  let capabilities: EventCapability[];
  try {
    const parsed = JSON.parse(String(row.capabilities ?? ''));
    if (!Array.isArray(parsed)) return undefined;
    capabilities = parsed as EventCapability[];
  } catch {
    return undefined;
  }
  return { capabilities, at: Number(row.probed_at) || 0 };
}

export default db;

// ============= S2：群聊任务黑板 =============

export interface GroupStateRow {
  id: string;
  session_id: string;
  version: number;
  plan: string | null;
  decisions: string[];
  open_questions: string[];
  artifacts: Array<{ kind: string; id: string; label?: string }>;
  notes: string[];
  evidence: string[];
  /** S5：进度台账（每个 worker 的最新状态） */
  progress: Array<{ agentId: string; status: 'pending' | 'running' | 'done' | 'failed'; summary: string; updatedAt: string }>;
  /** S5：连续无进展的轮数（≥2 标停滞） */
  stall_count: number;
  updated_by: string;
  created_at: string;
  archived_at: string | null;
  resolved_at: string | null;
}

interface DbGroupStateRow {
  id: string;
  session_id: string;
  version: number;
  plan: string | null;
  decisions: string | null;
  open_questions: string | null;
  artifacts: string | null;
  notes: string | null;
  evidence: string | null;
  progress: string | null;
  stall_count: number | null;
  updated_by: string;
  created_at: string;
  archived_at: string | null;
  resolved_at: string | null;
}

function parseArr<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

function rowToGroupState(r: DbGroupStateRow): GroupStateRow {
  return {
    id: r.id,
    session_id: r.session_id,
    version: r.version,
    plan: r.plan,
    decisions: parseArr<string>(r.decisions),
    open_questions: parseArr<string>(r.open_questions),
    artifacts: parseArr<{ kind: string; id: string; label?: string }>(r.artifacts),
    notes: parseArr<string>(r.notes),
    evidence: parseArr<string>(r.evidence),
    progress: parseArr<{ agentId: string; status: 'pending' | 'running' | 'done' | 'failed'; summary: string; updatedAt: string }>(r.progress),
    stall_count: r.stall_count ?? 0,
    updated_by: r.updated_by,
    created_at: r.created_at,
    archived_at: r.archived_at ?? null,
    resolved_at: r.resolved_at ?? null,
  };
}

/** 最新一版黑板；没有返回 null。 */
export function getLatestGroupState(sessionId: string): GroupStateRow | null {
  const row = db
    .prepare('SELECT * FROM group_state WHERE session_id = ? ORDER BY version DESC LIMIT 1')
    .get(sessionId) as unknown as DbGroupStateRow | undefined;
  return row ? rowToGroupState(row) : null;
}

/** 最近的 N 个版本（升序），用于 UI 历史与回放。 */
export function listGroupStateVersions(sessionId: string, limit = 10): GroupStateRow[] {
  const rows = db
    .prepare('SELECT * FROM group_state WHERE session_id = ? ORDER BY version DESC LIMIT ?')
    .all(sessionId, Math.min(Math.max(limit, 1), 100)) as unknown as DbGroupStateRow[];
  return rows.reverse().map(rowToGroupState);
}

/** 标记当前版本已归档到记忆（只归档一次）。 */
export function markGroupStateArchived(sessionId: string): void {
  db.prepare(
    'UPDATE group_state SET archived_at = ? WHERE session_id = ? AND version = (SELECT MAX(version) FROM group_state WHERE session_id = ?)'
  ).run(new Date().toISOString(), sessionId, sessionId);
}

/** 追加一个新版本（version = latest + 1）。 */
export function appendGroupState(input: {
  sessionId: string;
  plan?: string | null;
  decisions: string[];
  openQuestions: string[];
  artifacts?: Array<{ kind: string; id: string; label?: string }>;
  notes: string[];
  evidence: string[];
  /** S5：进度台账与停滞计数 */
  progress?: Array<{ agentId: string; status: 'pending' | 'running' | 'done' | 'failed'; summary: string; updatedAt: string }>;
  stallCount?: number;
  archivedAt?: string | null;
  resolvedAt?: string | null;
  updatedBy: string;
}): GroupStateRow {
  const latest = getLatestGroupState(input.sessionId);
  const nextVersion = (latest?.version ?? 0) + 1;
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO group_state
     (id, session_id, version, plan, decisions, open_questions, artifacts, notes, evidence, progress, stall_count, updated_by, created_at, archived_at, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.sessionId,
    nextVersion,
    input.plan ?? null,
    JSON.stringify(input.decisions),
    JSON.stringify(input.openQuestions),
    JSON.stringify(input.artifacts ?? []),
    JSON.stringify(input.notes),
    JSON.stringify(input.evidence),
    JSON.stringify(input.progress ?? []),
    input.stallCount ?? 0,
    input.updatedBy,
    createdAt,
    input.archivedAt ?? null,
    input.resolvedAt ?? null,
  );
  return rowToGroupState({
    id,
    session_id: input.sessionId,
    version: nextVersion,
    plan: input.plan ?? null,
    decisions: JSON.stringify(input.decisions),
    open_questions: JSON.stringify(input.openQuestions),
    artifacts: JSON.stringify(input.artifacts ?? []),
    notes: JSON.stringify(input.notes),
    evidence: JSON.stringify(input.evidence),
    progress: JSON.stringify(input.progress ?? []),
    stall_count: input.stallCount ?? 0,
    updated_by: input.updatedBy,
    created_at: createdAt,
    archived_at: input.archivedAt ?? null,
    resolved_at: input.resolvedAt ?? null,
  });
}


// ============= S5/P2：Run 检查点 =============

export interface RunCheckpointRow {
  id: string;
  session_id: string;
  label: string;
  phase: string | null;
  agent_id: string | null;
  status: string | null;
  blackboard_version: number;
  envelope_count: number;
  message_count: number;
  state_json: string | null;
  created_at: string;
}

export function insertRunCheckpoint(input: {
  sessionId: string;
  label: string;
  phase?: string | null;
  agentId?: string | null;
  status?: string | null;
  blackboardVersion?: number;
  envelopeCount?: number;
  messageCount?: number;
  state?: unknown;
}): RunCheckpointRow {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO run_checkpoints
     (id, session_id, label, phase, agent_id, status, blackboard_version, envelope_count, message_count, state_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.sessionId,
    input.label,
    input.phase ?? null,
    input.agentId ?? null,
    input.status ?? null,
    input.blackboardVersion ?? 0,
    input.envelopeCount ?? 0,
    input.messageCount ?? 0,
    input.state ? JSON.stringify(input.state).slice(0, 20000) : null,
    createdAt
  );
  return db.prepare('SELECT * FROM run_checkpoints WHERE id = ?').get(id) as unknown as RunCheckpointRow;
}

export function listRunCheckpoints(sessionId: string, limit = 100): RunCheckpointRow[] {
  return db
    .prepare('SELECT * FROM run_checkpoints WHERE session_id = ? ORDER BY created_at ASC LIMIT ?')
    .all(sessionId, Math.min(Math.max(limit, 1), 500)) as unknown as RunCheckpointRow[];
}

export function getRunCheckpoint(id: string): RunCheckpointRow | undefined {
  return db.prepare('SELECT * FROM run_checkpoints WHERE id = ?').get(id) as unknown as
    | RunCheckpointRow
    | undefined;
}

export function countMessages(sessionId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sessionId) as {
    n: number;
  };
  return row?.n ?? 0;
}

export function countAgentMessages(sessionId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM agent_messages WHERE session_id = ?')
    .get(sessionId) as { n: number };
  return row?.n ?? 0;
}

/** 取某一版黑板（时间旅行用；不存在返回 null）。 */
export function getGroupStateVersion(sessionId: string, version: number): GroupStateRow | null {
  const row = db
    .prepare('SELECT * FROM group_state WHERE session_id = ? AND version = ?')
    .get(sessionId, version) as unknown as DbGroupStateRow | undefined;
  return row ? rowToGroupState(row) : null;
}
