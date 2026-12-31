import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Express } from 'express';
import type { AssistantModel, AssistantModelSettings, WechatConnection, WechatLogin } from '../shared/wechat.js';
import { deliverConversationTurn, type TurnServer } from './conversation-turn.js';
import db, { createSessionSwitch, getMessage, getSession, withTransaction } from './db.js';
import { requireLocalImManagement } from './im-bridge.js';
import { dataDirPath } from './paths.js';
import { isProjectTaskSessionReserved } from './project-task-runs.js';
import { isSessionWorkActive } from './run-hub.js';
import { createWechatApi, WECHAT_ORIGIN, wechatOrigin, type WechatAccount, type WechatMessage } from './wechat-api.js';
import { chapterWatchUpdate, converseWithAssistant, type AssistantChapterRun, type AssistantMessage, type AssistantSelection } from './personal-assistant.js';
import { currentPolicy } from './assistant/policy.js';
import { assistantModelLabel, assistantModelOptions, loadAssistantDefault, matchAssistantModel, resolveAssistantModel, saveAssistantDefault } from './assistant-model.js';
import { boundModelForAgent } from './model-routing.js';
import { assistantHistory, ensureAssistantSession, importAssistantHistory, saveAssistantExchange, sessionAssistantModel, setAssistantSessionModel } from './assistant-session.js';
import { ASSISTANT_SESSION_ID, isAssistantTopic } from '../shared/assistant-session.js';
import { registry } from './agents/registry.js';
import { assistantMemoryCommand, rememberAssistantMemory } from './assistant-memory.js';
import { recordAssistantAnswer } from './assistant-attention.js';
import { personalCommand } from './assistant/personal-chat.js';
import { activeDeliveryKeys, pendingPersonalReply, finishPersonalReply } from './assistant/personal.js';
import type { DbSession } from './db.js';

type ChapterWatch = AssistantChapterRun & { context: string };
type Binding = WechatAccount & { sessionId?: string; cursor: string; boundAt: number; expired?: boolean;
  followups?: Record<string, string>;
  lastReply?: string; selection?: AssistantSelection; watches?: ChapterWatch[]; history?: AssistantMessage[];
  model?: AssistantModel; assistantMigrated?: true };
type Login = WechatLogin & { controller: AbortController; sessionId?: string; pin?: string };

const QR_TIMEOUT = 8 * 60_000;
const MAX_PROMPT = 6000;
const MAX_REPLY = 1800;

db.exec(`CREATE TABLE IF NOT EXISTS wechat_received (
  bot_id TEXT NOT NULL, event_id TEXT NOT NULL, received_at INTEGER NOT NULL,
  PRIMARY KEY(bot_id, event_id)
)`);

function loadBinding(file: string): Binding | undefined {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Binding;
    if (!saved?.token || !saved.botId || !saved.userId) return;
    return { ...saved, origin: wechatOrigin(saved.origin) };
  } catch { return; }
}

function credentialPath() {
  if (process.platform !== 'win32') return path.join(dataDirPath, 'wechat-account.json');
  // A custom data directory may be shared. Keep the token within this Windows user's profile.
  const local = process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local');
  const key = createHash('sha256').update(dataDirPath.toLowerCase()).digest('hex');
  return path.join(local, 'Clab', 'wechat', `${key}.json`);
}

