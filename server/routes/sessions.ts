/**
 * 会话 API。
 *
 * F0-02②：从 server/index.ts 原样迁出，行为零改动。
 * 含会话 CRUD、最近目录（A63/A131）、工作区文件面板（A77/A86）、
 * CDP 端点查询（P3）。`parseJsonColumn` 与 `FS_STATUS` 只被本分区使用，
 * 随分区迁出；`defaultModel` 的取值口径（SDK_DEFAULT_MODEL）改为直接 import，
 * 与 index.ts 的同一常量同源。
 */

import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import { v4 as uuidv4, validate as isUuid } from 'uuid';
import * as db from '../db.js';
import { agentsOnDemand } from '../preferences.js';
import { clientSource } from '../session-changes.js';
import { groupHistory } from '../child-records.js';
import { sessionTaskState } from '../session-task-state.js';
import { sessionHighlights } from '../handoff-attachments.js';
import { groupTranscriptRows } from '../group-member-sessions.js';
import { codexHandoff } from '../codex-handoff.js';
import { getOrCreateProject, getSessionProject } from '../db.js';
import { projectIdForCwd } from '../project-ownership.js';
import { registry } from '../agents/registry.js';
import type { PermissionMode } from '../agents/types.js';
import { restoreSdkMedia } from '../agents/adapters/sdkToolResults.js';
import { runHub, isSessionWorkActive } from '../run-hub.js';
import { gitWriting, sessionMoving, updateLiveApprovals } from '../workspace-activity.js';
import { isolateSession } from '../worktree-review.js';
import { isProjectTaskSessionReserved } from '../project-task-runs.js';
import { activeResearchSessionIds, resumeArchivedResearch } from '../research-queue.js';
import { deleteLibraryConversation } from '../library/store.js';
import { boundModelForAgent, resolveModelForAgent, SDK_DEFAULT_MODEL } from '../model-routing.js';
import { AUTO_SESSION_TITLE } from '../../shared/session-title.js';
import { GROUP_MEMORY_LIMIT } from '../../shared/group-memory.js';
import { isGroupReplyOwner } from '../../shared/group-reply-owner.js';
import { parseOrchestrationMode, usesGroupModelDefaults } from '../../shared/orchestration.js';
import { validMemberModel, validMemberEffort, saveGroupModel } from '../team-blueprints.js';
import { localManagement } from '../local-access.js';
import { PERMISSION_MODE_LABEL } from '../../shared/scenarios.js';
import { validateDirectory } from '../workspaceDir.js';
import { dismissedCount, dismiss, restoreAllDismissed } from '../dismissed-dirs.js';
import { dataDirPath } from '../paths.js';
import { ensureAssistantSession, createAssistantTopic, assistantName } from '../assistant-session.js';
import { assistantModelRows } from '../assistant-memory.js';
import { completedHistoryRows } from '../history.js';
import { ASSISTANT_SESSION_ID, isAssistantChat } from '../../shared/assistant-session.js';
import { ensureStarterGroup } from '../starter-group.js';
import { chatVideoMime } from '../../shared/chat-video.js';
import { mediaTool } from '../../shared/media.js';
import { LIBRARY_FILE_PREFIX, answerFileReferences, chatAudioMime, chatProseLines, citesChatDocument, documentExtension, localFileReferences } from '../../shared/chat-media.js';
import { getConversation } from '../library/store.js';
import { localDraftId } from '../library/continuation.js';
import { CHAT_REVEAL_PATH, chatFileEndpoints, desktopFileTarget, chatFilePath, type ChatFileTarget, type DeliveryWindow } from '../../shared/chat-files.js';
import { VIDEO_PREVIEW_PATH, validVideoId } from '../../shared/video-preview.js';
import { videoPreview } from '../video-preview.js';
import { citesChatImage } from '../../shared/markdown-image.js';
import { FS_ERROR_TEXT, imageMimeOf, listDir, MAX_IMAGE_BYTES, readFileInside, resolveInside, type FsErrorCode } from '../fs.js';
import { resolveLibraryImage, resolveMessageImage } from '../library/images.js';
import { resolveAntigravityFile } from '../library/antigravity-file.js';
import { jimengOutput } from '../jimeng-output.js';
import { conversationAssets } from '../jimeng-assets.js';
import { readOfficePreview } from '../office-preview.js';
import { forgetUserAttachments } from '../attachment-access.js';
import { messageProviderReceipts, messageSpeeds } from '../turn-records.js';
import { deleteNativeConversation, NativeDeletionError, nativeDeletionInProgress, nativeDeletionOptions, sessionNativeIdentity } from '../native-conversation-delete.js';

/** 见 index.ts 迁出前的注释：坏 JSON 列退化成 null，不让一条坏消息拖垮整个会话。 */
function parseJsonColumn(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Some ACP clients keep using their initial working directory in conversations without a project.
// Match only the actual author's directory. Never promote the parent profile to a file root.
function messageFileRoot(message: Pick<db.DbMessage, 'role' | 'author_agent_id'>, session: db.DbSession, file?: string) {
  if (session.cwd) return session.cwd;
  const author = message.author_agent_id ?? session.agent_id;
  if (message.role === 'assistant' && author && /^[\w-]+$/.test(author) && file && path.isAbsolute(file)) {
    const subdir = path.join('acp-probe', author);
    const root = path.join(dataDirPath, subdir);
    const rel = path.relative(root, file);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const dir = resolveInside(dataDirPath, subdir);
      if (!('error' in dir) && path.relative(dir.rootReal, dir.abs) === subdir) return dir.abs;
    }
  }
  return process.cwd();
}

function replyTexts(content: string, blocks: unknown): string[] {
  const texts = new Set([content]);
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string') texts.add(block.text);
    }
  }
  return [...texts];
}

function sharedJimengOutput(sessionId:string, author:string|null|undefined, file:string) {
  if(!author || !/[\\/]jimeng[\\/]jimeng-(?:canvas|drama)[\\/]/.test(file))return;
  const session=db.getSession(sessionId);
  const members=parseJsonColumn(session?.agent_ids);
  const participant=session?.kind==='group' ? Array.isArray(members)&&members.includes(author) : session?.agent_id===author;
  if(!participant)return;
  const original=conversationAssets(sessionId).find(a=>!path.relative(file,a.file));
  if(original)return jimengOutput(original.author,sessionId,original.file);
}

function replyCitesFile(texts: string[], blocks: unknown, target: ChatFileTarget) {
  if (Array.isArray(blocks) && blocks.some(block => block?.type === 'artifact' &&
      typeof block.uri === 'string' && target.resolve(block.uri) === target.file)) return true;
  return texts.some(text => target.kind === 'image'
    ? citesChatImage(text, target.source)
    : citesChatDocument(text, target.source, target.resolve, target.kind === 'audio' || target.kind === 'video'));
}

function outsideDirectory(root: string, file: string) {
  const rel = path.relative(root, file);
  return path.isAbsolute(rel) || rel.split(path.sep)[0] === '..';
}

// Temp is a delivery location, never a workspace. Both this reply and the
// successful turn that created the file must cite it in the same conversation.
function deliveredFile(message: db.DbMessage, target: ChatFileTarget, projectless: boolean) {
  const { file } = target;
  if (message.role !== 'assistant' || !path.isAbsolute(file)) return null;
  const home = homedir();
  const desktop = projectless && target.kind === 'image' && /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(file)
    && path.relative(home, file).split(path.sep)[0] === 'Desktop';
  const root = desktop ? home : tmpdir();
  if (!path.isAbsolute(root) || path.parse(root).root === root) return null;
  const relative = path.relative(root, file);
  const parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts.some(part => !part || part.startsWith('.'))) return null;

  const checked = resolveInside(root, relative);
  if ('error' in checked || path.relative(path.join(checked.rootReal, relative), checked.abs)) return null;
  const stat = fs.statSync(checked.abs, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || !stat.birthtimeMs) return null;
  const turns = db.default.prepare(`SELECT m.content, m.blocks, u.started, u.ended FROM turn_usage u
    JOIN messages m ON m.session_id=u.session_id AND m.id=u.message_id
    WHERE u.session_id=? AND m.role='assistant' AND m.created_at<=? AND u.status='ok'
      AND u.started<=? AND u.ended>=?`).all(message.session_id, message.created_at,
    Math.floor(stat.birthtimeMs), Math.floor(Math.max(stat.birthtimeMs, stat.mtimeMs))) as (Pick<db.DbMessage, 'content' | 'blocks'> & DeliveryWindow)[];
  const turn = turns.find(turn => {
    const blocks = parseJsonColumn(turn.blocks);
    return replyCitesFile(replyTexts(turn.content, blocks), blocks, target);
  });
  if (!turn) return null;
  return { abs: checked.abs, size: stat.size, delivery: { started: turn.started, ended: turn.ended } };
}

