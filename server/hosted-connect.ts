import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Express } from 'express';
import { validate as isUuid } from 'uuid';
import {
  connectContext, connectId, connectKey, connectRandom, connectSecret, connectSessionKey,
  openConnect, sealConnect, type ConnectCipherKey, type ConnectDeviceKey, type ConnectFrame, type ConnectUserProfile,
} from '../shared/connect-wire.js';
import type { RemoteChatDevice } from '../shared/remote-chat.js';
import type { ResearchAttentionItem, ResearchQueueState } from '../shared/research-queue.js';
import { CLAB_CONNECT_ORIGIN, type ConnectProjectTask } from '../shared/project-task.js';
import { CLI_PERMISSION_OPTIONS } from '../shared/permissions.js';
import type { DbMessage, DbProject, DbSession } from './db.js';
import type { mobileReview as reviewService } from './mobile-review.js';
import { clabTunnelConfig, startClabTunnel } from './connect-tunnel.js';
import { listPendingPermissionMeta } from './agents/permissionMeta.js';
import { createConnectPush, readPushSubscription, type PushSubscription } from './connect-push.js';
import { connectMessageAttachments, connectProfileAvatar, readConnectAttachment } from './connect-attachments.js';
import { phoneUploads } from './phone-uploads.js';
import { runHub } from './run-hub.js';
import { normalize as normalizeUserProfile } from './user-profile.js';

const INVITE_MS = 10 * 60_000;
const DEVICE_MS = 30 * 24 * 60 * 60_000;
const SESSION_ID = /^[\w-]{1,120}$/;
type StoredDevice = RemoteChatDevice & ConnectDeviceKey & { push?: PushSubscription };
type Bridge = {
  request(device: RemoteChatDevice, path: string, body?: object, method?: 'PATCH' | 'DELETE', signal?: AbortSignal): Promise<Response>;
  revoke?(id: string): void;
  close(): void;
};
class PhoneError extends Error {}
type PhoneReceipt = {
  sessionId: string;
  deviceId: string;
  fingerprint: string;
  status: 'pending' | 'queued' | 'accepted' | 'uncertain';
};
class HostRequestError extends PhoneError {
  constructor(message: string, readonly status: number) { super(message); }
}
type Peer = {
  context: string; key: ConnectCipherKey; sequence: number;
  deviceId: string; invite: boolean; challengeExpiresAt: number;
};
type Link = {
  controller: AbortController;
  peer?: Peer;
  queue: Promise<void>;
  waiting: number;
};
type Options = {
  mobileReview?: typeof reviewService;
  app: Express; dataDirectory: string; origin?: string; hostKey?: string;
  assetsDirectory?: string;
  openBridge(): Promise<Bridge>;
  sessions(): DbSession[]; session(id: string): DbSession | null | undefined;
  messages(id: string): DbMessage[];
  message?(id: string): DbMessage | undefined;
  modelsFor?(agentId: string): Promise<Array<{modelId: string; name: string}>>;
  chatAgents?(): { id: string; name: string }[];
  project?(id: string): Pick<DbProject, 'id' | 'name'> | undefined;
  isRunning?(id: string): boolean;
  attention?(): ResearchAttentionItem[];
  projectTask?(id: string): ConnectProjectTask | undefined;
  projectAttention?(): string[];
};

function readFile(path: string) {
  try { return lstatSync(path).isFile() ? readFileSync(path, 'utf8') : ''; } catch { return ''; }
}

function validDevice(device: StoredDevice) {
  if (!device || typeof device.id !== 'string' || !connectId.test(device.id) ||
    typeof device.secret !== 'string' || !connectSecret.test(device.secret) ||
    !Number.isSafeInteger(device.pairedAt) || !Number.isSafeInteger(device.expiresAt) ||
    device.pairedAt > Date.now() || device.expiresAt <= device.pairedAt) return;
  // Older records used separate Date.now() calls for the start and end.
  const expiresAt = Math.min(device.expiresAt, device.pairedAt + DEVICE_MS);
  if (expiresAt <= Date.now()) return;
  return {
    id: device.id, secret: device.secret, pairedAt: device.pairedAt, expiresAt,
    name: typeof device.name === 'string' ? device.name.slice(0, 80) : '手机浏览器',
    push: readPushSubscription(device.push),
  };
}