export function createWechatChannel(getServer: () => TurnServer | undefined, {
  api = createWechatApi(), deliver = deliverConversationTurn, converse = converseWithAssistant,
  file = credentialPath(),
} = {}) {
  let binding = loadBinding(file);
  let monitor: AbortController | undefined;
  let turn: AbortSignal | undefined;
  let login: Login | undefined;
  let reconnecting = false;
  let replyFailed = false;
  let assistantQueue: Promise<unknown> = Promise.resolve();
  let pendingMessages = 0;

  function save(next: Binding) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
    binding = next;
  }

  function view(): WechatConnection {
    if (!binding) return { state: 'disconnected' };
    const state = binding.expired ? 'expired' : reconnecting ? 'reconnecting' : 'connected';
    if (!binding.sessionId) return { state, target: 'assistant', replyFailed, busy: pendingMessages > 0 };
    const session = getSession(binding.sessionId);
    return {
      state: !session || session.archived_at ? 'unavailable' : state,
      sessionId: binding.sessionId, sessionTitle: session?.title, replyFailed,
    };
  }

  async function assistantSession() {
    const session = await ensureAssistantSession();
    if (binding && !binding.sessionId && !binding.assistantMigrated && (binding.history?.length || binding.model)) {
      if (binding.history?.length) importAssistantHistory(session, binding.botId, binding.history, binding.boundAt);
      if (binding.model) setAssistantSessionModel(session, binding.model);
      save({ ...binding, assistantMigrated: true });
    }
    return getSession(session.id) ?? session;
  }

  async function modelSettings(): Promise<AssistantModelSettings> {
    const [defaultModel, options, session] = await Promise.all([resolveAssistantModel(loadAssistantDefault()),
      assistantModelOptions(), binding && !binding.sessionId ? assistantSession() : getSession(ASSISTANT_SESSION_ID)]);
    const active = session ? await resolveAssistantModel(sessionAssistantModel(session)) : defaultModel;
    const describe = (choice: AssistantModel) => options.find(option =>
      option.agentId === choice.agentId && option.model === choice.model) ?? { ...choice, label: assistantModelLabel(choice) };
    return {
      default: describe(defaultModel),
      current: binding && !binding.sessionId ? describe(active) : undefined,
      followsDefault: active.agentId === defaultModel.agentId && active.model === defaultModel.model,
      options,
    };
  }

  async function answerAssistant(account: Binding, session: DbSession, text: string, signal: AbortSignal) {
    const history = assistantHistory(session.id, false, text);
    const current = sessionAssistantModel(session);
    const command = text.normalize('NFKC').trim();
    const reset = /^(?:恢复默认模型|跟随默认模型|切回默认模型)[。.!！]?$/.test(command);
    const target = command.match(/^(?:请\s*|麻烦\s*|帮我\s*)*(?:把(?:私人助理的)?模型\s*)?(?:切换(?:模型)?(?:到|成|为)|换(?:成|到|用|回)|切(?:到|成|回)|改(?:用|成))\s*([^，,。!！?？\n]+?)(?=\s*[,，。!！]|\s*$)(?:\s*[,，。!！].*)?$/u)?.[1]?.replace(/(?:一下|试试|吧)?\s*\.?$/, '').trim();
    if (!reset && !target) {
      if (currentPolicy()) return { reply: { text: '', delegate: true } };
      return { reply: await converse(text, history, account.selection, signal, current).catch(() =>
        ({ text: '这轮我没拿到完整的模型回复。你刚才的话我已经记下了。' })) };
    }
    const next = reset ? await resolveAssistantModel(loadAssistantDefault()) : await matchAssistantModel(target!);
    if (!next) return { reply: { text: `我没找到「${target}」。当前使用 ${assistantModelLabel(await resolveAssistantModel(current))}。` } };
    const policy = currentPolicy();
    if (policy) {
      if (!policy.agents.includes(next.agentId) || registry.get(next.agentId)?.status.availability !== 'ready')
        return { reply: { text: '该成员未授权或未就绪，请在 Clab 的「用量与授权」中检查。' } };
      return { reply: { text: `已切换到 ${assistantModelLabel(next)}。请发送下一项任务。` }, model: next };
    }
    try {
      const output = await converse(text, history, account.selection, signal, next, true);
      const prefix = `已切换到 ${assistantModelLabel(next)}。`;
      const continued = /[,，]/.test(command) ? `\n${output.text}` : '';
      return { reply: { text: prefix + continued }, model: next };
    } catch {
      return { reply: { text: `这次没能切换到 ${assistantModelLabel(next)}，当前仍使用 ${assistantModelLabel(await resolveAssistantModel(current))}。` } };
    }
  }

  async function sendReply(account: Binding, context: string, text: string, signal: AbortSignal, messageId?: string) {
    if (signal.aborted) return false;
    const message = text.length > MAX_REPLY ? `${text.slice(0, MAX_REPLY).replace(/[\uD800-\uDBFF]$/, '')}…` : text;
    try {
      await api.send(account, context, message, signal, messageId);
      if (signal.aborted) return false;
      replyFailed = false;
      return true;
    } catch (error) {
      if (!signal.aborted) {
        replyFailed = true;
        const code = error instanceof Error ? error.message.match(/（(?:HTTP )?(-?\d+)）。$/)?.[1] : undefined;
        console.warn('[WeChat] 回复回传失败', code ?? (error instanceof Error ? error.name : 'Error'));
      }
      return false;
    }
  }

  async function watchAssistant(signal: AbortSignal) {
    let retry: { message: string; after: number } | undefined;
    while (!signal.aborted) {
      const account = binding;
      if (account?.followups && !account.sessionId && !account.expired) {
        const keys = Object.keys(account.followups);
        const next = pendingPersonalReply(keys);
        if (next && (retry?.message !== next.message || retry.after <= Date.now())) {
          const sent = await sendReply(account, account.followups[next.delivery], next.content, signal, next.message);
          if (signal.aborted) return;
          if (sent || retry?.message === next.message) {
            finishPersonalReply(next.message);
            retry = undefined;
          } else retry = { message: next.message, after: Date.now() + 15_000 };
        }
        if (binding === account && !signal.aborted) {
          const active = activeDeliveryKeys();
          const kept = keys.filter(key => active.has(key));
          if (kept.length !== keys.length) save({ ...account, followups: kept.length
            ? Object.fromEntries(kept.map(key => [key, account.followups![key]])) : undefined });
        }
      }
      for (const job of account?.watches ?? []) {
        if (!account || signal.aborted) return;
        const update = chapterWatchUpdate(job);
        if (!update) continue;
        if ('text' in update && update.text && !(await sendReply(account, job.context, update.text, signal))) continue;
        if (!signal.aborted && binding?.botId === account.botId) {
          const watches = update.retire ? binding.watches?.filter(item => item.instructionId !== job.instructionId) :
            binding.watches?.map(item => item.instructionId !== job.instructionId ? item : { ...item, notifiedDecision: update.decisionId });
          save({ ...binding, watches });
        }
      }
      await delay(3500, undefined, { signal }).catch(() => {});
    }
  }

  function replyText(messageId: string | undefined, sessionId: string) {
    const message = messageId ? getMessage(messageId) : undefined;
    if (!message || message.session_id !== sessionId || message.role !== 'assistant') return '';
    const text = message.content.trim();
    return text.length > MAX_REPLY ? `${text.slice(0, MAX_REPLY).replace(/[\uD800-\uDBFF]$/, '')}\n\n全文见 Clab 会话。` : text;
  }

  async function receive(account: Binding, message: WechatMessage, signal: AbortSignal) {
    if (signal.aborted || !message || message.message_type !== 1 || message.group_id || message.from_user_id !== account.userId ||
      typeof message.context_token !== 'string' || !message.context_token ||
      (typeof message.create_time_ms === 'number' && message.create_time_ms < account.boundAt - 60_000)) return;
    const id = message.message_id ?? message.seq ?? message.client_id;
    if ((typeof id !== 'string' && typeof id !== 'number') || !String(id) || String(id).length > 200) return;
    const claimed = db.prepare('INSERT OR IGNORE INTO wechat_received (bot_id,event_id,received_at) VALUES (?,?,?)')
      .run(account.botId, String(id), Date.now());
    if (!claimed.changes) return;
    const context = message.context_token;
    const send = (text: string) => sendReply(account, context, text, signal);
    const text = Array.isArray(message.item_list) ? message.item_list
      .filter(item => item?.type === 1 && typeof item.text_item?.text === 'string')
      .map(item => item.text_item!.text).join('\n').trim() : '';
    if (!text || text.length > MAX_PROMPT) return send('请发一条 6000 字以内的文字消息。');
    if (!account.sessionId) {
      pendingMessages++;
      assistantQueue = assistantQueue.catch(() => {}).then(async () => {
        if (signal.aborted || binding?.botId !== account.botId) return;
        let session = await assistantSession();
        while (!signal.aborted && isSessionWorkActive(session.id)) {
          await delay(750, undefined, { signal }).catch(() => {});
          session = getSession(session.id) ?? session;
        }
        if (signal.aborted || binding?.botId !== account.botId) return;
        if (session.archived_at) return send('「我的助理」已归档，可在 Clab 里恢复。');
        const delivery = randomUUID();
        const answer = personalCommand(text, session.title, false, delivery);
        if (answer) {
          if (activeDeliveryKeys().has(delivery)) save({ ...binding, followups: { ...binding.followups, [delivery]: context } });
          saveAssistantExchange(session, text, answer);
          return send(answer);
        }
        const claim = assistantMemoryCommand(text, session.title);
        if (claim !== undefined) {
          const saved = saveAssistantExchange(session, text, () => rememberAssistantMemory(claim, text));
          return send(saved.text);
        }
        const current = sessionAssistantModel(session);
        const response = await answerAssistant(binding, session, text, signal);
        const { reply } = response;
        while (!signal.aborted && isSessionWorkActive(session.id)) {
          await delay(750, undefined, { signal }).catch(() => {});
          session = getSession(session.id) ?? session;
        }
        if (signal.aborted || binding?.botId !== account.botId) return;
        if ('delegate' in reply && reply.delegate) {
          const server = getServer();
          if (!server) return send('Clab 的执行服务正在启动。');
          const result = await deliver(server, session, text, sessionAssistantModel(session))
            .catch(() => ({ error: '执行未完成', messageId: undefined }));
          const answer = replyText(result.messageId, session.id);
          return send(answer || '这轮未完成，请在 Clab 的「我的助理」查看执行情况。');
        }
        const run = 'run' in reply ? reply.run : undefined;
        const watches = run ? [
          ...(binding.watches ?? []).filter(item => item.sessionId !== run.sessionId || item.chapterId !== run.chapterId),
          { ...run, context },
        ] : binding.watches;
        if (response.model) setAssistantSessionModel(session, response.model);
        saveAssistantExchange(session, text, reply.text, response.model ?? current);
        save({ ...binding, selection: ('selection' in reply ? reply.selection : undefined) ?? binding.selection, watches });
        return send(reply.text);
      }).finally(() => { pendingMessages--; });
      return assistantQueue;
    }
    const session = getSession(account.sessionId);
    const server = getServer();
    if (!session || session.archived_at || !server) return send('绑定的 Clab 会话目前不可用，请在桌面端查看。');
    const working = turn === signal || isSessionWorkActive(session.id, true) || isProjectTaskSessionReserved(session.id);
    if (text === '查看进度' || text === '上次结果') {
      const last = replyText(binding?.lastReply, session.id);
      return send(working ? '当前会话仍在处理。' : last || '当前会话还没有可回传的微信任务结果。');
    }
    if (working) return send('当前会话仍在处理。完成后可发「查看进度」，或稍后再发这条指令。');

    turn = signal;
    const notice = setTimeout(() => void send('Clab 已收到，正在处理。稍后可发「查看进度」。'), 4000);
    try {
      const result = await deliver(server, session, text);
      if (signal.aborted) return;
      const answer = replyText(result.messageId, session.id);
      if (answer && binding) save({ ...binding, lastReply: result.messageId });
      await send(result.error ? '这轮未完成，请在 Clab 会话查看详情。' : answer || '已处理，请在 Clab 会话查看结果。');
    } catch {
      await send('这轮未能执行，请在 Clab 会话查看后重试。');
    } finally {
      clearTimeout(notice);
      if (turn === signal) turn = undefined;
    }
  }

  async function poll(account: Binding, signal: AbortSignal) {
    let retry = 1000;
    while (!signal.aborted) {
      try {
        // The next cursor is written after all events in the batch have been claimed.
        const update = await api.updates(account, binding?.cursor ?? '', signal);
        if (signal.aborted || !binding) return;
        if (update.ret === -14 || update.errcode === -14) {
          save({ ...binding, expired: true });
          return;
        }
        if (update.ret || update.errcode) throw new Error('WeChat poll failed');
        reconnecting = false;
        retry = 1000;
        if (Array.isArray(update.msgs)) for (const message of update.msgs) {
          void receive(account, message, signal).catch(() => { if (!signal.aborted) replyFailed = true; });
        }
        if (typeof update.get_updates_buf === 'string' && update.get_updates_buf && update.get_updates_buf !== binding.cursor) {
          save({ ...binding, cursor: update.get_updates_buf });
        }
        await delay(250, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof Error && error.name === 'TimeoutError') continue;
        reconnecting = true;
        await delay(retry, undefined, { signal }).catch(() => {});
        retry = Math.min(retry * 2, 30_000);
      }
    }
  }

  function start() {
    if (!binding || binding.expired || monitor) return;
    const controller = new AbortController();
    monitor = controller;
    if (!binding.sessionId) void assistantSession().catch(error => console.error('[wechat] 助理会话初始化失败', error));
    if (!binding.sessionId) void watchAssistant(controller.signal).catch(error => {
      if (!controller.signal.aborted) console.error('[wechat] 助理回执处理失败', error);
    });
    void poll(binding, controller.signal).finally(() => {
      controller.abort();
      if (monitor === controller) monitor = undefined;
    });
  }

  function endLogin(flow: Login, state: WechatLogin['state'], error?: string) {
    flow.state = state;
    flow.error = error;
    flow.qr = undefined;
    flow.pin = undefined;
    flow.controller.abort();
  }

  async function authorize(flow: Login) {
    const { signal } = flow.controller;
    const ttl = setTimeout(() => endLogin(flow, 'expired'), QR_TIMEOUT);
    try {
      const qr = await api.qr(signal);
      if (typeof qr.qrcode !== 'string' || !qr.qrcode || typeof qr.qrcode_img_content !== 'string' ||
        !qr.qrcode_img_content || qr.qrcode_img_content.length > 1800) throw new Error('微信未返回可用的二维码，请重试。');
      if (signal.aborted) return;
      flow.qr = qr.qrcode_img_content;
      flow.state = 'waiting';
      let origin = WECHAT_ORIGIN;
      while (!signal.aborted) {
        await delay(600, undefined, { signal });
        if (flow.state === 'pin' && !flow.pin) continue;
        let result: Awaited<ReturnType<typeof api.login>>;
        const pin = flow.pin;
        // Keep the PIN through request timeouts. Clear it once there is a business response.
        try { result = await api.login(origin, qr.qrcode, signal, pin); }
        catch { continue; }
        if (signal.aborted) return;
        if (result.status && result.status !== 'wait') flow.pin = undefined;
        if (result.status?.includes('need_verifycode')) {
          flow.state = 'pin';
          flow.error = pin ? '微信未接受该验证码，请查看手机上的数字后重试。' : undefined;
          continue;
        }
        if (result.status === 'scaned' || result.status === 'scaned_but_redirect') {
          flow.state = 'scanned';
          flow.error = undefined;
        }
        if (result.status === 'scaned_but_redirect' && result.redirect_host) origin = wechatOrigin(result.redirect_host);
        if (result.status === 'expired' || result.status === 'verify_code_blocked') return endLogin(flow, 'expired');
        if (result.status === 'binded_redirect') return endLogin(flow, 'error', '微信提示这个机器人已绑定，请重新生成二维码。');
        if (result.status !== 'confirmed') continue;
        const { bot_token: token, ilink_bot_id: botId, ilink_user_id: userId, baseurl } = result;
        if (!token || !botId || !userId || typeof token !== 'string' || typeof botId !== 'string' || typeof userId !== 'string') {
          throw new Error('微信未返回完整的授权信息，请重新扫码。');
        }
        const session = flow.sessionId && getSession(flow.sessionId);
        if (flow.sessionId && (!session || session.archived_at)) throw new Error('目标会话已归档或删除。');
        save({ token, botId, userId, origin: baseurl ? wechatOrigin(baseurl) : origin, sessionId: flow.sessionId, cursor: '', boundAt: Date.now() });
        replyFailed = false;
        endLogin(flow, 'connected');
        start();
      }
    } catch (error) {
      if (!signal.aborted) endLogin(flow, 'error', error instanceof Error && error.message.startsWith('微信')
        ? error.message : '未能连接微信，请重试。');
    } finally { clearTimeout(ttl); }
  }

  function publicLogin({ id, state, qr, error }: Login): WechatLogin { return { id, state, qr, error }; }

  function register(app: Express) {
    const base = '/api/im/wechat';
    app.use(base, requireLocalImManagement);
    app.get('/api/assistant/session/status', requireLocalImManagement, (req, res) => {
      const id = req.query.sessionId ?? ASSISTANT_SESSION_ID;
      const session = typeof id === 'string' && (id === ASSISTANT_SESSION_ID || isAssistantTopic(id)) ? getSession(id) : undefined;
      if (!session) return res.sendStatus(404);
      const newest = db.prepare('SELECT id FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
        .get(session.id) as { id: string } | undefined;
      res.set('Cache-Control', 'no-store').json({ revision: JSON.stringify([newest?.id, session.agent_id, session.model,
        session.permission_mode, session.cwd, session.archived_at, session.paused_message_id]) });
    });
    app.put('/api/assistant/session/model', requireLocalImManagement, (req, res) => {
      const targetSessionId = req.body?.sessionId;
      const session = isAssistantTopic(targetSessionId) ? getSession(targetSessionId)
        : targetSessionId == null || targetSessionId === ASSISTANT_SESSION_ID ? ensureAssistantSession() : undefined;
      if (!session) return res.sendStatus(404);
      if (session.archived_at || session.id === ASSISTANT_SESSION_ID && pendingMessages || isSessionWorkActive(session.id, true)) {
        return res.status(409).json({ error: '等助理当前回合结束后再切换。' });
      }
      const { agentId, model, expectedAgentId, expectedModel } = req.body ?? {};
      if (expectedAgentId !== session.agent_id || expectedModel !== session.model) {
        return res.status(409).json({ error: '助理的配置已变更，请刷新后再试。' });
      }
      if (typeof agentId !== 'string' || typeof model !== 'string' || model.length > 1024 || /[\u0000-\u001f\u007f]/.test(model)) {
        return res.status(400).json({ error: '请选择有效的 Agent 和模型。' });
      }
      const target = registry.get(agentId);
      if (!target || (agentId !== session.agent_id && target.status.availability !== 'ready')) {
        return res.status(400).json({ error: '请选择已就绪的 Agent。' });
      }
      if (model && boundModelForAgent(agentId, model) === '') {
        return res.status(409).json({ error: '模型已不可用，请刷新模型列表后重新选择。' });
      }
      let switchEvent = null;
      if (agentId !== session.agent_id || model !== session.model) {
        const previousAgentId = session.agent_id ?? null;
        const previousModel = session.model ?? '';
        const agentChanged = agentId !== previousAgentId;
        switchEvent = withTransaction(() => {
          setAssistantSessionModel(session, { agentId, model });
          return createSessionSwitch({
            sessionId: session.id,
            kind: agentChanged ? 'agent' : 'model',
            fromAgentId: previousAgentId,
            fromModel: previousModel,
            toAgentId: agentId,
            toModel: model,
          });
        });
        // A model-only change can be applied to the live session, including
        // ACP clients that support changing models but cannot reload a session.
        if (agentChanged) {
          registry.getProvider(session.agent_id || '')?.resetSession?.(session.id);
          registry.getProvider(agentId)?.resetSession?.(session.id);
        }
      }
      return res.json({ agentId, model, switchEvent, permissionMode:getSession(session.id)?.permission_mode });
    });
    app.post('/api/assistant/attention/:id/answer', requireLocalImManagement, (req, res) => {
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!text || text.length > MAX_PROMPT) return res.status(400).json({ error: '请输入 6000 字以内的答复。' });
      const item = getMessage(req.params.id);
      const session = item && (item.session_id === ASSISTANT_SESSION_ID || isAssistantTopic(item.session_id)) ? getSession(item.session_id) : undefined;
      const server = getServer();
      if (!session || session.archived_at || !server) return res.status(409).json({ error: '我的助理当前不可用。' });
      if (session.id === ASSISTANT_SESSION_ID && pendingMessages || isSessionWorkActive(session.id)) return res.status(409).json({ error: '等助理当前回合结束后再提交。' });
      const decision = recordAssistantAnswer(req.params.id, text);
      if (!decision) return res.status(409).json({ error: '这条待办已经处理或不存在。' });
      res.status(202).json({ id: session.id });
      void deliver(server, session, `请按我的答复继续原任务。待办问题仅供定位。\n${JSON.stringify({ 问题: decision.question, 我的答复: text })}`,
        sessionAssistantModel(session)).catch(error => console.error('[Assistant] 待办续办提交失败', error));
    });
    app.get(base, (_req, res) => res.json(view()));
    app.get(`${base}/models`, async (_req, res) => {
      try { res.json(await modelSettings()); } catch { res.status(500).json({ error: '无法读取助理模型。' }); }
    });
    app.post(`${base}/models`, async (req, res) => {
      try {
        if (req.body?.followDefault === true) {
          if (pendingMessages) return res.status(409).json({ error: '等当前微信回复结束后再切换模型。' });
          const session = await assistantSession();
          if (isSessionWorkActive(session.id)) return res.status(409).json({ error: '等助理当前回合结束后再切换模型。' });
          setAssistantSessionModel(session, await resolveAssistantModel(loadAssistantDefault()));
        } else {
          const prior = await modelSettings();
          const choice = (await assistantModelOptions()).find(option =>
            option.agentId === req.body?.agentId && option.model === req.body?.model);
          if (!choice) return res.status(400).json({ error: '请选择列表里的助理模型。' });
          const session = getSession(ASSISTANT_SESSION_ID);
          if (prior.followsDefault && (pendingMessages || (session && isSessionWorkActive(session.id)))) {
            return res.status(409).json({ error: '等助理当前回合结束后再切换模型。' });
          }
          saveAssistantDefault({ agentId: choice.agentId, model: choice.model });
          if (prior.followsDefault && session) setAssistantSessionModel(session, choice);
        }
        return res.json(await modelSettings());
      } catch { return res.status(500).json({ error: '未能更新助理模型。' }); }
    });
    app.post(`${base}/login`, (req, res) => {
      const sessionId = req.body?.sessionId;
      const session = typeof sessionId === 'string' && getSession(sessionId);
      if (sessionId !== undefined && (!session || session.archived_at)) return res.status(404).json({ error: '请先打开要绑定的会话。' });
      if (binding && (!binding.expired || binding.sessionId !== sessionId)) {
        return res.status(409).json({ error: '微信已绑定，请先解除已有绑定。' });
      }
      if (login && !login.controller.signal.aborted) {
        if (login.sessionId === sessionId) return res.json(publicLogin(login));
        return res.status(409).json({ error: '另一个会话正在等待扫码。' });
      }
      login = { id: randomUUID(), state: 'loading', sessionId, controller: new AbortController() };
      void authorize(login);
      res.status(202).json(publicLogin(login));
    });
    app.post(`${base}/assistant`, (_req, res) => {
      if (!binding || binding.expired) return res.status(409).json({ error: '请重新扫码。' });
      if (turn) return res.status(409).json({ error: '请等当前微信任务结束再切换。' });
      if (!binding.sessionId) return res.json(view());
      const next = { ...binding, sessionId: undefined, lastReply: undefined, selection: { sessionId: binding.sessionId } };
      save(next);
      stop();
      start();
      res.json(view());
    });
    app.get(`${base}/login/:id`, (req, res) => {
      if (!login || login.id !== req.params.id) return res.sendStatus(404);
      res.json(publicLogin(login));
    });
    app.post(`${base}/login/:id/code`, (req, res) => {
      if (!login || login.id !== req.params.id || login.state !== 'pin' || login.controller.signal.aborted) return res.sendStatus(409);
      if (typeof req.body?.pin !== 'string' || !/^\d{4,8}$/.test(req.body.pin)) return res.status(400).json({ error: '请输入手机上显示的数字。' });
      if (login.pin) return res.status(409).json({ error: '正在验证，请稍候。' });
      login.pin = req.body.pin;
      res.sendStatus(204);
    });
    app.delete(`${base}/login/:id`, (req, res) => {
      if (login?.id === req.params.id && !login.controller.signal.aborted) endLogin(login, 'expired');
      res.sendStatus(204);
    });
    app.delete(base, (req, res) => {
      if (binding && binding.sessionId !== req.body?.sessionId) return res.status(409).json({ error: '请在已绑定的会话里解除连接。' });
      try {
        rmSync(file, { force: true });
        binding = undefined;
        stop();
        res.sendStatus(204);
      } catch { res.status(500).json({ error: '未能解除绑定，请重试。' }); }
    });
  }

  function stop() {
    monitor?.abort();
    monitor = undefined;
    if (login && !login.controller.signal.aborted) endLogin(login, 'expired');
    reconnecting = false;
  }

  return { register, start, stop };
}