// A reply may link the main deliverable but only name its accompanying screenshots.
// Only try siblings of existing links from that reply, inside the same authorized root.
function messageFileDirectory(root: string, texts: string[], file: string) {
  if (file.includes('/') || !texts.some(text => text.includes(']('))) return root;
  const direct = resolveInside(root, file);
  if (!('error' in direct) || direct.error !== 'not-found') return root;
  const dirs = new Set<string>();
  for (const text of texts) for (const line of chatProseLines(text)) {
    for (const link of localFileReferences(line, chatFilePath)) {
      if (!link.file.includes('/')) continue;
      const rel = path.isAbsolute(link.file) ? path.relative(root, link.file) : link.file;
      const anchor = resolveInside(root, rel);
      if ('error' in anchor || !fs.statSync(anchor.abs, { throwIfNoEntry: false })?.isFile()) continue;
      const dir = path.dirname(anchor.abs);
      if (dirs.has(dir)) continue;
      const candidate = resolveInside(dir, file);
      if ('error' in candidate || !fs.statSync(candidate.abs, { throwIfNoEntry: false })?.isFile()) continue;
      dirs.add(dir);
      if (dirs.size > 1) return root;
    }
  }
  return dirs.values().next().value ?? root;
}

function chatFileLocation(root: string | null, abs: string, message: Pick<db.DbMessage, 'session_id'>) {
  const relative = root ? path.relative(root, abs) : null;
  return {
    path: abs, sessionId: message.session_id, size: fs.statSync(abs).size,
    relative: !relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..' ? null : relative.replace(/\\/g, '/'),
  };
}

function chatMessageBlocks(message: db.DbMessage, session: db.DbSession): unknown {
  const blocks = parseJsonColumn(message.blocks);
  return message.role === 'assistant' && (message.author_agent_id ?? session.agent_id) === 'workbuddy'
    ? restoreSdkMedia(blocks, message.content)
    : blocks;
}

type HistoryRow = db.DbMessage & { callBytes?: number | null };
function historyRows(sessionId: string, deferOutput: boolean): HistoryRow[] {
  if (!deferOutput) return db.getMessagesBySession(sessionId);
  return db.default.prepare(`SELECT id, session_id, role, content, model, author_agent_id, assistant_name,
    created_at, images, duration_ms, cost, tokens, blocks, kb_refs, steered_run_id,
    CASE WHEN octet_length(blocks) > 0 AND octet_length(tool_calls) > 4096 THEN NULL ELSE tool_calls END AS tool_calls,
    octet_length(tool_calls) AS callBytes FROM messages WHERE session_id = ? ORDER BY created_at, rowid`)
    .all(sessionId) as unknown as HistoryRow[];
}

function deferToolOutputs(blocks: unknown) {
  if (!Array.isArray(blocks)) return;
  blocks.forEach((block, index) => {
    if (block?.type !== 'tool' || typeof block.id !== 'string' || !block.id || mediaTool(block.name) ||
        typeof block.output !== 'string' || block.output.length <= 4096) return;
    block.deferredOutputIndex = index;
    block.output = undefined;
  });
}

// The renderer supplies only a reference. Re-read the original row and directory for every
// operation, even when the user has chosen a different working directory for continuation.
function fileContext(messageId: string, file?: string) {
  if (messageId.startsWith(LIBRARY_FILE_PREFIX)) {
    const ref = /^(\d+):(.+)$/.exec(messageId.slice(LIBRARY_FILE_PREFIX.length));
    if (!ref || !Number.isSafeInteger(Number(ref[1]))) return;
    const seq = Number(ref[1]);
    const { conv, messages: [row] } = getConversation(ref[2], { from: seq, limit: 1 });
    if (!conv || row?.seq !== seq || (row.role !== 'assistant' && row.role !== 'user')) return;
    const project = conv.project_dir;
    const root = project && path.isAbsolute(project) && !/^[\\/]{2}/.test(project) ? project : null;
    const text = row.segments?.flatMap(s => s.kind === 'text' ? [s.text] : []).join('\n\n').trim();
    const message = { role: row.role, content: text || row.content, session_id: localDraftId(conv.conv_key) } as const;
    const ownsAntigravityThread = conv.source === 'antigravity' ? (id: string) => conv.source_id === id : undefined;
    return { message, root, blocks: null, archive: conv, ownsAntigravityThread };
  }
  const saved = db.getMessage(messageId);
  const live = saved ? undefined : runHub.activeReply(messageId);
  const message = saved ?? (live && {
    role: 'assistant' as const, content: '', session_id: live.sessionId, author_agent_id: live.agentId,
  });
  const session = message && db.getSession(message.session_id);
  if (!message || !session) return;
  const author = message.author_agent_id ?? session.agent_id;
  const ownsAntigravityThread = author === 'antigravity' ? (id: string) => {
    if (session.kind === 'group') {
      return !!db.default.prepare(`SELECT 1 FROM group_member_sessions
        WHERE session_id=? AND agent_id='antigravity' AND token=?`).get(session.id, id);
    }
    return (session.agent_id === 'antigravity' && session.sdk_session_id === id) ||
      !!db.default.prepare('SELECT 1 FROM local_conversation_links WHERE session_id=? AND native_key=?')
        .get(session.id, 'antigravity:' + id);
  } : undefined;
  return { message, root: messageFileRoot(message, session, file), blocks: saved ? chatMessageBlocks(saved, session) : live?.blocks,
    live: !!live, saved, projectless: !session.cwd, author,
    codex: author === 'codex', ownsAntigravityThread, archive: null };
}

/**
 * A109：打开/新建会话时预热常驻 CLI 进程。
 *
 * 为什么值得单独做：冷启动实测 14.7s（spawn + V8 编译 24MB + 进程启动），
 * 全部压在「问第一句」那一刻 —— 而用户抱怨的「响应慢」恰恰集中在这。
 * 预热把这段与「用户正在打字」重叠起来，首条消息只付模型推理。
 *
 * 三条约束：
 * 1. 群聊仅预热明确指定为群协调人的 Codex，不批量启动群成员。
 * 2. **fire-and-forget**：不 await、不影响响应，失败在适配器里已静默。
 * 3. **配置只用会话行里的值**（cwd / model / systemPrompt / resumeToken）——
 *    与 /api/chat 的取值口径一致，否则首条消息会判成「结构性不符」而重建，
 *    等于白热。
 */