export function createHostedConnect({
  app, dataDirectory, openBridge, sessions, session, messages, message, chatAgents,
  project, modelsFor, isRunning, attention = () => [], mobileReview, projectTask, projectAttention = () => [],
  assetsDirectory = join(process.cwd(), 'connect', 'dist'),
  origin = CLAB_CONNECT_ORIGIN, hostKey = readFile(join(dataDirectory, 'clab-connect-host.key')).trim(),
}: Options) {
  // Production always uses TLS. Plain HTTP is reserved for local development and tests.
  const endpoint = new URL(origin);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  const configured = connectSecret.test(hostKey) && !endpoint.username && !endpoint.password &&
    (endpoint.protocol === 'https:' || local && endpoint.protocol === 'http:');
  origin = endpoint.origin;
  const hostId = createHash('sha256').update(hostKey).digest('hex').slice(0, 32);
  const statePath = join(dataDirectory, 'clab-connect-devices.json');
  const devices = new Map<string, StoredDevice>();
  // Bound the short-lived acknowledgement cache. Ordinary chat messages also
  // keep their client id in history, including after a host restart.
  const receipts = new Map<string, PhoneReceipt>();
  try {
    const saved = JSON.parse(readFile(statePath)) as { hostId: string; devices: StoredDevice[] };
    if (configured && saved.hostId === hostId && Array.isArray(saved.devices)) for (const record of saved.devices) {
      const device = validDevice(record);
      if (device && devices.size < 12) devices.set(device.id, device);
    }
  } catch { /* First launch. */ }

  let invite: (ConnectDeviceKey & { expiresAt: number }) | undefined;
  let lastPairing: { id: string; deviceName: string } | undefined;
  let socket: WebSocket | undefined;
  let bridge: Bridge | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let starting: Promise<void> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let opening: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  let tunnel: Awaited<ReturnType<typeof startClabTunnel>> | undefined;
  const uploads = phoneUploads();
  let directBridge: Promise<Bridge> | undefined;
  const links = new Map<string, Link>();
  const push = createConnectPush(dataDirectory, origin);
  const seenAttention = new Map<string, Set<string>>();
  let notificationTimer: ReturnType<typeof setInterval> | undefined;
  let notifying = false;
  const online = () => !stopped && (tunnel?.online ?? (socket?.readyState === WebSocket.OPEN));

  function disconnect(id: string) {
    const link = links.get(id);
    links.delete(id);
    link?.controller.abort();
  }

  function forget(id: string) {
    for (const [peerId, link] of links) if (link.peer?.deviceId === id) disconnect(peerId);
    seenAttention.delete(id);
    bridge?.revoke?.(id);
  }

  function cancelInvite() {
    if (!invite) return;
    const id = invite.id;
    invite = undefined;
    for (const [peerId, link] of links) if (link.peer?.invite && link.peer.deviceId === id) disconnect(peerId);
  }

  // Device lifetime can exceed the largest Node timer. Always check the real
  // deadline as well, including after suspend/resume and slow bridge responses.
  function scheduleExpiry() {
    clearTimeout(expiry);
    if (stopped) return;
    const at = Math.min(invite?.expiresAt ?? Infinity, ...[...devices.values()].map(d => d.expiresAt));
    if (!Number.isFinite(at)) return;
    expiry = setTimeout(() => {
      if (invite && invite.expiresAt <= Date.now()) cancelInvite();
      let changed = false;
      for (const [id, device] of devices) {
        if (device.expiresAt > Date.now()) continue;
        devices.delete(id);
        forget(id);
        changed = true;
      }
      if (changed) {
        try { save(new Map(devices)); } catch { /* Expired entries are also rejected on load. */ }
      }
      scheduleExpiry();
    }, Math.max(0, Math.min(at - Date.now(), 2_147_483_647))).unref();
  }

  function sessionSummary(row: DbSession) {
    const { id, title, kind, agent_id, agent_ids, orchestration, updated_at, cwd } = row;
    const entry = project?.(id);
    const folder = cwd?.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const group = entry ? { id: entry.id, name: entry.name.slice(0, 120) } : folder ? {
      id: createHash('sha256').update(folder.toLowerCase()).digest('hex').slice(0, 16),
      name: (folder.split('/').at(-1) ?? folder).slice(0, 120),
    } : undefined;
    let members: string[] = [];
    if (kind === 'group' && agent_ids) {
      try {
        const parsed: unknown = JSON.parse(agent_ids);
        if (Array.isArray(parsed)) members = parsed.filter(value => typeof value === 'string').slice(0, 9);
      } catch { /* Older records can omit group members. */ }
    }
    return { id, title: title.slice(0, 180), kind, agentId: agent_id, members, project: group, pinned: row.pinned === 1,
      research: orchestration === 'research', updatedAt: updated_at };
  }

  function save(next: Map<string, StoredDevice>) {
    const temp = statePath + '.' + connectRandom() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify({ hostId, devices: [...next.values()] }), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, statePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        try { unlinkSync(temp); } catch { /* Best effort cleanup. */ }
      }
      throw new PhoneError('无法保存设备设置，请检查原主机的存储空间和权限。');
    }
    const removed = [...devices.keys()].filter(id => !next.has(id));
    devices.clear();
    for (const [id, device] of next) devices.set(id, device);
    for (const id of removed) forget(id);
    scheduleExpiry();
  }

  function status() {
    return {
      configured, online: online(), origin, lastPairing,
      devices: [...devices.values()].filter(device => device.expiresAt > Date.now())
        .map(({ id, name, pairedAt, expiresAt }) => ({ id, name, pairedAt, expiresAt })),
    };
  }

  app.use('/api/remote-access/hosted', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.get('/api/remote-access/hosted', (_req, res) => res.json(status()));
  app.post('/api/remote-access/hosted/pair', (_req, res) => {
    if (!online()) return res.status(503).json({ error: '原主机正在连接 Clab 公网入口，请稍后重试。' });
    cancelInvite();
    invite = { id: connectRandom(), secret: connectRandom(32), expiresAt: Date.now() + INVITE_MS };
    scheduleExpiry();
    lastPairing = undefined;
    const url = new URL('/', origin);
    url.searchParams.set('host', hostId);
    url.hash = 'pair=' + invite.id + '&key=' + invite.secret;
    res.json({ id: invite.id, url: url.href, expiresAt: invite.expiresAt });
  });
  app.delete('/api/remote-access/hosted/pair/:id', (req, res) => {
    if (invite?.id === req.params.id) cancelInvite();
    res.json({ ok: true });
  });
  app.delete('/api/remote-access/hosted/devices/:id', (req, res) => {
    const next = new Map(devices);
    if (next.delete(req.params.id)) {
      try { save(next); } catch { return res.status(503).json({ error: '无法保存撤销，请检查存储空间和权限后重试。' }); }
    }
    res.json(status());
  });

  function pendingItems() {
    const research = attention().filter(item => !item.decision.answer);
    const permissions = listPendingPermissionMeta()
      .filter(meta => session(meta.sessionId) && (!isRunning || isRunning(meta.sessionId)))
      .map(meta => ({
        ...meta, sessionTitle: session(meta.sessionId)?.title.slice(0, 180),
        options: (meta.options ?? CLI_PERMISSION_OPTIONS).filter(option =>
          option.kind === 'allow_once' || option.kind === 'reject_once'),
      }));
    return { research, permissions };
  }

  function attentionKeys() {
    const { research, permissions } = pendingItems();
    return new Set([
      ...research.map(item => 'research:' + item.decision.id),
      ...permissions.map(item => 'permission:' + item.requestId),
      ...projectAttention().map(id => 'project-task:' + id),
      ...(mobileReview?.work() ?? []).map(item => 'work:' + item.kind + ':' + item.id),
    ]);
  }

  async function notifyPending() {
    const targets = [...devices.values()].filter(device => device.push && device.expiresAt > Date.now());
    if (notifying || !targets.length) return;
    notifying = true;
    try {
      const keys = attentionKeys();
      await Promise.all(targets.map(async device => {
        const previous = seenAttention.get(device.id);
        if (previous && [...keys].some(key => !previous.has(key))) {
          const subscription = readPushSubscription(device.push);
          if (!subscription) return;
          try { await push.send(subscription, hostId); }
          catch (error) {
            const code = (error as { statusCode?: number }).statusCode;
            const current = devices.get(device.id);
            if ((code === 404 || code === 410) && current?.push?.endpoint === subscription.endpoint) {
              const next = new Map(devices);
              next.set(device.id, { ...current, push: undefined });
              save(next);
              seenAttention.delete(device.id);
            }
            return;
          }
        }
        if (!stopped && devices.get(device.id)?.push?.endpoint === device.push?.endpoint) seenAttention.set(device.id, keys);
      }));
    } finally { notifying = false; }
  }

  async function call(device: RemoteChatDevice & { push?: PushSubscription }, input: Record<string, unknown>, signal: AbortSignal,
      direct?: Bridge) {
    const transport = direct ?? bridge;
    if (direct && ['push-settings', 'push-subscription', 'manage-session'].includes(String(input.action))) throw new PhoneError('请在原主机管理。');
    function check() {
      if (stopped || signal.aborted || (!direct && !devices.has(device.id)) || device.expiresAt <= Date.now()) {
        throw new PhoneError('配对已失效，请在原主机重新扫码。');
      }
    }
    async function requestJson<T = unknown>(path: string, body?: object, method?: 'PATCH' | 'DELETE'): Promise<T> {
      check();
      if (!transport) throw new PhoneError('原主机正在启动。');
      const { id, name, pairedAt, expiresAt } = device;
      const response = await transport.request({ id, name, pairedAt, expiresAt }, path, body, method, signal);
      if (response.ok && response.headers.get('content-type')?.includes('text/event-stream')) {
        // Accepted runs stay on the host even if a phone briefly goes offline.
        void response.body?.pipeTo(new WritableStream()).catch(() => {});
        return { accepted: true } as T;
      }
      const data = await response.json().catch(() => null);
      check();
      if (!response.ok) throw new HostRequestError(response.status < 500 && data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
        ? data.error : '原主机暂时无法执行这项操作。', response.status);
      return data as T;
    }
    async function readProfile() {
      const data = await requestJson('/api/user-profile').catch(() => undefined);
      if (!data) return;
      const { nickname, avatar, avatarImage } = normalizeUserProfile(data);
      const file = connectProfileAvatar(dataDirectory, avatarImage);
      const profile: ConnectUserProfile = { nickname, avatar, image: file?.info };
      return { profile, file };
    }

    check();
    if (input.action === 'resume') return { deviceId: device.id };
    if (input.deviceId !== undefined && input.deviceId !== device.id) {
      throw new PhoneError('设备授权已变化，请重新打开原主机。');
    }
    if (input.action === 'upload') {
      const result = uploads.chunk(device.id, input);
      if (!result) throw new PhoneError('附件传输中断，请重新选择文件。');
      return result;
    }
    if (input.action === 'reports') return mobileReview?.reports() ?? { items: [] };
    if (input.action === 'ignore-notice' || input.action === 'restore-notice' || input.action === 'delete-notices') {
      if (!mobileReview?.updateNotice(input)) throw new PhoneError('这条提醒已经变化，请刷新。');
      return { ok:true };
    }
    const availableModels = async (id: string) => (await modelsFor?.(id) ?? []).slice(0, 240)
      .map(({ modelId, name }) => ({ modelId, name }));
    if (input.action === 'models') {
      const id = input.agentId;
      if (typeof id !== 'string' || !chatAgents?.().some(item => item.id === id)) throw new PhoneError('助手暂不可用。');
      return { models: await availableModels(id) };
    }
    if (input.action === 'attention') {
      const { research, permissions } = pendingItems();
      const tasks = projectAttention();
      const work = mobileReview?.work() ?? [];
      return { history: mobileReview?.noticeHistory(), research: research.slice(0, 12).map(({ decision, ...item }) => ({
        ...item, decision: { id: decision.id, question: decision.question.slice(0, 1200),
          reason: decision.reason.slice(0, 2000), options: decision.options.slice(0, 8).map(option => option.slice(0, 400)) },
      })), permissions: permissions.slice(0, 12), projectTasks: tasks.slice(0, 8).flatMap(id => {
        const task = projectTask?.(id);
        if (!task) return [];
        const { run, ...details } = task;
        return [{ ...details, status: run.status }];
      }), work: work.slice(0, 24), count: research.length + permissions.length + tasks.length + work.length,
        notificationsEnabled: !!device.push };
    }
    if (input.action === 'project-file') {
      const file = direct && typeof input.taskId === 'string' && typeof input.runId === 'string' &&
        typeof input.fileId === 'string' && mobileReview?.file(input.taskId, input.runId, input.fileId, device.workspace);
      if (!file) throw new PhoneError('无法读取此版本，请核对原主机和授权。');
      return file;
    }
    if (input.action === 'project-task' || input.action === 'project-task-accept' || input.action === 'project-task-continue') {
      const id = typeof input.taskId === 'string' && SESSION_ID.test(input.taskId) ? input.taskId : '';
      const version = input.action === 'project-task' ? input.runId : undefined;
      if (version !== undefined && (typeof version !== 'string' || !direct || !mobileReview)) {
        throw new PhoneError('此版本不可用。');
      }
      const task = id && (mobileReview ? mobileReview.task(id, direct ? device.workspace : undefined, version) : projectTask?.(id));
      if (!task) throw new PhoneError('找不到原项目任务，请确认手机连接的是这台主机。');
      if (input.action === 'project-task') return task;
      if (task.run.id !== input.runId) throw new PhoneError('这项任务已有新结果，请刷新后再处理。');
      if (input.action === 'project-task-accept') {
        if (task.run.status !== 'review') throw new PhoneError('只有待审查的结果可以验收。');
        await requestJson(`/api/tasks/${id}/runs/${task.run.id}/accept`, {});
      } else {
        if (!['failed', 'review'].includes(task.run.status)) throw new PhoneError('此任务当前无法接着处理。');
        const note = typeof input.note === 'string' ? input.note.trim() : '';
        if (note.length > 6000 || (!note && task.run.status === 'review')) throw new PhoneError('请输入有效的补充要求。');
        await requestJson(`/api/tasks/${id}/run`, { note, expectedRunId: task.run.id });
      }
      return mobileReview ? mobileReview.task(task.id, direct ? device.workspace : undefined) : projectTask?.(id);
    }
    if (input.action === 'push-settings') return { publicKey: push.publicKey(), enabled: !!device.push };
    if (input.action === 'push-subscription') {
      const subscription = input.subscription === null ? undefined : readPushSubscription(input.subscription);
      if (input.subscription !== null && !subscription) throw new PhoneError('当前浏览器的推送服务无法识别。');
      const next = new Map(devices);
      next.set(device.id, { ...devices.get(device.id)!, push: subscription });
      save(next);
      if (subscription) seenAttention.set(device.id, attentionKeys());
      else seenAttention.delete(device.id);
      return { enabled: !!subscription };
    }
    if (input.action === 'overview') {
      const active = await requestJson<{ researchSessionIds?: string[]; runs?: { sessionId: string }[] }>('/api/runs/active?research=1');
      const activeIds = new Set<string>([
        ...(active?.researchSessionIds ?? []), ...(active?.runs ?? []).map((run: { sessionId: string }) => run.sessionId),
      ]);
      const query = typeof input.query === 'string' ? input.query.trim().toLowerCase().slice(0, 180) : '';
      const names = new Map(chatAgents?.().map(agent => [agent.id, agent.name]));
      const offset = Number.isSafeInteger(input.offset) && Number(input.offset) > 0 ? Number(input.offset) : 0;
      const all = sessions().filter(row => !row.archived_at && (!query || [row.title, row.agent_id, names.get(row.agent_id ?? ''), sessionSummary(row).project?.name]
        .join(' ').toLowerCase().includes(query))).sort((a, b) => Number(activeIds.has(b.id)) - Number(activeIds.has(a.id)) ||
        Number(b.pinned === 1) - Number(a.pinned === 1) || b.updated_at.localeCompare(a.updated_at));
      return { phoneVersion: 2, canStartChat: !!chatAgents, total: all.length,
        attentionCount: attentionKeys().size, sessions: all.slice(offset, offset + 100)
        .map(row => ({ ...sessionSummary(row), running: activeIds.has(row.id) })) };
    }
    if (input.action === 'chat-agents') {
      const seen = new Set<string>();
      const spaces = sessions().flatMap(row => {
        if (row.archived_at || !row.cwd || seen.has(row.cwd)) return [];
        seen.add(row.cwd);
        return [{ sessionId: row.id, directoryId: createHash('sha256').update(row.cwd).digest('hex'), project: sessionSummary(row).project?.name, cwd: row.cwd }];
      }).slice(0, 100);
      return { agents: chatAgents?.() ?? [], spaces };
    }
    if (input.action === 'profile-avatar') {
      const identity = await readProfile();
      if (!identity?.file || input.attachmentId !== identity.file.info.id || typeof input.offset !== 'number') {
        throw new PhoneError('头像已改变或不可用。');
      }
      return readConnectAttachment(identity.file, input.offset);
    }
    if (input.action === 'new-chat' && chatAgents) {
      const { sessionId, agentId } = input;
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      if (typeof sessionId !== 'string' || !isUuid(sessionId) || typeof agentId !== 'string' || !text || text.length > 20_000) {
        throw new PhoneError('请选择 Agent，并输入 1 至 20,000 字。');
      }
      const accepted = () => {
        const created = session(sessionId);
        return created && !created.archived_at && created.kind === 'direct' && created.agent_id === agentId &&
          messages(sessionId).some(row => row.id === sessionId && row.role === 'user' && row.content === text)
          ? { session: sessionSummary(created) } : undefined;
      };
      const sent = accepted();
      if (sent) return sent;
      if (session(sessionId)) throw new PhoneError('此会话已存在，请在会话列表中打开。');
      if (!chatAgents().some(agent => agent.id === agentId)) throw new PhoneError('这个 Agent 暂不可用，请重新选择。');
      const source = typeof input.workspace === 'string' && input.workspace ? session(input.workspace) : undefined;
      const cwd = source?.cwd;
      if (input.workspace && (!cwd || createHash('sha256').update(cwd).digest('hex') !== input.directoryId || source?.archived_at || !sessions().some(item => item.id === source?.id) ||
          !lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory())) throw new PhoneError('该工作目录已不可用，请重新选择。');
      const model = input.model;
      if (model && !(await availableModels(agentId)).some(item => item.modelId === model)) throw new PhoneError('请选择当前助手支持的模型。');
      try {
        await requestJson('/api/chat', { sessionId, agentId, message: text, connectNewChat: true, phoneChoices: { cwd, model } });
      } catch (error) {
        const saved = accepted();
        if (saved) return saved;
        throw error;
      }
      const saved = accepted();
      if (!saved) throw new PhoneError('原主机尚未确认这条消息，请重试。');
      return saved;
    }
    const id = typeof input.sessionId === 'string' && SESSION_ID.test(input.sessionId) ? input.sessionId : '';
    const row = id ? session(id) : undefined;
    if (!row || row.archived_at) throw new PhoneError('找不到这条会话。');
    if (input.action === 'manage-session') {
      const endpoint = '/api/sessions/' + id;
      switch (input.operation) {
        case 'pin': {
          if (typeof input.pinned !== 'boolean') throw new PhoneError('置顶状态无效。');
          await requestJson(endpoint, { pinned: input.pinned }, 'PATCH');
          break;
        }
        case 'rename': {
          const title = typeof input.title === 'string' ? input.title.trim() : '';
          if (!title || title.length > 180) throw new PhoneError('请输入 1 至 180 字。');
          await requestJson(endpoint, { title }, 'PATCH');
          break;
        }
        case 'archive':
          return requestJson(endpoint + '/archive', { archived: true }, 'PATCH');
        case 'delete':
          return requestJson(endpoint, undefined, 'DELETE');
        default:
          throw new PhoneError('此会话操作不可用。');
      }
      const updated = session(id);
      if (!updated) throw new PhoneError('找不到这条会话。');
      return { session: sessionSummary(updated) };
    }
    if (input.action === 'attachment') {
      const { messageId, attachmentId, offset } = input;
      if (typeof messageId !== 'string' || !SESSION_ID.test(messageId) || typeof attachmentId !== 'string' ||
          !connectId.test(attachmentId) || typeof offset !== 'number') throw new PhoneError('附件请求无效。');
      const saved = message ? message(messageId) : messages(id).find(entry => entry.id === messageId);
      if (saved?.session_id !== id) throw new PhoneError('找不到这条消息的附件。');
      const file = connectMessageAttachments(saved, row, dataDirectory).find(entry => entry.info.id === attachmentId);
      if (!file) throw new PhoneError('附件已改变或不可用，请刷新会话后重试。');
      return readConnectAttachment(file, offset);
    }
    const researchPath = '/api/research/' + id;
    if (mobileReview && (input.action === 'answer-question' || input.action === 'review-failure' || input.action === 'retry-failure'
      || input.action === 'answer-attention' || input.action === 'answer-permission')) {
      await requestJson('/api/remote/review', {
        action: input.action, sessionId: id, id: input.id, text: input.text,
        decisionId: input.decisionId, requestId: input.requestId, optionId: input.optionId,
      });
      return { ok: true };
    }
    if (input.action === 'answer-attention') {
      const { decisionId, text } = input;
      const item = pendingItems().research.find(entry => entry.sessionId === id && entry.decision.id === decisionId);
      if (!item || ![item.taskId, item.decision.id].every(key => SESSION_ID.test(key)) ||
          typeof text !== 'string' || !text.trim() || text.trim().length > 1000) {
        throw new PhoneError('请填写有效答复，或刷新待处理事项。');
      }
      const task = item.chapterId ? '/book/' + item.chapterId : '/task/' + item.taskId;
      return requestJson(researchPath + task + '/decision/' + item.decision.id, { text: text.trim() });
    }
    if (input.action === 'answer-permission') {
      const item = pendingItems().permissions.find(entry => entry.sessionId === id && entry.requestId === input.requestId);
      const option = item?.options.find(entry => entry.id === input.optionId);
      if (!item || !option) throw new PhoneError('权限申请已结束，或不支持这个选项。');
      return requestJson('/api/permission-response', {
        requestId: item.requestId, optionId: option.id, behavior: option.kind === 'allow_once' ? 'allow' : 'deny',
      });
    }
    const activeRun = () => runHub.activeRuns().find(run => run.sessionId === id);
    if (input.action === 'control') {
      const run = activeRun();
      if (!run || run.runId !== input.runId || (input.operation !== 'pause' && input.operation !== 'stop') ||
          (input.operation === 'pause' && row.kind !== 'direct')) throw new PhoneError('本轮已变化，请刷新后再操作。');
      return requestJson('/api/runs/' + run.runId + '/' + input.operation, {});
    }
    if (input.action === 'session') {
      const history = messages(id);
      const before = typeof input.before === 'string' ? history.findIndex(message => message.id === input.before) : history.length;
      if (before === -1) throw new PhoneError('找不到更早的消息。');
      // Keep each encrypted frame bounded, even with long CJK research reports.
      const recent = [];
      let budget = 36_000;
      let frameBytes = 0;
      for (let i = before - 1; i >= 0 && recent.length < 20 && budget > 4_000; i--) {
        const { id, role, content, author_agent_id, created_at, duration_ms, tokens } = history[i];
        const slice = content.slice(0, Math.min(32_000, budget));
        const attachments = connectMessageAttachments(history[i], row, dataDirectory).map(file => file.info);
        const entry = { id, role, content: slice, truncated: slice.length !== content.length,
          agent: author_agent_id, at: created_at, durationMs: duration_ms, tokens,
          ...(attachments.length && { attachments }) };
        const bytes = () => Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
        if (!recent.length && bytes() > 205_000) {
          entry.content = slice.slice(0, 24_000);
          entry.truncated = true;
        }
        frameBytes += bytes();
        if (frameBytes > 205_000) break;
        budget -= entry.content.length;
        recent.push(entry);
      }
      const [research, identity] = await Promise.all([
        row.orchestration === 'research' ? requestJson<ResearchQueueState>(researchPath) : null,
        readProfile(),
      ]);
      return { phoneVersion: 2, receipts: true, runId: activeRun()?.runId, paused: !!row.paused_message_id, model: row.model,
        attentionCount: attentionKeys().size, session: { ...sessionSummary(row), cwd: row.cwd || null, running: research?.active || isRunning?.(id) },
        messages: recent.reverse(), hasEarlier: before > recent.length, userProfile: identity?.profile, canManage: !direct,
        research: research && { active: research.active, steering: research.steering, goal: research.task?.goal?.slice(0, 700),
          automaticSend: true, paused: research.paused, waitingForDecision: !!research.task?.decision,
          status: research.task?.status, pending: research.items?.length ?? 0, proposal: research.proposal },
      };
    }
    if (input.action === 'assignment-decision') {
      if (row.kind !== 'group' || row.orchestration !== 'research' || typeof input.proposalId !== 'string' ||
          !SESSION_ID.test(input.proposalId) || (input.decision !== 'accept' && input.decision !== 'dismiss')) {
        throw new PhoneError('此分工操作不可用。');
      }
      return requestJson(`${researchPath}/assignments/${input.proposalId}/${input.decision}`, {});
    }
    const messageId = typeof input.messageId === 'string' && isUuid(input.messageId) ? input.messageId : undefined;
    const existingReceipt = () => {
      if (!messageId) return;
      const known = receipts.get(messageId);
      if (known && (known.deviceId !== device.id || known.sessionId !== id)) {
        throw new PhoneError('这条消息不属于当前设备或会话。');
      }
      const stored = message?.(messageId);
      if (stored && (stored.session_id !== id || stored.role !== 'user')) throw new PhoneError('消息编号不可用。');
      return stored ? 'accepted' : known?.status;
    };
    if (input.action === 'message-receipt') {
      if (!messageId) throw new PhoneError('消息编号无效。');
      return { status: existingReceipt() ?? 'missing' };
    }
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text || text.length > 20_000) throw new PhoneError('请输入 1 至 20,000 字。');
    if (input.action === 'send') {
      const submit = async () => {
        if (input.mode === 'queue-direct') {
          if (row.kind !== 'direct' || !activeRun() || activeRun()?.runId !== input.runId || typeof input.messageId !== 'string' ||
              !isUuid(input.messageId) || input.batch) throw new PhoneError('本轮已结束，请确认后再发送。');
          await requestJson('/api/sessions/' + id + '/followups', { action: 'add', id: input.messageId, message: text });
          return { queued: true };
        }
        const { model, member } = input;
        if (member && (typeof member !== 'string' || !sessionSummary(row).members.includes(member) || row.orchestration === 'research'))
          throw new PhoneError('请重新选择群成员。');
        if (model && (!row.agent_id || !(await availableModels(row.agent_id)).some(item => item.modelId === model)))
          throw new PhoneError('请选择当前助手支持的模型。');
        if (input.batch && row.orchestration === 'research') throw new PhoneError('研究队列仅支持文字。');
        const send = () => uploads.submit(device.id, input.batch, text, message =>
          requestJson<{ queued?: boolean }>(row.kind === 'group' ? '/api/group-chat' : '/api/chat',
            { sessionId: id, clientMessageId: messageId, message, phoneChoices: { model, member } }));
        if (row.orchestration !== 'research' || input.mode !== 'auto') return send();
        const shouldQueue = async () => {
          const state = await requestJson<ResearchQueueState>(researchPath);
          return state.active || state.paused || state.items?.length || state.task?.decision || isRunning?.(id);
        };
        if (!await shouldQueue()) {
          try { return await send(); }
          catch (error) {
            // A busy response can race the status read. Only retry a rejected request.
            if (!(error instanceof HostRequestError) || error.status !== 409 || !await shouldQueue()) throw error;
          }
        }
        const result = await requestJson<{ queued?: boolean }>(researchPath + '/follow-up', { text, mode: 'queue' });
        return { accepted: true, queued: result?.queued ?? true };
      };
      if (input.messageId === undefined) return submit();
      if (!messageId) throw new PhoneError('消息编号无效。');
      const fingerprint = createHash('sha256').update(JSON.stringify([text, input.mode, input.model, input.member, input.batch])).digest('hex');
      const status = existingReceipt();
      if (status) {
        const known = receipts.get(messageId);
        if (known ? known.fingerprint !== fingerprint : message?.(messageId)?.content !== text || input.batch) {
          throw new PhoneError('这条消息的内容已变化，请先核对原记录。');
        }
        if (status === 'accepted' || status === 'queued') return { accepted: true, queued: status === 'queued' };
        throw new PhoneError('原主机尚未确认这条消息，请先核对回执。');
      }
      if (receipts.size >= 1024) {
        const oldest = [...receipts].find(([, receipt]) => receipt.status !== 'pending');
        if (!oldest) throw new PhoneError('等待确认的消息过多，请稍后再试。');
        receipts.delete(oldest[0]);
      }
      const receipt: PhoneReceipt = { deviceId: device.id, sessionId: id, fingerprint, status: 'pending' };
      receipts.set(messageId, receipt);
      try {
        const result = await submit();
        receipt.status = result?.queued ? 'queued' : 'accepted';
        return result;
      } catch (error) {
        if (error instanceof PhoneError && (!(error instanceof HostRequestError) || error.status < 500)) receipts.delete(messageId);
        else receipt.status = 'uncertain';
        throw error;
      }
    }
    if (input.action === 'follow-up' && row.orchestration === 'research' && ['queue', 'steer'].includes(String(input.mode))) {
      await requestJson(researchPath + '/follow-up', { text, mode: input.mode });
      return { accepted: true };
    }
    throw new PhoneError('此操作不可用。');
  }

  async function receive(link: Link, peerId: string, frame: ConnectFrame,
    current: () => boolean, send: (data: ConnectFrame) => void) {
    if (frame.type === 'hello' && typeof frame.identity === 'string' && connectId.test(frame.identity)) {
      if (link.peer) return;
      const id = frame.identity;
      const signingUp = invite?.id === id;
      const device = signingUp ? invite : devices.get(id);
      if (!device || device.expiresAt <= Date.now()) return;
      const context = connectContext(hostId, peerId, id);
      const key = await connectKey(device.secret);
      const hello = await openConnect(key, context + ':hello', frame.box) as { nonce?: string };
      if (!current() || typeof hello?.nonce !== 'string' || !connectId.test(hello.nonce)) return;
      const challenge = connectRandom();
      const sessionKey = await connectSessionKey(device.secret, hello.nonce, challenge);
      const box = await sealConnect(key, context + ':challenge', { nonce: hello.nonce, challenge });
      if (!current() || device.expiresAt <= Date.now() || (signingUp ? invite !== device : !devices.has(id))) return;
      link.peer = { context, key: sessionKey, sequence: 0, deviceId: id,
        invite: signingUp, challengeExpiresAt: Date.now() + 20_000 };
      send({ type: 'challenge', box });
      return;
    }
    const peer = link.peer;
    if (!peer || frame.type !== 'call' || frame.sequence !== peer.sequence + 1 ||
      (!peer.sequence && peer.challengeExpiresAt <= Date.now())) return;
    const sequence = frame.sequence;
    const input = await openConnect(peer.key, peer.context + ':call:' + sequence, frame.box) as Record<string, unknown>;
    if (!current() || (!peer.sequence && peer.challengeExpiresAt <= Date.now())) return;
    peer.sequence = sequence;
    const protect = (value: unknown) => sealConnect(peer.key, peer.context + ':result:' + sequence, value);
    let result: unknown;
    try {
      if (peer.invite) {
        const pending = invite;
        if (input.action !== 'pair' || !pending || pending.id !== peer.deviceId || pending.expiresAt <= Date.now()) {
          throw new PhoneError('配对码已失效。');
        }
        const pairedAt = Date.now();
        const device: StoredDevice = { id: connectRandom(), secret: connectRandom(32), name: '手机浏览器',
          pairedAt, expiresAt: pairedAt + DEVICE_MS };
        const box = await protect({ device: { id: device.id, secret: device.secret, expiresAt: device.expiresAt } });
        // No awaits between the final one-time invitation check, durable commit and send.
        // A cancelled, disconnected or losing scanner cannot register another device.
        if (!current() || invite !== pending || pending.expiresAt <= Date.now()) return;
        const next = new Map([...devices].filter(([, item]) => item.expiresAt > Date.now()));
        if (next.size >= 12) throw new PhoneError('设备已达上限，请在原主机移除一台。');
        next.set(device.id, device);
        save(next);
        lastPairing = { id: pending.id, deviceName: device.name };
        peer.deviceId = device.id;
        peer.invite = false;
        cancelInvite();
        send({ type: 'result', sequence, box });
        return;
      }
      const device = devices.get(peer.deviceId);
      if (!device || device.expiresAt <= Date.now()) return;
      result = await call(device, input, link.controller.signal);
    } catch (error) {
      const message = error instanceof PhoneError ? error.message : '';
      result = { error: message && message.length <= 360 && !/bearer\s|(?:key|secret|token)=|[a-f0-9]{64}/i.test(message)
        ? message : '原主机暂时无法处理请求。' };
    }
    const authorized = () => current() && (peer.invite
      ? invite?.id === peer.deviceId && invite.expiresAt > Date.now()
      : (devices.get(peer.deviceId)?.expiresAt ?? 0) > Date.now());
    if (!authorized()) return;
    const box = await protect(result);
    if (authorized()) send({ type: 'result', sequence, box });
  }

  function dispatch(id: string, data: string | undefined, reply: (message: string) => void, live: () => boolean) {
    if (!live()) return;
    // Disconnect must invalidate queued work immediately, never wait behind a slow call.
    if (data === undefined) return disconnect(id);
    let frame: ConnectFrame;
    try { frame = JSON.parse(data); } catch { return; }
    if (!frame || typeof frame !== 'object') return;
    if (!links.has(id)) {
      if (frame.type !== 'hello' || links.size >= 12) return;
      links.set(id, { controller: new AbortController(), queue: Promise.resolve(), waiting: 0 });
    }
    const link = links.get(id)!;
    if (link.waiting >= 8) return disconnect(id);
    const current = () => !stopped && live() && links.get(id) === link;
    link.waiting++;
    link.queue = link.queue.then(async () => {
      if (!current()) return;
      await receive(link, id, frame, current, message => {
        if (current()) reply(JSON.stringify(message));
      });
    }).catch(() => {
      if (current()) disconnect(id);
    }).finally(() => {
      link.waiting--;
      if (current() && !link.peer) disconnect(id);
    });
  }

  function connect() {
    if (stopped || socket) return;
    const url = new URL('/socket/' + hostId, origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const connection = new WebSocket(url, { headers: { Authorization: 'Bearer ' + hostKey } });
    socket = connection;
    const live = () => !stopped && socket === connection;
    const lost = () => {
      if (!live()) return;
      clearTimeout(opening);
      socket = undefined;
      for (const id of links.keys()) disconnect(id);
      retry = setTimeout(connect, delay).unref();
      delay = Math.min(30_000, delay * 2);
      if (connection.readyState < WebSocket.CLOSING) connection.close();
    };
    opening = setTimeout(lost, 18_000).unref();
    connection.addEventListener('open', () => {
      if (!live()) return;
      clearTimeout(opening);
      delay = 1000;
    });
    connection.addEventListener('message', event => {
      if (typeof event.data !== 'string' || event.data.length > 512_000 || !live()) return;
      try {
        const envelope = JSON.parse(event.data) as { peer: string; data?: string; closed?: boolean };
        if (typeof envelope.peer !== 'string' || !connectId.test(envelope.peer)) return;
        if (envelope.closed || typeof envelope.data === 'string') {
          dispatch(envelope.peer, envelope.closed ? undefined : envelope.data, data => {
            if (live() && online()) connection.send(JSON.stringify({ peer: envelope.peer, data }));
          }, live);
        }
      } catch { /* Untrusted transport frame. */ }
    });
    connection.addEventListener('close', lost);
    connection.addEventListener('error', lost);
  }

  async function startOnce() {
    const opened = await openBridge();
    if (stopped) { opened.close(); return; }
    bridge = opened;
    const config = clabTunnelConfig(dataDirectory);
    if (config) {
      const active = await startClabTunnel({
        config, assetsDirectory, origin, hostId,
        receive: (peer, data, reply) => dispatch(peer, data, reply, () => !stopped),
        disconnect,
      });
      if (stopped) { active.stop(); return; }
      tunnel = active;
    } else connect();
    scheduleExpiry();
    void notifyPending().catch(() => {});
    notificationTimer = setInterval(() => void notifyPending().catch(() => {}), 1500).unref();
  }

  return {
    phone: {
      assets: assetsDirectory,
      revoke(id: string) { uploads.discard(id); void directBridge?.then(b => b.revoke?.(id)).catch(() => {}); },
      async request(device: RemoteChatDevice, input: Record<string, unknown>, signal: AbortSignal) {
        try {
          directBridge ??= openBridge().catch(error => { directBridge = undefined; throw error; });
          return await call(device, input, signal, await directBridge);
        } catch (err) {
          return { error: err instanceof PhoneError ? err.message : '原主机暂时无法处理请求。' };
        }
      },
    },
    start() {
      if (!configured || stopped) return Promise.resolve();
      if (starting) return starting;
      if (bridge) return Promise.resolve();
      starting = startOnce().catch(() => {
        bridge?.close();
        bridge = undefined;
        throw new Error('无法启动手机连接，请检查本机连接配置。');
      }).finally(() => { starting = undefined; });
      return starting;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      uploads.clear();
      void directBridge?.then(b => b.close()).catch(() => {});
      clearTimeout(opening);
      clearTimeout(expiry);
      clearTimeout(retry);
      clearInterval(notificationTimer);
      invite = undefined;
      for (const id of links.keys()) disconnect(id);
      socket?.close();
      socket = undefined;
      tunnel?.stop();
      bridge?.close();
      bridge = undefined;
    },
  };
}