function prewarmForSession(session: {
  id: string;
  kind?: string | null;
  agent_id?: string | null;
  group_reply_owner?: string | null;
  orchestration?: string | null;
  archived_at?: string | null;
  cwd?: string | null;
  model?: string | null;
  system_prompt?: string | null;
  sdk_session_id?: string | null;
  permission_mode?: string | null;
}): void {
  try {
    if (agentsOnDemand() || session.archived_at || nativeDeletionInProgress(session.id)) return;
    const kind = session.kind ?? 'direct';
    if (kind !== 'direct' && kind !== 'group') return;
    const agent = kind === 'direct' ? session.agent_id
      : session.orchestration === 'dispatch' ? session.group_reply_owner : null;
    if (!agent) return;
    registry.prewarm(agent, {
      sessionId: session.id,
      chatKind: kind,
      // 预热不发送任何内容，prompt 只是结构占位
      prompt: '',
      systemPrompt: session.system_prompt ?? undefined,
      cwd: session.cwd || process.cwd(),
      // 与 /api/chat 一致：记忆作用域不回落，只认会话自己绑的目录
      memoryCwd: session.cwd || undefined,
      model: session.model ?? undefined,
      resumeToken: session.sdk_session_id,
      // 权限模式用会话自己存的那档：claude 的 prewarm 会把权限档冻结进
      // spare，这里若固定写 'default'，非默认档的会话就永远命中不了预热。
      permissionMode: (session.permission_mode as PermissionMode | null) || 'default',
      allowedTools: [],
    });
  } catch {
    /* 预热纯属优化，任何异常都不该影响请求 */
  }
}

/**
 * A123：权限档位的合法值。判据直接取共享表，不在这里再抄一份枚举 ——
 * 前端加一档（或改名）时后端会跟着变，不会出现「前端能选、后端判非法」。
 */
const PERMISSION_MODES = Object.keys(PERMISSION_MODE_LABEL);

/**
 * 校验请求体里的权限档位。
 *
 * 非法值一律 **400，不静默纠正成 default**（与 A119 的 project_tasks.status 同一条规矩）：
 * 静默纠正会把「前端写错了枚举」变成「用户的设置莫名没生效」，
 * 而那正是这一档曾经的状态 —— 芯片显示全放行、发出去的是 default。
 *
 * 返回 `undefined` = 这一项不动；返回 `null` = 清空（回到「没选过」）。
 */
function permissionModeOf(raw: unknown): { error?: string; value?: PermissionMode | null } {
  if (raw === undefined) return {};
  if (raw === null || raw === '') return { value: null };
  if (typeof raw !== 'string' || !PERMISSION_MODES.includes(raw)) {
    return { error: `权限模式不合法：${JSON.stringify(raw)}（可选：${PERMISSION_MODES.join(' | ')}）` };
  }
  return { value: raw as PermissionMode };
}

export function registerSessionRoutes(app: Express): void {
  const isRunning = (sessionId: string) => sessionMoving(sessionId) || isSessionWorkActive(sessionId) || isProjectTaskSessionReserved(sessionId)
    || activeResearchSessionIds().includes(sessionId) || nativeDeletionInProgress(sessionId);

  app.post('/api/assistant/topics', localManagement, (req, res) => {
    const title = req.body?.title ?? '';
    if (typeof title !== 'string' || title.length > 80 || /[\r\n\0]/.test(title))
      return res.status(400).json({ error: '请使用 80 字以内的对话名称。' });
    try {
      const session = createAssistantTopic(title.trim());
      db.sessionChanges.record(session.id, clientSource(req), 'create');
      res.json({ session });
    }
    catch { res.status(409).json({ error: '无法新建助理对话，请确认「我的助理」未归档。' }); }
  });

  // 获取所有会话（包含消息数量）
  app.get("/api/sessions", (req, res) => {
    try {
      const since = typeof req.query.since === 'string' ? req.query.since : undefined;
      let discussionPending = false;
      if (since === undefined) {
        try { ensureAssistantSession(); }
        catch (error) { console.warn('[Sessions] 我的助理初始化失败', error); }
        try { discussionPending = ensureStarterGroup(isRunning); }
        catch (error) { console.warn('[Sessions] 讨论群初始化失败', error); }
      }
      const includePreview = req.query.includePreview === '1';
      if (includePreview || since !== undefined) res.set('Cache-Control', 'no-store');
      const ids = since === undefined ? undefined : db.sessionChanges.since(since);
      const sessions = db.getSessionsWithMessageCounts(req.query.includeArchived === '1', includePreview, ids);
      const present = new Set(sessions.map(session => session.id));
      res.json({ sessions, sessionRevision: db.sessionChanges.revision(), removedIds: ids?.filter(id => !present.has(id)),
        ...(discussionPending && { discussionPending }) });
    } catch (error: any) {
      console.error("[Sessions] Error:", error);
      res.status(500).json({ error: error?.message || "获取会话失败" });
    }
  });

  app.post('/api/sessions/:sessionId/read', (req, res) => {
    const through = req.body?.through;
    if (!Number.isSafeInteger(through) || through < 1) return res.sendStatus(400);
    db.markRepliesRead(req.params.sessionId, through);
    res.sendStatus(204);
  });

  app.get('/api/sessions/:sessionId/task-highlights', (req, res) => {
    const { sessionId } = req.params;
    if (res.locals.device) return res.sendStatus(403);
    const session = db.getSession(sessionId);
    if (!session) return res.sendStatus(404);
    const rows = groupTranscriptRows(sessionId);
    const visible = isAssistantChat(sessionId) ? completedHistoryRows(assistantModelRows(rows, assistantName(session)))
      : session.kind === 'group' ? groupHistory(sessionId, rows) : rows;
    const facts = sessionTaskState(sessionId, visible, session.kind === 'group');
    res.set('Cache-Control', 'no-store').json({
      items: sessionHighlights(visible),
      state: facts.filter(fact => !fact.supersededBy).slice(-100),
    });
  });

  app.get('/api/sessions/:sessionId/codex-sync', (req, res) => {
    if (res.locals.device) return res.sendStatus(403);
    res.set('Cache-Control', 'no-store').json(codexHandoff(req.params.sessionId) ?? {});
  });

  app.post('/api/sessions/:sessionId/codex-sync/ack', (req, res) => {
    if (res.locals.device) return res.sendStatus(403);
    const { sessionId } = req.params;
    const receipt = req.body?.receipt;
    if (typeof receipt !== 'string' || !receipt) return res.sendStatus(400);
    if (isRunning(sessionId) || !codexHandoff(sessionId, receipt)) return res.sendStatus(409);
    res.set('Cache-Control', 'no-store').json(codexHandoff(sessionId) ?? {});
  });

  app.get('/api/sessions/:sessionId/preview', (req, res) => {
    res.set('Cache-Control', 'no-store').json(db.getSessionPreview(req.params.sessionId) ?? { text: '' });
  });

  app.get('/api/sessions/:sessionId/messages/:messageId/tool-output', localManagement, (req, res) => {
    if (res.locals.device) return res.sendStatus(403);
    const { index, blockId } = req.query;
    if (typeof index !== 'string' || !/^(0|[1-9]\d{0,8})$/.test(index) ||
        typeof blockId !== 'string' || !blockId) return res.sendStatus(400);
    // 只把选中的一步读入 JS。用 JSON 数组返回字段，保留输出中的换行和空字符。
    const row = db.default.prepare(`SELECT CASE WHEN json_valid(blocks) THEN
      json_extract(blocks, $path || '.type', $path || '.id', $path || '.output') END AS detail
      FROM messages WHERE session_id = ? AND id = ? AND role = 'assistant'`)
      .get({ $path: `$[${index}]` }, req.params.sessionId, req.params.messageId);
    let detail = typeof row?.detail === 'string' ? parseJsonColumn(row.detail) : null;
    if (row?.detail === null) {
      // SQLite 的 JSON 嵌套上限低于 JS。用历史接口的解析方式读取过深的旧记录。
      const blocks = parseJsonColumn(db.getMessage(req.params.messageId)?.blocks);
      const block = Array.isArray(blocks) && blocks[Number(index)];
      if (block) detail = [block.type, block.id, block.output];
    }
    if (!Array.isArray(detail)) return res.sendStatus(404);
    const [type, id, output] = detail;
    if (type !== 'tool' || id !== blockId || typeof output !== 'string') return res.sendStatus(404);
    res.json({ output });
  });

  // 获取单个会话及其消息
  app.get("/api/sessions/:sessionId", (req, res) => {
    try {
      const { sessionId } = req.params;
      const session = db.getSession(sessionId);

      if (!session) {
        return res.status(404).json({ error: "会话不存在" });
      }

      const preferBlocks = req.get('X-Clab-Prefer-Blocks') === '1';
      const deferOutput = preferBlocks && !res.locals.device && req.get('X-Clab-Defer-Tool-Output') === '1';
      res.vary('X-Clab-Prefer-Blocks').vary('X-Clab-Defer-Tool-Output');
      const messages = historyRows(sessionId, deferOutput);
      const actions = db.sessionChanges.actions(sessionId);
      const senders = new Map(actions.filter(a => a.message_id).map(a => [a.message_id, a.source]));
      const speeds = messageSpeeds(sessionId);
      const receipts = session.kind === 'group' ? messageProviderReceipts(sessionId) : undefined;

      // 解析 tool_calls / images / blocks 的 JSON。
      // 坏值（历史遗留、手改过库）不能让整个会话打不开，所以逐条兜住。
      const parsedMessages = messages.map(({ kb_refs, callBytes, ...msg }) => {
        const blocks = chatMessageBlocks(msg, session);
        if (deferOutput && msg.role === 'assistant') deferToolOutputs(blocks);
        // 桌面端有工具块即可还原输出。老记录和仅含错误块的重试仍需 tool_calls。
        const hasTools = preferBlocks && (msg.tool_calls || callBytes) &&
          Array.isArray(blocks) && blocks.some(b => b?.type === 'tool');
        if (!hasTools && callBytes && msg.tool_calls === null) msg.tool_calls = db.getMessage(msg.id)?.tool_calls ?? null;
        return {
          ...msg,
          client_source: senders.get(msg.id),
          tokensPerSecond: speeds.get(msg.id),
          providerReceipt: receipts?.get(msg.id),
          kbRefs: kb_refs ? parseJsonColumn(kb_refs) : undefined,
          tool_calls: hasTools ? null : parseJsonColumn(msg.tool_calls),
          images: parseJsonColumn(msg.images),
          blocks,
        };
      });

      // A98：顺带返回所属项目。前端据此在会话头部显示「当前项目」，
      // 也据此知道「这个会话有没有项目记忆」。取不到就是没绑目录，正常。
      //
      // A100：`dangling` —— 上一轮没有产出回复。
      //
      // 为什么必须在这里算、而且要后端算：
      //   · 运行态（runHub）只活在内存里，进程一重启就没了。用户重开应用后，
      //     那条「发出去了但没有回答」的用户消息还留在库里，界面上却什么都不说，
      //     用户会以为是消息丢了或者自己没发出去。
      //   · 前端算不了：它不知道**别的窗口/别的标签页**是不是正在跑这一轮。
      //     只凭「最后一条是 user」就报中断，会在正常执行中误报。
      //
      // 已送达的引导显示在回复之后，仍属于同一轮，不是新的待回复消息。
      // 于是「正常等待回复」不会被误判（有活跃 run），「应用被关掉」必然命中。
      //
      // 措辞上刻意说「没有产出回复」而不是「被中断」：用户手动中止、进程崩溃、
      // 应用被强关，在这里留下的痕迹完全一样，硬要区分就是在编。
      const lastMessage = messages.findLast(message => !message.steered_run_id);
      const hasActiveRun = runHub.activeRuns().some(r => r.sessionId === sessionId);
      const dangling =
        !session.paused_message_id && !hasActiveRun && lastMessage?.role === "user"
          ? { messageId: lastMessage.id, at: lastMessage.created_at }
          : null;

      res.json({
        session,
        project: getSessionProject(sessionId) ?? null,
        messages: parsedMessages,
        ...(actions.length && { clientActions: actions }),
        switches: db.getSwitchesBySession(sessionId),
        dangling,
      });

      // 响应先发出去，再在后台把进程热起来（顺序不能反：预热要几秒）
      prewarmForSession(session);
    } catch (error: any) {
      console.error("[Session] Error:", error);
      res.status(500).json({ error: error?.message || "获取会话失败" });
    }
  });

  // 切换会话模型（一对一）。模型在下一轮生效；只有真正发生切换才记一条状态。
  app.put("/api/sessions/:sessionId/model", (req, res) => {
    try {
      const { sessionId } = req.params;
      const rawModel = req.body?.model;
      if (typeof rawModel !== 'string') {
        return res.status(400).json({ error: '请选择有效的模型。' });
      }
      const model = rawModel.trim();
      if (!model || model.length > 1024 || /[\u0000-\u001f\u007f]/.test(model)) {
        return res.status(400).json({ error: '请选择有效的模型。' });
      }

      const session = db.getSession(sessionId);
      if (!session) return res.status(404).json({ error: '会话不存在' });
      if (session.archived_at) {
        return res.status(409).json({ error: '已归档的会话不能切换模型。' });
      }
      if (isAssistantChat(sessionId)) {
        return res.status(409).json({ error: '「我的助理」请通过助理绑定更新模型。' });
      }
      if (session.kind === 'group') {
        return res.status(400).json({ error: '群聊没有单一模型可切换。' });
      }
      if ('expectedAgentId' in (req.body ?? {}) && req.body.expectedAgentId !== (session.agent_id ?? null)) {
        return res.status(409).json({ error: '会话的 Agent 已变更，请重新打开会话。' });
      }
      if (session.agent_id && boundModelForAgent(session.agent_id, model) === '') {
        return res.status(409).json({ error: '模型已不可用，请刷新模型列表后重新选择。' });
      }
      if ((session.model ?? '') === model) {
        return res.json({ success: true, model, switchEvent: null });
      }

      const switchEvent = db.withTransaction(() => {
        db.updateSession(sessionId, { model });
        return db.createSessionSwitch({
          sessionId,
          kind: 'model',
          fromAgentId: session.agent_id ?? null,
          fromModel: session.model ?? '',
          toAgentId: session.agent_id ?? null,
          toModel: model,
        });
      });
      db.sessionChanges.record(sessionId, clientSource(req), 'update');
      res.json({ success: true, model, switchEvent });
    } catch (error: any) {
      console.error("[Switch Model] Error:", error);
      res.status(500).json({ error: error?.message || "切换模型失败" });
    }
  });

  // 创建新会话
  app.post("/api/sessions", (req, res, next) => {
    // Keep the same access boundary as editing defaults in an existing group.
    if (req.body?.groupModels !== undefined) return localManagement(req, res, next);
    next();
  }, (req, res) => {
    try {
      const {
        model,
        id,
        archived = false,
        pinned = false,
        sidebarSection,
        title = AUTO_SESSION_TITLE,
        agentId = null,
        kind = "direct",
        agentIds = null,
        orchestration = null,
        groupReplyOwner = null,
        groupAutoReview,
        groupModels,
        // P4：工作目录 + 场景绑定（均可选）
        cwd = null,
        // A62：思考强度档位（可选）。只在该模型真有档位表时才由前端下发，
        // 后端不校验合法性（见 SendContext.reasoningEffort 的说明）。
        reasoningEffort = null,
        scenarioId = null,
        systemPrompt = null,
        // A123：会话级权限模式（可选）。新建时就选了要一起落库，
        // 否则「新建页选了全放行、第一条消息却按 default 弹窗问人」。
        permissionMode = null,
      } = req.body;
      if (id !== undefined && (typeof id !== 'string' || !isUuid(id))) {
        return res.status(400).json({ error: '无效的会话 ID' });
      }
      if (typeof archived !== 'boolean' || (sidebarSection != null &&
        (typeof sidebarSection !== 'string' || sidebarSection.trim().length > 40))) {
        return res.status(400).json({ error: '无效的归档状态或分区名称' });
      }
      if (id && db.getSession(id)) return res.status(409).json({ error: '会话已存在，请刷新后重试' });
      const groupMode = kind === 'group' ? parseOrchestrationMode(orchestration) : undefined;
      if (kind === 'group' && orchestration != null && !groupMode) {
        return res.status(400).json({ error: '未知的群聊编排模式' });
      }
      const modeCheck = permissionModeOf(permissionMode);
      if (modeCheck.error) return res.status(400).json({ error: modeCheck.error });
      const now = new Date().toISOString();

      // A63：与 PATCH /api/sessions/:id 同一把尺子 —— 确定不存在的目录不落库。
      if (typeof cwd === 'string' && cwd && validateDirectory(cwd) === 'not-found') {
        return res.status(400).json({ error: `工作目录不存在：${cwd}` });
      }

      // 群聊没有单一 Agent，模型按发起时的选择原样落库（成员各自的模型在调用时解析）
      const sessionModel = kind === 'group'
        ? (model || SDK_DEFAULT_MODEL)
        : (resolveModelForAgent(agentId ?? '', model) ?? '');

      // 群聊成员统一以 JSON 字符串落库；传进来的可能是数组，也可能已经是字符串
      const agentIdsJson = Array.isArray(agentIds)
        ? JSON.stringify(agentIds.filter((v: unknown) => typeof v === 'string'))
        : (typeof agentIds === 'string' ? agentIds : null);
      const groupMembers = parseJsonColumn(agentIdsJson);
      const defaults: [string, string, string][] = [];
      if (groupModels !== undefined) {
        if (kind !== 'group' || !usesGroupModelDefaults(groupMode ?? 'dispatch') || !Array.isArray(groupMembers)
            || !groupModels || typeof groupModels !== 'object' || Array.isArray(groupModels)) {
          return res.status(400).json({error:'当前协作方式不支持设置成员默认模型。'});
        }
        for (const [agent, selection] of Object.entries(groupModels)) {
          const selected = selection && typeof selection === 'object' && 'model' in selection ? selection.model : selection;
          const effort = selection && typeof selection === 'object' && 'reasoningEffort' in selection ? selection.reasoningEffort : '';
          if (!validMemberModel(groupMembers, agent, selected) || !validMemberEffort(effort)) {
            const name = groupMembers.includes(agent) && registry.get(agent)?.name;
            return res.status(400).json({error:name ? name + ' 的模型不可用，请重新选择或跟随助手。' : '请选择本群成员的模型。'});
          }
          if (selected || effort) defaults.push([agent, selected, effort]);
        }
      }
      if (groupAutoReview !== undefined && (kind !== 'group' || typeof groupAutoReview !== 'boolean')) {
        return res.status(400).json({error:'独立验收仅支持群聊中的开关设置。'});
      }
      if (groupReplyOwner !== null && (kind !== 'group' || !isGroupReplyOwner(groupReplyOwner, Array.isArray(groupMembers) ? groupMembers : []))) {
        return res.status(400).json({ error: '请选择我的助理或本群成员作为群协调人。' });
      }

      // A98：按工作目录关联项目。同一个目录的多个会话共用一个项目，
      // 记忆也随之共用 —— 这正是「项目记忆」这个概念的落点。
      // 没指定目录的会话（纯问答）保持不绑定：它不属于任何项目，
      // 硬塞一个「进程当前目录」会让它的记忆错误地共享到一个假项目里。
      const project = typeof cwd === 'string' && cwd ? getOrCreateProject(cwd) : undefined;

      const create = () => db.createSession({
        id: id ?? uuidv4(),
        archived_at: archived ? now : null,
        sidebar_section: sidebarSection?.trim() || null,
        pinned: pinned === true ? 1 : 0,
        title,
        model: sessionModel,
        // 群聊没有单一归属 Agent，agent_id 留空，成员看 agent_ids
        agent_id: kind === 'group' ? null : agentId,
        // 新建时还没有 SDK 侧会话 id，第一次调用返回 init 事件后才回填
        sdk_session_id: null,
        kind: kind === 'group' ? 'group' : 'direct',
        agent_ids: kind === 'group' ? agentIdsJson : null,
        orchestration: groupMode ?? null,
        group_reply_owner: kind === 'group' ? groupReplyOwner : null,
        group_auto_review: groupAutoReview ? 1 : 0,
        // P4：工作目录与场景绑定随会话一起落库，刷新后仍在
        cwd: typeof cwd === 'string' && cwd ? cwd : null,
        reasoning_effort: typeof reasoningEffort === 'string' && reasoningEffort ? reasoningEffort : null,
        scenario_id: typeof scenarioId === 'string' && scenarioId ? scenarioId : null,
        system_prompt: typeof systemPrompt === 'string' && systemPrompt ? systemPrompt : null,
        // A123：新建时就选了档位要随会话落库（`permissionModeOf` 已校验过合法性）
        permission_mode: modeCheck.value ?? null,
        project_id: project?.id ?? null,
        created_at: now,
        updated_at: now
      });

      const source = clientSource(req);
      const session = defaults.length || source ? db.withTransaction(() => {
        const group = create();
        for (const [agent, selected, effort] of defaults) saveGroupModel(group.id, agent, selected, effort);
        db.sessionChanges.record(group.id, source, 'create');
        return group;
      }) : create();

      res.json({ session });

      // 新建会话通常紧接着就要发第一条消息 —— 提前把进程热起来（A109）
      if (!archived) prewarmForSession(session);
    } catch (error: any) {
      console.error("[Create Session] Error:", error);
      res.status(500).json({ error: error?.message || "创建会话失败" });
    }
  });

  /**
   * A63：校验工作目录（cwd）是不是一个真能进去的目录。
   *
   * 实现在 `server/workspaceDir.ts`（拆开是为了让验证脚本能单测它 ——
   * import 本文件会连带启动服务）。三种结局的语义见那里的注释：
   * 只对**确定不存在**的值说不，查不明白的放过。
   */

  app.post('/api/sessions/:sessionId/worktree', async (req, res) => {
    const id = req.params.sessionId;
    if (typeof req.body?.cwd !== 'string' || (req.body.baseBranch !== undefined && typeof req.body.baseBranch !== 'string')) {
      return res.status(400).json({ error: '请选择工作目录和基准分支。' });
    }
    if (isRunning(id) || isAssistantChat(id)) return res.status(409).json({ error: '请在空闲的普通会话中创建工作树。' });
    try {
      const result = await isolateSession(id, req.body.cwd, req.body.baseBranch, req.body.head);
      registry.getProvider(db.getSession(id)?.agent_id || '')?.resetSession?.(id);
      res.status(201).json(result);
    } catch (error) { res.status(409).json({ error: (error as Error).message }); }
  });

  // 更新会话
  app.patch("/api/sessions/:sessionId", (req, res) => {
    try {
      const { sessionId } = req.params;
      const { title, model, orchestration, agentIds, cwd, reasoningEffort, scenarioId, systemPrompt, pinned, agentId, permissionMode, groupMemory, sidebarSection, groupReplyOwner } = req.body;
      // A123：权限档位。非法值 400，不静默纠正 —— 见 permissionModeOf 的说明
      const modeCheck = permissionModeOf(permissionMode);
      if (modeCheck.error) return res.status(400).json({ error: modeCheck.error });

      const updates: Parameters<typeof db.updateSession>[1] = { title, model };
      if (req.body.groupAutoReview !== undefined) {
        if (typeof req.body.groupAutoReview !== 'boolean' || db.getSession(sessionId)?.kind !== 'group') {
          return res.status(400).json({error:'独立验收仅支持群聊中的开关设置。'});
        }
        updates.group_auto_review = req.body.groupAutoReview ? 1 : 0;
      }
      if (sidebarSection !== undefined) {
        if (sidebarSection !== null && (typeof sidebarSection !== 'string' || sidebarSection.trim().length > 40)) {
          return res.status(400).json({ error: '分区名称最多 40 个字符' });
        }
        updates.sidebar_section = sidebarSection?.trim() || null;
      }
      if (groupMemory !== undefined) {
        if (typeof groupMemory !== 'string' || groupMemory.length > GROUP_MEMORY_LIMIT) {
          return res.status(400).json({ error: `协作指令最多 ${GROUP_MEMORY_LIMIT} 个字符` });
        }
        const session = db.getSession(sessionId);
        if (!session) return res.status(404).json({ error: '会话不存在' });
        if (session.kind !== 'group') return res.status(400).json({ error: '只有群聊可以设置协作指令' });
        updates.group_memory = groupMemory.trim() ? groupMemory : null;
      }
      /**
       * A119：空会话换 Agent。
       *
       * 前端只在一个场景下用它：通讯录「发消息」建出来的空壳会话（或清空过
       * 记录、消息数归零的会话）落在新建页，用户改主意点了另一张 Agent 卡片。
       *
       * 已有消息必须走 handoff，防止原生会话编号随普通 PATCH 转给另一位 Agent。
       * 群聊也不会走到这里：前端的新建页对群聊根本不渲染（成员由 agentIds
       * 管，改 agent_id 不改变任何实际行为，只会留下一条对不上的记录）。
       */
      if (typeof agentId === 'string' && agentId) {
        const current = db.getSession(sessionId);
        if (current?.kind === 'direct' && current.agent_id && current.agent_id !== agentId) {
          if (isSessionWorkActive(sessionId) || db.getLatestUserMessageId(sessionId)) {
            return res.status(409).json({ error: '请通过切换 Agent 交接当前会话。' });
          }
          updates.sdk_session_id = null;
          updates.sdk_thread_permission = null;
          updates.handoff_context = null;
        }
        updates.agent_id = agentId;
      }
      // 群聊头部可以随时改编排模式与成员，这里一并支持
      if (typeof orchestration === 'string') {
        const mode = parseOrchestrationMode(orchestration);
        if (!mode) return res.status(400).json({ error: '未知的群聊编排模式' });
        updates.orchestration = mode;
      }
      if (Array.isArray(agentIds)) {
        updates.agent_ids = JSON.stringify(
          agentIds.filter((v: unknown): v is string => typeof v === 'string')
        );
      }
      if (groupReplyOwner !== undefined || updates.agent_ids !== undefined) {
        const session = db.getSession(sessionId);
        if (groupReplyOwner !== undefined && session?.kind !== 'group') {
          return res.status(400).json({ error: '只有群聊可以设置群协调人。' });
        }
        const parsed = parseJsonColumn(updates.agent_ids ?? session?.agent_ids);
        const members = Array.isArray(parsed) ? parsed : [];
        if (groupReplyOwner !== undefined) {
          if (groupReplyOwner !== null && !isGroupReplyOwner(groupReplyOwner, members)) {
            return res.status(400).json({ error: '请选择我的助理或本群成员作为群协调人。' });
          }
          updates.group_reply_owner = groupReplyOwner;
        } else if (session?.group_reply_owner && !isGroupReplyOwner(session.group_reply_owner, members)) {
          updates.group_reply_owner = null;
        }
      }
      // P4：工作目录与场景绑定可随时改（空串表示清除 → 存 null）
      // A63：非空值先过目录校验，确定不存在的直接 400 —— 不把坏值写进库，
      // 也不等用户发消息时才在 spawn ENOENT 里发现。
      if (typeof cwd === 'string' || cwd === null) {
        const previous = db.getSession(sessionId)?.cwd;
        if ((previous ?? '') !== (cwd ?? '') && (isRunning(sessionId) || (previous && gitWriting(previous)))) {
          return res.status(409).json({ error: '请等当前任务或工作区操作结束后再切换目录。' });
        }
        if (cwd && validateDirectory(cwd) === 'not-found') {
          return res.status(400).json({ error: `工作目录不存在：${cwd}` });
        }
        updates.cwd = cwd || null;
        // A98：换目录 = 换项目。清空目录则解绑（null）。
        // 这里同步更新而不是留给读取时现算，是因为「会话属于哪个项目」
        // 会被列表分组直接用到，每次现算会让分组查询退化成 N 次查找。
        // A220：与新建 / 首条消息落库走同一个推导函数，别在这里抄第二份判据。
        updates.project_id = projectIdForCwd(cwd);
      }
      // A62：思考强度同理。null = 清空档位、回到 CLI 自己的默认
      if (typeof reasoningEffort === 'string') updates.reasoning_effort = reasoningEffort || null;
      if (typeof scenarioId === 'string') updates.scenario_id = scenarioId || null;
      if (typeof systemPrompt === 'string') updates.system_prompt = systemPrompt || null;
      // A123：`undefined` = 这次没带这一项（不动）；`null` = 清空回「没选过」。
      // 用 `in req.body` 而不是真值判断，否则清空档位会被当成「没改」。
      if ('permissionMode' in req.body) updates.permission_mode = modeCheck.value ?? null;
      // 置顶开关（消息列表右键菜单）。只认布尔，避免 "false" 字符串被当成真
      if (typeof pinned === 'boolean') updates.pinned = pinned ? 1 : 0;

      const before = updates.cwd !== undefined || updates.permission_mode !== undefined ||
        updates.system_prompt !== undefined || updates.scenario_id !== undefined ? db.getSession(sessionId) : undefined;
      const success = db.updateSession(sessionId, updates);
      if (before?.kind === 'direct' && before.agent_id && before.sdk_session_id && !isSessionWorkActive(sessionId) &&
          !db.getSession(sessionId)?.sdk_session_id) {
        void registry.getProvider(before.agent_id)?.resetSession?.(sessionId);
      }

      if (!success) {
        return res.status(404).json({ error: "会话不存在" });
      }

      db.sessionChanges.record(sessionId, clientSource(req), 'update');
      if (modeCheck.value !== undefined) updateLiveApprovals(sessionId, modeCheck.value ?? 'default');
      res.json({ success: true, projectId: updates.project_id });
    } catch (error: any) {
      console.error("[Update Session] Error:", error);
      res.status(500).json({ error: error?.message || "更新会话失败" });
    }
  });

  /**
   * A63：最近用过的目录（工作区面板的「最近目录」）。
   *
   * 数据源就是 sessions.cwd 本身（见 db.getRecentDirectories 的口径注释）：
   * 用过才算，不另建表、不记「选过没用过」的幽灵条目。目录被所有会话放弃后
   * 自然从列表消失 —— 两份数据不可能各说各话。
   *
   * 这个端点**不校验目录是否还存在**：一个曾经用过、现在被删掉的目录出现在
   * 最近列表里是有信息量的（用户大概想找回它），点了再由前端的校验给反馈。
   */
  app.get("/api/recent-directories", (_req, res) => {
    try {
      const directories = db.getRecentDirectories();
      // 顺带带上已忽略几条：面板要用它决定「全部恢复」那一行出不出现。
      // 不另开一个端点，是为了让打开面板只发一次请求。
      res.json({ directories, dismissedCount: dismissedCount() });
    } catch (error: any) {
      console.error("[Recent Directories] Error:", error);
      res.status(500).json({ error: error?.message || "获取最近目录失败" });
    }
  });

  /**
   * A131：点 × 忽略一个最近目录。
   *
   * 落在服务端而不是 localStorage：打包态端口每次都不一样，localStorage 按源隔离，
   * 用户点完下次打开就全忘了（原因写在 `server/dismissed-dirs.ts` 文件头）。
   * 只改忽略清单，**不动任何会话的 cwd** —— 用户不想在快捷列表里看见它，
   * 不等于想把所有会话的工作目录清空。
   */
  app.post("/api/recent-directories/dismiss", (req, res) => {
    const { path: dir } = req.body ?? {};
    if (typeof dir !== "string" || !dir.trim()) {
      res.status(400).json({ error: "path 不能为空" });
      return;
    }
    res.json({ ok: true, dismissed: dismiss(dir) });
  });

  /**
   * 撤销全部忽略。
   *
   * 只做「全部恢复」不做单条恢复：列表里已经没有已忽略项的展示位，
   * 逐条找回要先把它们列出来，那是另一套 UI。清掉重来最诚实，也不会误恢复。
   */
  app.post("/api/recent-directories/restore", (_req, res) => {
    res.json({ ok: true, restored: restoreAllDismissed() });
  });

  /**
   * A77：工作区文件面板 —— 列出会话工作目录下的某一层。
   *
   * ## 为什么不接受「传一个绝对路径进来」
   *
   * 路径的根必须由**服务端**从 `session.cwd` 取，前端只能传相对路径。
   * 让前端传绝对路径，等于把「能看哪里」的决定权交给被约束方 —— 那正是
   * `shared/scenarios.ts` 里「谁约束谁」那条注释在防的事。
   *
   * ## 为什么没有 cwd 时是 409 而不是退回进程目录
   *
   * 退回 `process.cwd()` 会把应用自己的安装目录（打包态是 resources 里）
   * 当成用户的项目展示出来，看起来像「你的项目只有一堆 asar」。宁可明确
   * 说「这个会话还没绑工作目录」，也不给一个错误的根。
   */
  const FS_STATUS: Record<FsErrorCode, number> = {
    "no-root": 404,
    "not-found": 404,
    "not-dir": 400,
    escape: 403,
    denied: 403,
  };

  app.get("/api/fs/list", (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
      const rel = typeof req.query.path === "string" ? req.query.path : "";
      if (!sessionId) {
        return res.status(400).json({ error: "缺少 sessionId" });
      }

      const session = db.getSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: "会话不存在" });
      }
      if (!session.cwd) {
        return res.status(409).json({
          error: "该会话未绑定工作目录",
          code: "no-cwd",
        });
      }

      const result = listDir(session.cwd, rel);
      if ("error" in result) {
        return res.status(FS_STATUS[result.error]).json({
          error: FS_ERROR_TEXT[result.error],
          code: result.error,
        });
      }

      res.json(result);
    } catch (error: any) {
      console.error("[Fs List] Error:", error);
      res.status(500).json({ error: error?.message || "读取目录失败" });
    }
  });

  /**
   * A86：工作区面板的**只读预览**。
   *
   * ## 为什么需要它
   *
   * A77 的取舍是「点文件 = 用系统程序打开」，理由是内嵌编辑器要 monaco +
   * 语言服务 + 保存链路。但用户的实际反馈是：面板叫「工作区」，点一个 md
   * 却跳出应用，观感就是假的。所以这里补的是**只读预览**，不是编辑器 ——
   * 没有保存、没有写回、没有冲突处理，写操作仍然只有 Agent 与外部编辑器两条路。
   *
   * ## 边界
   *
   * - containment 与 `/api/fs/list` 完全一致（`resolveInside`，realpath 后比对）；
   * - 文本上限 1 MB，超限返回 `too-large` 而不是截一半（截断的源码更误导）；
   * - 图片不塞进 JSON，走 `/api/fs/raw` 直出；
   * - 二进制（前 8 KB 有 NUL）返回 `binary`，界面提示改用系统程序打开。
   */
  app.get("/api/fs/read", async (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
      const rel = typeof req.query.path === "string" ? req.query.path : "";
      if (!sessionId) {
        return res.status(400).json({ error: "缺少 sessionId" });
      }
      if (!rel) {
        return res.status(400).json({ error: "缺少 path" });
      }

      const session = db.getSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: "会话不存在" });
      }
      if (!session.cwd) {
        return res.status(409).json({ error: "该会话未绑定工作目录", code: "no-cwd" });
      }

      const office = await readOfficePreview(session.cwd, rel);
      if (office && 'invalid' in office) return res.status(422).json({ error: '无法预览这份 Office 文件。请检查文件是否损坏、加密或超过预览上限。' });
      const result = office ?? readFileInside(session.cwd, rel);
      if ("error" in result) {
        return res.status(FS_STATUS[result.error]).json({
          error: FS_ERROR_TEXT[result.error],
          code: result.error,
        });
      }

      // 图片只给 URL，正文由 /api/fs/raw 直出：base64 塞进 JSON 会让 1 MB 的图
      // 变成 1.4 MB 的字符串，还要在渲染进程里再解一遍。
      if (result.kind === "image") {
        const qs = new URLSearchParams({ sessionId, path: rel });
        return res.json({ ...result, url: `/api/fs/raw?${qs.toString()}` });
      }
      res.json(result);
    } catch (error: any) {
      console.error("[Fs Read] Error:", error);
      res.status(500).json({ error: error?.message || "读取文件失败" });
    }
  });

  /** A86：图片预览的原始字节。只放行图片 MIME，其余一律 415。 */
  app.get("/api/fs/raw", (req, res) => {
    try {
      const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
      const rel = typeof req.query.path === "string" ? req.query.path : "";
      if (!sessionId || !rel) {
        return res.status(400).json({ error: "缺少 sessionId 或 path" });
      }

      const session = db.getSession(sessionId);
      if (!session) return res.status(404).json({ error: "会话不存在" });
      if (!session.cwd) return res.status(409).json({ error: "该会话未绑定工作目录", code: "no-cwd" });

      const result = readFileInside(session.cwd, rel);
      if ("error" in result) {
        return res.status(FS_STATUS[result.error]).json({
          error: FS_ERROR_TEXT[result.error],
          code: result.error,
        });
      }
      if (result.kind !== "image") {
        return res.status(415).json({ error: "只支持图片预览" });
      }

      // sendFile 会按扩展名给 Content-Type；路径已经过 realpath containment 校验
      res.setHeader("Cache-Control", "no-store");
      // SVG 是图片也是文档：直接在地址栏打开时里面的 <script> 会以**应用源**执行。
      // 这里用 CSP 把它按静态图对待（禁脚本、禁外链），预览用 <img> 时行为不变。
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      res.sendFile(result.abs);
    } catch (error: any) {
      console.error("[Fs Raw] Error:", error);
      res.status(500).json({ error: error?.message || "读取图片失败" });
    }
  });

  app.get(VIDEO_PREVIEW_PATH, async (req, res) => {
    const { provider, id } = req.query;
    if (typeof provider !== 'string' || typeof id !== 'string' || !validVideoId(provider, id)) return res.sendStatus(400);
    const preview = await videoPreview(provider, id).catch(() => ({}));
    res.set('Cache-Control', 'private, max-age=600').json(preview);
  });

  // The same original message, type and path checks apply to both locate and read.
  app.get([...chatFileEndpoints, CHAT_REVEAL_PATH], (req, res) => {
    const messageId = typeof req.query.messageId === 'string' ? req.query.messageId : '';
    const source = typeof req.query.source === 'string' ? req.query.source : '';
    const target = desktopFileTarget(source);
    if (!messageId || !target || target.endpoint !== req.path) return res.sendStatus(400);
    const { file, kind } = target;
    const context = fileContext(messageId, file);
    if (!context) return res.sendStatus(404);
    const { message, root, blocks } = context;
    const texts = replyTexts(message.content, blocks);
    // A partially typed path or a filename mentioned in passing is not a live file grant.
    const cited = context.live || kind === 'reveal' ? texts.some(text => {
      for (const line of chatProseLines(text)) {
        if (answerFileReferences(line, target.resolve).some(ref => ref.explicit && ref.file === file)) return true;
      }
      return false;
    }) : (message.role === 'assistant' || !!context.archive) && replyCitesFile(texts, blocks, target);
    const desktopReference = () => res.status(403).set('Cache-Control', 'no-store')
      .json({ error: 'desktop-file-reference', sessionId: message.session_id,
        workspace: !context.projectless && root ? root : undefined });
    // Keep app-private data and special delivery locations under their own
    // checks, even when the request originates from a desktop click.
    const desktop = req.query.desktop === '1' && cited && message.role === 'assistant' &&
      path.isAbsolute(file) && process.env.CLAB_SSH_WORKSPACE !== '1' &&
      outsideDirectory(dataDirPath, file) && outsideDirectory(tmpdir(), file) &&
      (!context.projectless || kind !== 'image' || outsideDirectory(path.join(homedir(), 'Desktop'), file));
    if (kind === 'reveal') {
      if (desktop) return desktopReference();
      if (req.query.desktop !== '1' || req.query.locate !== '1' || !cited || message.role !== 'assistant' ||
          process.env.CLAB_SSH_WORKSPACE === '1' || !root || context.projectless || path.isAbsolute(file)) return res.sendStatus(404);
      const checked = resolveInside(root, file);
      if ('error' in checked || path.relative(path.resolve(checked.rootReal, file), checked.abs) ||
          !fs.statSync(checked.abs, { throwIfNoEntry: false })?.isDirectory()) return res.sendStatus(404);
      return res.set('Cache-Control', 'no-store').json({ path: checked.abs, directory: true });
    }
    const dir = root && message.role === 'assistant' ? messageFileDirectory(root, texts, file) : root;
    const jimeng = cited && message.role === 'assistant' && !context.archive
      ? jimengOutput(context.author, message.session_id, file) ?? sharedJimengOutput(message.session_id, context.author, file)
      : undefined;
    const delivery = () => context.saved && cited ? deliveredFile(context.saved, target, context.projectless) : null;
    // A desktop click can select an explicitly cited absolute path. Never serve
    // its bytes or even probe its existence outside the authorized roots here.
    const unavailable = (status: number) => desktop && (!root || outsideDirectory(root, file))
      ? desktopReference() : res.sendStatus(status);
    if (kind === 'image') {
      const normal = context.archive ? resolveLibraryImage(context.archive, message, source, dir)
        : resolveMessageImage(dir, context.codex, message, source, cited, context.ownsAntigravityThread);
      const delivered = normal ? null : jimeng ?? delivery();
      const image = normal ?? (delivered && delivered.size <= MAX_IMAGE_BYTES
        ? { abs: delivered.abs, mime: imageMimeOf(delivered.abs) } : null);
      if (!image?.mime) return unavailable(404);
      if (req.query.locate === '1') return res.set('Cache-Control', 'no-store').json(chatFileLocation(root, image.abs, message));
      res.set({
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      return res.type(image.mime).sendFile(image.abs);
    }

    if (!cited) return res.sendStatus(404);
    const document = kind === 'document';
    const audio = kind === 'audio';
    if (/^[A-Za-z]:\//.test(file) && !path.isAbsolute(file)) return res.sendStatus(403);
    const nativeFile = message.role === 'assistant' && context.ownsAntigravityThread
      ? resolveAntigravityFile(file, context.ownsAntigravityThread) : null;
    const normal = jimeng ?? nativeFile ?? (dir && resolveInside(dir, path.isAbsolute(file) ? path.relative(dir, file) : file));
    const resolved = normal && 'error' in normal ? delivery() ?? normal : normal;
    if (!resolved) return unavailable(404);
    if ('error' in resolved) return unavailable(FS_STATUS[resolved.error]);
    const stat = fs.statSync(resolved.abs, { throwIfNoEntry: false });
    if (!stat?.isFile()) return res.sendStatus(404);
    const mime = document ? 'application/octet-stream' : audio ? chatAudioMime(resolved.abs) : chatVideoMime(resolved.abs);
    if (!mime || (document && documentExtension(resolved.abs) !== documentExtension(file))) return res.sendStatus(404);

    if (document && stat.size > 64 * 1024 * 1024) return res.sendStatus(413);
    if (req.query.locate === '1') {
      const location = chatFileLocation(root, resolved.abs, message);
      return res.set('Cache-Control', 'no-store').json('delivery' in resolved && /\.html?$/i.test(file)
        ? { ...location, delivery: resolved.delivery } : location);
    }
    // Express handles byte ranges so the player can start and seek without loading the entire file.
    res.set({
      'Content-Type': mime,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    if (document) {
      res.attachment(path.basename(resolved.abs)).type(mime);
    }
    res.sendFile(resolved.abs);
  });

  /**
   * P3：人机同屏 —— 远程调试端点查询。
   *
   * ## 为什么走「读文件」而不是 import electron
   *
   * 这个服务在浏览器开发态跑在纯 Node 里（`npm run dev` 的 server），
   * import electron 会直接炸。而端点信息本来就必须落地成文件 —— Agent 是
   * 外部 CLI 子进程，看不见主进程的内存，只能从文件或环境变量里发现它。
   * 所以两边共用同一份 `data/cdp.json`，没有第二处真相。
   *
   * ## 为什么不返回 ws 端点给任意调用方
   *
   * 只绑回环 + 端口随机，已经把暴露面收得很小；但既然要开一个 HTTP 查询口，
   * 就把「够用」和「全部」分开：这里给 enabled / port / targetUrl，
   * 完整 ws 端点仍然只从 `data/cdp.json` 与 `CLAB_CDP_TARGET` 环境变量取
   * —— 后两者是给 Agent 的，本来就要能驱动页面。
   */
  app.get("/api/browser/cdp", (_req, res) => {
    const file = path.join(dataDirPath, "cdp.json");
    let descriptor: Record<string, unknown> | null = null;
    try {
      descriptor = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      descriptor = null;
    }
    if (!descriptor) {
      return res.json({
        enabled: false,
        port: null,
        hasTarget: false,
        targetUrl: "",
        // 应用没跑在 Electron 里（浏览器开发态）或还没写过描述符
        reason: "descriptor-missing",
      });
    }
    res.json({
      enabled: descriptor.enabled === true,
      port: typeof descriptor.port === "number" ? descriptor.port : null,
      hasTarget: !!descriptor.target,
      targetUrl:
        typeof descriptor.target === "object" && descriptor.target
          ? String((descriptor.target as { url?: unknown }).url ?? "")
          : "",
    });
  });

  app.patch("/api/sessions/:sessionId/archive", (req, res) => {
    try {
      const { sessionId } = req.params;
      const archived = req.body?.archived;
      if (typeof archived !== 'boolean') return res.status(400).json({ error: '缺少归档状态' });
      if (archived && isRunning(sessionId)) return res.status(409).json({ error: '请先停止此会话中正在运行的任务' });
      const session = db.setSessionArchived(sessionId, archived);
      if (!session) return res.status(404).json({ error: '会话不存在' });
      if (!archived && session.orchestration === 'research') resumeArchivedResearch(sessionId);
      db.sessionChanges.record(sessionId, clientSource(req), archived ? 'archive' : 'restore');
      res.json({ archivedAt: session.archived_at });
    } catch (error) {
      console.error('[Archive Session] Error:', error);
      res.status(500).json({ error: '更新归档状态失败' });
    }
  });

  app.get('/api/sessions/:sessionId/native', async (req, res) => {
    const session = db.getSession(req.params.sessionId);
    if (!session) return res.status(404).json({ error: '会话不存在' });
    res.set('Cache-Control', 'no-store').json(await nativeDeletionOptions(sessionNativeIdentity(session)));
  });

  // 永久删除会话。删除原生会话必须使用单独的入口。
  app.delete(['/api/sessions/:sessionId', '/api/sessions/:sessionId/native'], async (req, res) => {
    try {
      const { sessionId } = req.params;
      if (isRunning(sessionId)) return res.status(409).json({ error: '请先停止此会话中正在运行的任务' });
      const session = db.getSession(sessionId);
      const native = req.path.split('/').filter(Boolean).length === 4;
      if (native && !session) return res.status(404).json({ error: '会话不存在' });
      const deletedLibraryKeys = native && session ? await deleteNativeConversation(sessionNativeIdentity(session), req.header('x-clab-native-session'), () => {
        const current = db.getSession(sessionId);
        return current && sessionNativeIdentity(current);
      }) : [];
      const success = db.deleteSession(sessionId);
      deleteLibraryConversation(`own:${sessionId}`);
      forgetUserAttachments(sessionId);

      if (!success) {
        return res.status(404).json({ error: "会话不存在" });
      }

      runHub.forgetFinishedSession(sessionId);
      res.json({ success: true, ...(native ? { deletedLibraryKeys } : {}) });
    } catch (error: any) {
      if (error instanceof NativeDeletionError) return res.status(error.status).json({ error: error.message });
      console.error("[Delete Session] Error:", error);
      res.status(500).json({ error: error?.message || "删除会话失败" });
    }
  });
}
