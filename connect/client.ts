import { agentName, avatar, icon, markdown, userAvatar } from './presentation.js';
import { v4 as uuidv4 } from 'uuid';
import { TabRecovery, type PendingSend, type NewChatDraft } from './recovery.js';
import {
  CONNECT_ATTACHMENT_CHUNK_BYTES, CONNECT_ATTACHMENT_MAX_BYTES, type ConnectAttachment,
} from '../shared/connect-attachments.js';
import { splitChatAttachments } from '../shared/pasted-image.js';
import type { AssignmentDecision, ResearchAssignmentProposal } from '../shared/research-assignment-proposal.js';
import { mobileChangeLabel, mobileWorkLabel, mobileTaskLabel, type MobileInbox, type MobileTask } from '../shared/mobile-review.js';
import type { DeliveryChange, DeliveryFile } from '../shared/mobile-review.js';
import { deliveryPreviewUrl } from '../shared/delivery-preview.js';
import {
  connectContext, connectId, connectKey, connectRandom, connectSecret, connectSessionKey, openConnect, sealConnect,
  type ConnectDeviceKey, type ConnectFrame, type ConnectUserProfile,
} from '../shared/connect-wire.js';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const url = new URL(location.href);
const direct = document.documentElement.dataset.direct === 'true';
const directPath = location.pathname.match(/^\/remote\/chat\/([\w-]+)$/)?.[1];
let initialThread = direct ? directPath : undefined;
if (direct && url.hash.includes('pair=')) {
  url.searchParams.delete('phone');
  location.replace(url);
}
const taskFromLink = url.searchParams.get('task');
function takeInvitation() {
  if (!url.hash) return;
  const fragment = new URLSearchParams(url.hash.slice(1));
  url.hash = '';
  history.replaceState(null, '', url);
  const id = fragment.get('pair') ?? '';
  const secret = fragment.get('key') ?? '';
  if (connectId.test(id) && connectSecret.test(secret)) return { id, secret };
}
let invitation = direct ? undefined : takeInvitation();
function readSetting(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

const host = url.searchParams.get('host') ?? (invitation ? '' : readSetting('clab-connect-host')) ?? '';
const storageKey = 'clab-connect-device-' + host;
type PhoneDevice = ConnectDeviceKey & { expiresAt?: number };
let temporaryDevice: PhoneDevice | undefined;

function savedDevice(key = storageKey) {
  try {
    const device = (key === storageKey && temporaryDevice) || JSON.parse(readSetting(key) ?? 'null') as PhoneDevice | null;
    if (!device || !connectId.test(device.id) || !connectSecret.test(device.secret)) return;
    if (device.expiresAt !== undefined && (!Number.isSafeInteger(device.expiresAt) || device.expiresAt <= Date.now())) {
      if (temporaryDevice === device) temporaryDevice = undefined;
      else localStorage.removeItem(key);
      return;
    }
    return device;
  } catch { /* A new scan is needed. */ }
}

class ConnectTimeout extends Error {}
class HostRejection extends Error {}

class Channel {
  readonly socket: WebSocket;
  private readonly context: string;
  private key?: CryptoKey;
  private sequence = 0;
  private pending = Promise.resolve<unknown>(null);

  constructor(private readonly device: ConnectDeviceKey) {
    const peer = connectRandom();
    const socketUrl = new URL('/socket/' + host + '/' + peer, location.origin);
    socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    this.context = connectContext(host, peer, device.id);
    this.socket = new WebSocket(socketUrl);
  }

  private checkOpen() {
    if (channel !== this || this.socket.readyState !== WebSocket.OPEN) throw new Error('连接已断开，请重试。');
  }

  private exchange(frame: ConnectFrame) {
    this.checkOpen();
    return new Promise<ConnectFrame>((resolve, reject) => {
      const controller = new AbortController();
      const options = { signal: controller.signal, once: true };
      const clean = () => { controller.abort(); clearTimeout(timeout); };
      const fail = () => { clean(); reject(new Error('原主机暂时不可达，请确认电脑上的 Clab 仍在运行。')); };
      const timeout = setTimeout(() => {
        clean();
        this.socket.close();
        reject(new ConnectTimeout('等待原主机回复超时。'));
      }, 12_000);
      this.socket.addEventListener('close', fail, options);
      this.socket.addEventListener('error', fail, options);
      this.socket.addEventListener('message', event => {
        clean();
        try { resolve(JSON.parse(event.data)); } catch { this.socket.close(); reject(new Error('连接已中断，请重试。')); }
      }, options);
      try { this.socket.send(JSON.stringify(frame)); } catch { fail(); this.socket.close(); }
    });
  }

  async open() {
    await new Promise<void>((resolve, reject) => {
      const controller = new AbortController();
      const options = { signal: controller.signal, once: true };
      const clean = () => { clearTimeout(timeout); controller.abort(); };
      const fail = () => { clean(); reject(new Error('原主机暂时不可达，请确认电脑上的 Clab 仍在运行。')); };
      const timeout = setTimeout(() => {
        clean();
        reject(new ConnectTimeout('连接原主机超时。'));
      }, 10_000);
      this.socket.addEventListener('open', () => { clean(); resolve(); }, options);
      this.socket.addEventListener('close', fail, options);
      this.socket.addEventListener('error', fail, options);
    });
    const key = await connectKey(this.device.secret);
    const nonce = connectRandom();
    const box = await sealConnect(key, this.context + ':hello', { nonce });
    const frame = await this.exchange({ type: 'hello', identity: this.device.id, box });
    if (frame.type !== 'challenge') throw new Error('连接握手失败。');
    const challenge = await openConnect(key, this.context + ':challenge', frame.box) as { nonce: string; challenge: string };
    if (challenge.nonce !== nonce || !connectId.test(challenge.challenge)) throw new Error('连接握手失败。');
    this.key = await connectSessionKey(this.device.secret, nonce, challenge.challenge);
    this.checkOpen();
  }

  call<T>(input: object): Promise<T> {
    const result = this.pending.then(async () => {
      this.checkOpen();
      if (!this.key) throw new Error('连接尚未完成，请重试。');
      const sequence = ++this.sequence;
      const box = await sealConnect(this.key, this.context + ':call:' + sequence, input);
      const frame = await this.exchange({ type: 'call', sequence, box });
      if (frame.type !== 'result' || frame.sequence !== sequence) {
        this.socket.close();
        throw new Error('会话已断开，请重试。');
      }
      const response = await openConnect(this.key, this.context + ':result:' + sequence, frame.box) as T & { error?: string };
      this.checkOpen();
      if (response.error) throw new HostRejection(response.error);
      return response;
    });
    this.pending = result.catch(() => null);
    return result;
  }
}


class DirectChannel {
  readonly socket = { close: () => {
    if (channel !== this) return;
    channel = undefined;
    connectionState(false, '连接断开，正在重连…');
    reconnectLater();
  } };
  async call<T>(input: object): Promise<T> {
    const r = await fetch('/api/remote/phone', { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, deviceId: recovery?.deviceId }),
      signal: AbortSignal.timeout(18000) });
    if (r.status === 401 || r.status === 403) {
      if (channel === this) { recovery?.clear(); location.replace('/remote'); }
      throw new Error('请重新配对。');
    }
    if (!r.ok) throw new Error('连接中断，请检查原主机。');
    const data = await r.json();
    if (channel !== this) throw new Error('连接已断开。');
    if (data.error) throw new HostRejection(data.error);
    return data;
  }
}

type Session = {
  id: string; title: string; running?: boolean; pinned?: boolean; research: boolean; kind?: string;
  project?: { id: string; name: string }; agentId?: string | null; members?: string[]; updatedAt?: string;
};
type Message = {
  id: string; role: string; content: string; agent?: string; at?: string; truncated: boolean;
  durationMs?: number | null; tokens?: number | null;
  attachments?: ConnectAttachment[];
};
type Overview = { sessions: Session[]; attentionCount?: number; canStartChat?: boolean; phoneVersion?: number; total?: number };
type Thread = {
  runId?: string; phoneVersion?: number; receipts?: boolean; model?: string; paused?: boolean;
  session: Session & { cwd?: string | null }; messages: Message[]; hasEarlier: boolean;
  attentionCount?: number;
  userProfile?: ConnectUserProfile;
  canManage?: boolean;
  research?: { goal?: string; active: boolean; steering: boolean; status?: string; pending: number;
    automaticSend?: boolean; paused?: boolean; waitingForDecision?: boolean; proposal?: ResearchAssignmentProposal | null };
};
type NoticeRecord = { key:string; title:string; at:number; ignored:boolean };
type Attention = MobileInbox & { notificationsEnabled?: boolean; history?: NoticeRecord[] };
type Grouping = 'project' | 'date' | 'status';
type Hub = 'conversations' | 'attention' | 'tasks' | 'profile';
let tab: Hub = 'conversations';
let hubRequest = 0;
let phoneVersion = 1;
let searchTimer: ReturnType<typeof setTimeout>;
let totalSessions = 0;
let lastLoadedQuery = '';
let recovery: TabRecovery | undefined;
let checking: string | undefined;
const files = new Map<string, File[]>();
let member = '', chosenModel = '';
type Transport = Channel | DirectChannel;

const scroller = $('scroll');
const home = $('home');
const wide = window.matchMedia('(min-width: 840px)');
let viewMode: 'welcome' | 'home' | 'thread' = 'welcome';
const composer = $<HTMLFormElement>('composer');
const text = $<HTMLTextAreaElement>('text');
const send = $<HTMLButtonElement>('send');
const search = $<HTMLInputElement>('search');
const sheet = $<HTMLDialogElement>('sheet');
const groupNames = { project: '按项目', date: '按日期', status: '按状态' };
const groupSetting = readSetting('clab-connect-grouping');
let grouping: Grouping = groupSetting === 'date' || groupSetting === 'status' ? groupSetting : 'project';
let channel: Transport | undefined;
let selected: Session | undefined;
let current: Thread | undefined;
let sessions: Session[] = [];
let messages: Message[] = [];
let messageStamp = '';
let displayedProposal: string | undefined;
let listStamp = '';
let hasEarlier = false;
let loadingEarlier = false;
let loadedEarlier = false;
let previousScroll = 0;
let activeOnly = false;
let connected = false;
let reconnecting = false;
let refreshing: Transport | undefined;
let submitting = false;
let managingSession = false;
let retry: ReturnType<typeof setTimeout> | undefined;
let backoff = 1500;
let expires: ReturnType<typeof setTimeout> | undefined;
let openAttentionOnConnect = url.searchParams.get('attention') === '1';
let taskRequest = 0;
let inlineMedia = new AbortController();
let attachmentPreview: AbortController | undefined;
let connectedProfile: ConnectUserProfile | undefined;
let profileAvatarUrl: string | undefined;
let profileAvatarLoad: AbortController | undefined;
let inlineMediaBytes = 0;
const inlineImages = new Map<string, Promise<string>>();
const inlineLoads = new WeakMap<Element, () => void>();
const inlineObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    inlineObserver.unobserve(entry.target);
    inlineLoads.get(entry.target)?.();
  }
}, { root: scroller, rootMargin: '150px 0px' });
const expandedGroups = new Set<string>();
const collapsedGroups = new Set<string>();

document.querySelectorAll<HTMLElement>('[data-icon]').forEach(node => node.append(icon(node.dataset.icon ?? '')));

document.querySelectorAll<HTMLElement>('button[aria-label]').forEach(button => { button.title = button.getAttribute('aria-label')!; });
const errorText = (error: unknown) => error instanceof Error ? error.message : '暂时无法连接，请重试。';
function el<K extends keyof HTMLElementTagNameMap>(tag: K, value: string, className?: string) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}

function connectionState(online: boolean, detail = '') {
  connected = online;
  updateThreadMenu();
  $<HTMLButtonElement>('new-chat').disabled = !online;
  $('host-dot').classList.toggle('offline', !online);
  $('host-text').textContent = online ? '原主机在线' : '正在连接原主机';
  $('connection-banner').hidden = online || !detail || viewMode === 'welcome';
  $<HTMLButtonElement>('start-chat').disabled = !online;
  $('connection-banner').textContent = detail;
  updateComposer();
}

function date(value?: string) {
  const parsed = value ? new Date(value) : undefined;
  return parsed && Number.isFinite(parsed.valueOf()) ? parsed : undefined;
}

function shortDate(value?: string) {
  const parsed = date(value);
  if (!parsed) return '';
  if (parsed.toDateString() === new Date().toDateString()) {
    return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(parsed);
  }
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(parsed);
}

function dayLabel(value?: string) {
  const parsed = date(value);
  if (!parsed) return '较早';
  const now = new Date();
  if (parsed.toDateString() === now.toDateString()) return '今天';
  now.setDate(now.getDate() - 1);
  return parsed.toDateString() === now.toDateString() ? '昨天' :
    new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' }).format(parsed);
}

function sessionRow(session: Session, groupedByProject = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'row';
  if (session.id === selected?.id) button.setAttribute('aria-current', 'true');
  const main = el('span', '', 'row-main');
  main.append(el('span', session.title || '未命名会话', 'row-title'));
  const names = session.research ? '研究群' : session.kind === 'group' ? '群聊' : agentName(session.agentId);
  const context = !groupedByProject && session.project?.name ? [names, session.project.name].join(' · ') : names;
  const draft = recovery?.drafts.get(session.id);
  const meta = el('span', '', 'row-context');
  if (draft && selected?.id !== session.id) meta.append(el('span', draft.pending ? '回执待核对' : '草稿', 'draft-flag'), ' · ');
  meta.append(context);
  main.append(meta);
  const right = el('span', '', 'row-side');
  if (session.running) right.append(el('span', '运行中', 'running'));
  else if (session.updatedAt) right.append(el('time', shortDate(session.updatedAt)));
  button.append(avatar(session.agentId, session.members, session.kind === 'group'), main, right);
  button.addEventListener('click', () => openThread(session));
  return button;
}

function renderList() {
  const query = search.value.trim().toLowerCase();
  $('filter').hidden = activeOnly;
  $('active-sessions').setAttribute('aria-pressed', String(activeOnly));
  $('all-sessions').setAttribute('aria-pressed', String(!activeOnly));
  $('filter-label').textContent = groupNames[grouping];
  const stamp = JSON.stringify([sessions, totalSessions, query, grouping, activeOnly, [...expandedGroups], selected?.id]);
  if (stamp === listStamp) return;
  listStamp = stamp;
  const group = new Map<string, { label: string; icon: string; sessions: Session[] }>();
  for (const session of sessions) {
    if (activeOnly && !session.running) continue;
    if (query && ![session.title, session.project?.name, agentName(session.agentId)].join(' ').toLowerCase().includes(query)) continue;
    let key: string;
    let label: string;
    let graphic: string;
    if (session.running) {
      [key, label, graphic] = ['running', '正在执行', 'activity'];
    } else if (session.pinned) {
      [key, label, graphic] = ['pinned', '置顶', 'pin'];
    } else if (grouping === 'date') {
      label = dayLabel(session.updatedAt);
      [key, graphic] = ['date:' + label, 'calendar'];
    } else if (grouping === 'status') {
      [key, label, graphic] = ['idle', '未运行', 'chat'];
    } else {
      [key, label, graphic] = ['project:' + (session.project?.id ?? ''), session.project?.name || '未归入项目', 'folder'];
    }
    const bucket = group.get(key) ?? { label, icon: graphic, sessions: [] };
    bucket.sessions.push(session);
    group.set(key, bucket);
  }
  const list = $('list');
  const rank = (key: string) => key === 'running' ? 0 : key === 'pinned' ? 1 : 2;
  const groups = [...group].sort(([a], [b]) => rank(a) - rank(b));
  list.replaceChildren(...groups.map(([key, item]) => {
    const section = el('section', '', 'session-group' + (key === 'running' ? ' active' : ''));
    const heading = el('h2', '', 'project-heading');
    const rows = el('div', '', 'group-rows');
    const toggle = el('button', '', 'group-toggle');
    toggle.type = 'button';
    const count = el('span', String(item.sessions.length), 'group-count');
    count.setAttribute('aria-hidden', 'true');
    toggle.append(icon(item.icon), el('span', item.label, 'group-name'), count, icon('chevron'));
    heading.append(toggle);
    const contents = el('div', '', 'group-contents');
    contents.append(rows);
    // Search and active-only results should not be hidden by a previous collapse.
    contents.hidden = !query && !activeOnly && collapsedGroups.has(key);
    toggle.setAttribute('aria-expanded', String(!contents.hidden));
    toggle.addEventListener('click', () => {
      contents.hidden = !contents.hidden;
      toggle.setAttribute('aria-expanded', String(!contents.hidden));
      if (query || activeOnly) return;
      if (contents.hidden) collapsedGroups.add(key);
      else collapsedGroups.delete(key);
    });
    const visible = query || expandedGroups.has(key) ? item.sessions : item.sessions.slice(0, 7);
    rows.append(...visible.map(session => sessionRow(session, key.startsWith('project:'))));
    section.append(heading, contents);
    if (visible.length < item.sessions.length) {
      const more = el('button', '查看更多（' + (item.sessions.length - visible.length) + '）', 'more-rows');
      more.addEventListener('click', () => { expandedGroups.add(key); renderList(); });
      contents.append(more);
    }
    return section;
  }));
  if (!activeOnly && sessions.length < totalSessions) {
    const more = el('button', '加载更多会话');
    more.id = 'load-more';
    more.onclick = async () => {
      more.disabled = true;
      try {
        const result = await channel!.call<Overview>({ action: 'overview', query, offset: sessions.length });
        if (search.value.trim().toLowerCase() !== query) return;
        const seen = new Set(sessions.map(row => row.id));
        sessions.push(...result.sessions.filter(row => !seen.has(row.id)));
        totalSessions = result.total ?? sessions.length;
        renderList();
      } catch { more.textContent = '加载失败，点击重试'; }
      finally { more.disabled = false; }
    };
    list.append(more);
  }
  if (!groups.length) list.append(el('p', query ? '没有找到匹配的会话。' :
    activeOnly ? '当前没有正在执行的任务。' : '原主机上暂无会话。', 'empty'));
}

function showView(view: 'home' | 'thread' | 'welcome') {
  viewMode = view;
  const split = wide.matches && view !== 'welcome';
  const listing = view === 'home' && tab === 'conversations';
  const app = document.querySelector('.app')!;
  app.classList.toggle('split', split);
  app.classList.toggle('in-thread', view === 'thread');
  if (view !== 'thread') setThreadMenu(false);
  $('home-bar').hidden = !split && view === 'thread';
  $('host').hidden = !split && view !== 'home';
  $('dock').hidden = !split && view !== 'home';
  $('dock').setAttribute('aria-label', split ? '网页工作区' : '手机工作区');
  $('desk').hidden = view !== 'home' || tab === 'conversations';
  $('home-actions').hidden = !split && !listing;
  $('thread-bar').hidden = view !== 'thread';
  $('full-mode').hidden = !split || !direct;
  $('composer-dock').hidden = view !== 'thread';
  home.hidden = !split && !listing;
  $('start').hidden = !split || !listing;
  scroller.hidden = !split && listing;
  $('thread').hidden = view !== 'thread';
  $('welcome').hidden = view !== 'welcome';
}

wide.addEventListener('change', () => {
  showView(viewMode);
  if (selected) {
    resizeInput();
    if (wide.matches) void refresh();
  }
});

function openThread(session: Session) {
  if (selected?.id === session.id) return;
  clearInlineMedia();
  if (wide.matches) setTab('conversations');
  selected = session;
  current = undefined;
  setThreadMenu(false);
  updateThreadMenu();
  messages = [];
  hasEarlier = loadedEarlier = false;
  messageStamp = '';
  member = chosenModel = '';
  const draft = recovery?.drafts.get(session.id);
  text.value = draft?.text ?? '';
  if (recovery) {
    recovery.sessionId = session.id;
    recovery.taskId = undefined;
    recovery.save();
  }
  renderFiles();
  if (direct) history.replaceState(null, '', '/remote/chat/' + encodeURIComponent(session.id) + '?phone=1');
  setFeedback(draft?.pending ? '正在核对上次发送的回执…' : draft ? '已恢复本会话的草稿。' : '');
  $('title').textContent = session.title || '未命名会话';
  $('context').textContent = session.project?.name || (session.research ? '研究群' : '原主机');
  ($('thread-location') as HTMLButtonElement).disabled = true;
  $('messages').replaceChildren(el('p', '正在打开会话…', 'empty'));
  $('earlier').hidden = $('run-state').hidden = $('latest').hidden = true;
  showView('thread');
  if (wide.matches) renderList();
  resizeInput();
  scroller.scrollTop = 0;
  updateComposer();
  void refresh();
}

function backToList() {
  void switchTab(tab);
}

function leaveThread() {
  clearInlineMedia();
  if (recovery) { recovery.sessionId = undefined; recovery.save(); }
  listStamp = '';
  selected = current = undefined;
  if (direct) history.replaceState(null, '', '/remote?phone=1');
  if (wide.matches) renderList();
}

function setFeedback(value: string) {
  $('feedback').textContent = value;
  $('feedback').hidden = !value;
}

type AttachmentRequest = { action: 'attachment'; sessionId: string; messageId: string } | { action: 'profile-avatar' };

async function loadAttachment(request: AttachmentRequest, file: ConnectAttachment,
  signal: AbortSignal, progress?: (done: number) => void) {
  const connection = channel;
  if (!connection) throw new Error('原主机暂时未连接。');
  if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > CONNECT_ATTACHMENT_MAX_BYTES) {
    throw new Error('该文件超过 64 MiB，请在原主机打开或下载。');
  }
  const chunks: ArrayBuffer[] = [];
  for (let offset = 0; offset < file.bytes;) {
    signal.throwIfAborted();
    const response = await connection.call<{ data: string }>({
      ...request, attachmentId: file.id, offset,
    });
    signal.throwIfAborted();
    const decoded = atob(response.data);
    if (decoded.length !== Math.min(CONNECT_ATTACHMENT_CHUNK_BYTES, file.bytes - offset)) {
      throw new Error('文件传输不完整，请重新打开。');
    }
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
    chunks.push(bytes.buffer);
    offset += bytes.length;
    progress?.(offset);
  }
  signal.throwIfAborted();
  return new Blob(chunks, { type: file.mime });
}

function updateUserProfile(profile?: ConnectUserProfile) {
  if (!profile) return;
  if (profile.image?.id !== connectedProfile?.image?.id) {
    profileAvatarLoad?.abort();
    profileAvatarLoad = undefined;
    if (profileAvatarUrl) URL.revokeObjectURL(profileAvatarUrl);
    profileAvatarUrl = undefined;
  }
  connectedProfile = profile;
  if (!profile.image || profileAvatarUrl || profileAvatarLoad) return;
  const controller = new AbortController();
  profileAvatarLoad = controller;
  void loadAttachment({ action: 'profile-avatar' }, profile.image, controller.signal)
    .then(blob => {
      if (controller.signal.aborted) return;
      profileAvatarUrl = URL.createObjectURL(blob);
      if (selected && current) renderMessages(!nearBottom());
    })
    .catch(() => { /* The fallback avatar remains visible and the next refresh retries. */ })
    .finally(() => { if (profileAvatarLoad === controller) profileAvatarLoad = undefined; });
}

function clearInlineMedia() {
  inlineObserver.disconnect();
  inlineMedia.abort();
  for (const pending of inlineImages.values()) void pending.then(url => URL.revokeObjectURL(url), () => {});
  inlineImages.clear();
  inlineMediaBytes = 0;
  inlineMedia = new AbortController();
}

function attachmentCards(message: Message, sessionId: string) {
  const files = el('div', '', 'chat-attachments');
  for (const file of message.attachments ?? []) {
    const button = el('button', '', 'chat-attachment');
    button.type = 'button';
    button.setAttribute('aria-label', '打开 ' + file.name);
    button.setAttribute('aria-haspopup', 'dialog');
    button.addEventListener('click', () => void openChatAttachment(sessionId, message.id, file));
    button.append(el('span', file.name, 'chat-attachment-name'));
    files.append(button);
    if (file.preview !== 'image' || file.bytes > 12 * 1024 * 1024) continue;
    inlineLoads.set(button, () => {
      let pending = inlineImages.get(file.id);
      if (!pending) {
        if (inlineMediaBytes + file.bytes > 24 * 1024 * 1024) return;
        const signal = inlineMedia.signal;
        inlineMediaBytes += file.bytes;
        pending = loadAttachment({ action: 'attachment', sessionId, messageId: message.id }, file, signal)
          .then(blob => URL.createObjectURL(blob));
        inlineImages.set(file.id, pending);
        void pending.catch(() => {
          if (inlineImages.get(file.id) === pending) {
            inlineImages.delete(file.id);
            inlineMediaBytes -= file.bytes;
          }
        });
      }
      void pending.then(source => {
        if (!button.isConnected) return;
        const image = new Image();
        image.alt = '';
        image.decoding = 'async';
        image.addEventListener('error', () => image.remove(), { once: true });
        image.src = source;
        button.prepend(image);
      }, () => {});
    });
    inlineObserver.observe(button);
  }
  return files;
}

async function openChatAttachment(sessionId: string, messageId: string, file: ConnectAttachment) {
  const body = el('div', '', 'attachment-preview');
  const status = el('p', '正在从原主机读取…', 'sheet-note');
  status.setAttribute('role', 'status');
  showSheet(file.name, status, body);
  const controller = new AbortController();
  attachmentPreview = controller;
  const signal = controller.signal;
  try {
    const inline = await inlineImages.get(file.id)?.catch(() => undefined);
    const blob = inline ? undefined : await loadAttachment({ action: 'attachment', sessionId, messageId }, file, signal, done => {
      status.textContent = '正在从原主机读取　' + Math.floor(done / file.bytes * 100) + '%';
    });
    signal.throwIfAborted();
    const source = inline ?? URL.createObjectURL(blob!);
    if (!inline) signal.addEventListener('abort', () => URL.revokeObjectURL(source), { once: true });
    const actions = el('div', '', 'attachment-actions');
    const download = el('a', '下载', 'attachment-action');
    download.href = source;
    download.download = file.name;
    actions.append(download);
    status.hidden = true;

    if (file.preview === 'image') {
      const image = new Image();
      image.src = source;
      image.alt = file.name;
      body.append(image);
    } else if (file.preview === 'video' || file.preview === 'audio') {
      const player = document.createElement(file.preview);
      player.src = source;
      player.controls = true;
      player.preload = 'metadata';
      if (player instanceof HTMLVideoElement) player.playsInline = true;
      player.addEventListener('error', () => {
        if (!signal.aborted) { status.hidden = false; status.textContent = '此浏览器无法播放，可下载文件。'; }
      });
      body.append(player);
    } else if (file.preview === 'pdf') {
      const open = el('a', '打开 PDF', 'attachment-action');
      open.href = source;
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      actions.prepend(open);
    } else if (file.preview === 'text' && blob && file.bytes <= 256 * 1024) {
      const content = await blob.text();
      signal.throwIfAborted();
      body.append(el('pre', content));
    }
    body.append(actions);
  } catch (error) {
    if (signal.aborted) return;
    status.textContent = errorText(error);
    const retry = el('button', '重试', 'attachment-action');
    retry.type = 'button';
    retry.addEventListener('click', () => void openChatAttachment(sessionId, messageId, file));
    if (file.bytes <= CONNECT_ATTACHMENT_MAX_BYTES) body.append(retry);
  }
}

function chatMessage(message: Message) {
  const user = message.role === 'user';
  const article = el('article', '', 'message' + (user ? ' user' : ''));
  article.dataset.messageId = message.id;
  const sessionId = selected?.id;
  const files = sessionId && message.attachments?.length ? attachmentCards(message, sessionId) : undefined;
  if (user) {
    const nickname = connectedProfile?.nickname;
    article.setAttribute('aria-label', nickname || '我的消息');
    const content = el('div', '', 'message-user-content');
    if (nickname) content.append(el('div', nickname, 'message-user-name'));
    const text = files ? splitChatAttachments(message.content)?.text ?? message.content : message.content;
    const bubble = el('div', text, 'message-user-bubble');
    if (files) bubble.append(files);
    content.append(bubble);
    article.append(content, userAvatar(connectedProfile?.avatar, profileAvatarUrl));
    return article;
  }
  const heading = el('div', '', 'message-head');
  heading.append(avatar(message.agent), el('span', agentName(message.agent)));
  const rich = el('div', '', 'message-body');
  rich.append(markdown(message.content, message.attachments, file => {
    if (sessionId) void openChatAttachment(sessionId, message.id, file);
  }));
  if (!rich.textContent?.trim() && message.content && !files) rich.textContent = message.content;
  const footer = el('div', '', 'message-footer');
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'copy-button';
  copy.setAttribute('aria-label', '复制回复');
  copy.append(icon('copy'));
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      copy.replaceChildren(icon('check'));
      copy.setAttribute('aria-label', '已复制');
      setTimeout(() => {
        copy.replaceChildren(icon('copy'));
        copy.setAttribute('aria-label', '复制回复');
      }, 1600);
    } catch { setFeedback('无法复制。可长按正文选中文字。'); }
  });
  const metrics = [];
  if (typeof message.durationMs === 'number') metrics.push((message.durationMs / 1000).toFixed(1) + ' 秒');
  if (typeof message.tokens === 'number') metrics.push(message.tokens.toLocaleString() + ' Token');
  footer.append(copy);
  if (metrics.length) footer.append(el('span', metrics.join('，')));
  if (message.truncated) footer.append(el('span', '部分内容已省略，可在原主机查看全文。'));
  article.append(heading, rich);
  if (files) article.append(files);
  article.append(footer);
  return article;
}

function nearBottom() {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 84;
}

function jumpToLatest() {
  scroller.scrollTop = scroller.scrollHeight;
  $('latest').hidden = true;
}

function renderMessages(keepReadingPosition = false) {
  const container = $('messages');
  const stamp = JSON.stringify([messages, connectedProfile, profileAvatarUrl]);
  if (stamp === messageStamp) return;
  messageStamp = stamp;
  inlineObserver.disconnect();
  const anchorTop = scroller.getBoundingClientRect().top;
  const anchor = keepReadingPosition ? [...container.querySelectorAll<HTMLElement>('.message')].find(node => node.getBoundingClientRect().bottom > anchorTop) : undefined;
  const anchorId = anchor?.dataset.messageId;
  const offset = anchor?.getBoundingClientRect().top ?? 0;
  let previousTime: Date | undefined;
  const elements: HTMLElement[] = [];
  for (const message of messages) {
    const currentTime = date(message.at);
    if (currentTime && (!previousTime || currentTime.toDateString() !== previousTime.toDateString() ||
      currentTime.getTime() - previousTime.getTime() > 40 * 60 * 1000)) {
      const timestamp = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(currentTime);
      elements.push(el('time', timestamp, 'date-divider'));
    }
    previousTime = currentTime ?? previousTime;
    elements.push(chatMessage(message));
  }
  container.replaceChildren(...(elements.length ? elements : [el('p', '还没有消息。', 'empty')]));
  if (anchorId) {
    const nextAnchor = elements.find(node => node.dataset.messageId === anchorId);
    if (nextAnchor) scroller.scrollTop += nextAnchor.getBoundingClientRect().top - offset;
  } else if (!keepReadingPosition) jumpToLatest();
  previousScroll = scroller.scrollTop;
}

function researchWillQueue(thread: Thread | undefined): boolean {
  const research = thread?.research;
  return !!(research && (research.active || research.paused || research.waitingForDecision ||
    research.pending || thread?.session.running));
}

type ModelItem = { modelId: string; name: string };
type Space = { sessionId: string; directoryId: string; project?: string; cwd: string };
function models(agentId: string) {
  if (!channel || !connected) throw new Error('请先连接原主机。');
  return channel.call<{models: ModelItem[]}>({action:'models', agentId});
}
function selectField(name: string, select: HTMLSelectElement) {
  const label = el('label', name);
  select.setAttribute('aria-label', name);
  label.append(select);
  return label;
}
function composeOptions() {
  const supported = current?.phoneVersion === 2 && !!selected;
  const group = current?.session.kind === 'group';
  const busy = !!current?.session.running;
  $('phone-options').hidden = !supported || !!current?.research;
  $('select-member').hidden = !group || !current?.session.members?.length || busy;
  $('select-member').replaceChildren(member ? '@' + agentName(member) : '本轮点名', icon('chevron'));
  $('select-model').hidden = group || !current?.session.agentId || busy || !!current?.paused;
  if (!$('select-model').hidden) {
    $('select-model').replaceChildren(avatar(current?.session.agentId),
      el('span', chosenModel || current?.model || '默认模型', 'model-label'), icon('chevron'));
  }
  $('select-model').title = chosenModel || current?.model || '选择模型';
  $('pause-run').hidden = !current?.runId || group;
  $('stop-run').hidden = !current?.runId;
  $('attach').hidden = !supported || !!current?.research || busy;
  text.placeholder = current?.paused ? '输入继续或补充要求' : busy && !current?.research ?
    current?.runId && !group ? '追加本轮结束后发送的要求' : '原主机正在执行' : '输入消息';
}
$('select-member').onclick = () => {
  if (!current || !selected) return;
  const id = selected.id;
  const choose = (value: string) => { if (selected?.id === id) { member = value; composeOptions(); } };
  showSheet('本轮点名',option('按群聊设置协作', !member, () => choose('')),
    ...(current.session.members ?? []).map(item => option(agentName(item), item === member, () => choose(item))));
};
$('select-model').onclick = async () => {
  const agent = current?.session.agentId;
  if (!agent || !selected) return;
  const id = selected.id;
  showSheet('本轮模型',el('p','正在读取模型…','caption'));
  const valid = () => sheet.open && selected?.id === id && $('sheet-title').textContent === '本轮模型';
  try {
    const result = await models(agent);
    if (!valid()) return;
    const choose = (value: string) => { if (selected?.id === id) { chosenModel = value; composeOptions(); } };
    showSheet('本轮模型',option('沿用会话模型', !chosenModel, () => choose('')),
      ...result.models.map(m => option(m.name || m.modelId, chosenModel === m.modelId, () => choose(m.modelId))));
  } catch(e) { if (valid()) showSheet('本轮模型', el('p',errorText(e),'caption')); }
};
function control(operation:'stop'|'pause') {
  if (!current?.runId || !channel) return;
  const {runId,session} = current;
  const label = operation === 'stop' ? '停止' : '暂停';
  const hint = el('p','仅影响「' + session.title + '」的当前轮次。','sheet-note');
  const apply = option('确认' + label, false, async () => {
    if (current?.runId !== runId || !channel) { hint.textContent = '本轮已变化，请返回会话核对。'; return; }
    apply.disabled = true;
    try {
      await channel.call({action:'control',operation,runId,sessionId:session.id});
      if (sheet.contains(apply)) sheet.close();
      void refresh();
    } catch(e) { hint.textContent = errorText(e); apply.disabled = false; }
  }, false, false);
  showSheet(label + '当前任务',hint,apply,option('取消',false,()=>{}));
}
$('stop-run').onclick=()=>control('stop');
$('pause-run').onclick=()=>control('pause');

const upload = $<HTMLInputElement>('upload');
$('attach').onclick = () => upload.click();
upload.onchange = () => {
  if (!selected) return;
  const picked = [...(files.get(selected.id) ?? []), ...Array.from(upload.files ?? [])];
  upload.value = '';
  const plain = picked.filter(item => !/\.(png|gif|jpe?g|webp)$/i.test(item.name));
  if (picked.length > 4 || picked.reduce((n,f)=>n+f.size,0)>10*1024*1024 ||
      plain.reduce((n,f)=>n+f.size,0)>65536 || plain.some(f=>!/[.](txt|md|csv|log|json)$/i.test(f.name)) ||
      picked.some(f=>!f.size)) {
    setFeedback('最多 4 个非空附件，图片合计不超过 10 MB，文本不超过 64 KB。');
    return;
  }
  files.set(selected.id,picked);
  saveDraft(true);
  setFeedback('');renderFiles();updateComposer();
};
function renderFiles() {
  const id = selected?.id;
  const holder = $('queued-files');
  const batch = id ? files.get(id) : undefined;
  holder.hidden = !batch?.length;
  holder.replaceChildren();
  if (!batch || !id) return;
  for (const file of batch) {
    const btn = el('button', file.name + ' ×');
    btn.type = 'button';btn.title = '移除 ' + file.name;
    btn.onclick = () => {
      if (submitting || selected?.id !== id) return;
      files.set(id,batch.filter(f=>f!==file)); saveDraft(true); renderFiles();updateComposer();
    };
    holder.append(btn);
  }
}
async function uploadBatch(transport:Transport, id:string, list: File[]) {
  if (!list.length) return;
  const batch = connectRandom();
  const data = JSON.stringify(await Promise.all(list.map(async f => ({
    name: f.name.replace(/[^\p{L}\p{N}._ ()-]/gu, '_').slice(-96),
    data: await new Promise<string>((resolve,reject)=>{
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(new Error('无法读取附件。'));
      reader.readAsDataURL(f);
    }),
  }))));
  for(let offset=0;offset<data.length;offset+=90000){
    if (selected?.id !== id || channel !== transport) throw new Error('会话已切换，附件未发送。');
    setFeedback('正在上传 ' + Math.floor(100*offset/data.length) + '%');
    await transport.call({action:'upload',batch,offset,data:data.slice(offset,offset+90000)});
  }
  if (selected?.id !== id || channel !== transport) throw new Error('附件未发送。');
  return batch;
}

function updateComposer() {
  composeOptions();
  const pending = current?.research?.pending ?? 0;
  const queueStatus = $('queue-status');
  queueStatus.hidden = !researchWillQueue(current);
  queueStatus.textContent = pending ? `${pending} 项排队　新消息将排队` : '新消息将排队';
  const attached = !!selected && !!files.get(selected.id)?.length;
  text.required = !attached;
  const draft = selected && recovery?.drafts.get(selected.id);
  const lostFiles = !!draft?.files && !attached;
  $('receipt-check').hidden = !draft?.pending;
  $<HTMLButtonElement>('receipt-check').disabled = !connected || !!checking || submitting;
  $('discard-files').hidden = !lostFiles || !!draft?.pending;
  send.disabled = !connected || !current || submitting || !!draft?.pending || lostFiles || (!text.value.trim() && !attached) ||
    (!current.session.research && !!current.session.running && (!current.runId || current.session.kind === 'group' || attached));
  $<HTMLButtonElement>('attach').disabled = submitting || !!draft?.pending;
  const proposal = current?.research?.proposal;
  $('assignment-preview').hidden = !proposal;
  if (displayedProposal !== proposal?.id) {
    displayedProposal = proposal?.id;
    $('assignment-changes').replaceChildren(...(proposal?.changes ?? []).map(change => {
      const item = document.createElement('li');
      item.append(el('span', change.label), el('span', (change.before ?? '自动分配') + ' → ' + change.after, 'caption'));
      return item;
    }));
  }
  $<HTMLButtonElement>('assignment-accept').disabled = $<HTMLButtonElement>('assignment-dismiss').disabled = !connected || submitting;
}

function showThread(result: Thread) {
  const initial = !current;
  const followLatest = initial || nearBottom();
  current = result;
  updateUserProfile(result.userProfile);
  updateThreadMenu();
  $('title').textContent = result.session.title || '未命名会话';
  $('context').textContent = '原主机　' + (result.session.project?.name ||
    (result.session.cwd === null ? '未绑定工作文件夹' : result.session.research ? '研究群' : agentName(result.session.agentId)));
  ($('thread-location') as HTMLButtonElement).disabled = false;
  const running = result.research?.active || result.session.running;
  $('run-state').hidden = !running;
  $('run-copy').textContent = result.research?.steering ? '正在切换研究方向' : result.research?.active ? '研究进行中' : '正在处理';
  if (loadedEarlier) {
    const from = messages.findIndex(message => message.id === result.messages[0]?.id);
    messages = [...messages.slice(0, from >= 0 ? from : messages.length), ...result.messages];
  } else {
    messages = result.messages;
    hasEarlier = result.hasEarlier;
  }
  $('earlier').hidden = !hasEarlier;
  renderMessages(!followLatest);
  updateComposer();
  if (!submitting && recovery?.drafts.get(result.session.id)?.pending && !checking && initial) void checkReceipt();
  if (followLatest) jumpToLatest();
}

async function loadEarlier() {
  if (!selected || !messages[0] || !hasEarlier || loadingEarlier || !connected || !channel) return;
  const id = selected.id;
  const before = messages[0].id;
  loadingEarlier = true;
  try {
    const result = await channel.call<Thread>({ action: 'session', sessionId: id, before });
    if (selected?.id !== id || messages[0]?.id !== before) return;
    loadedEarlier = true;
    messages = [...result.messages, ...messages];
    hasEarlier = result.hasEarlier;
    $('earlier').hidden = !hasEarlier;
    renderMessages(true);
  } catch (error) { setFeedback(errorText(error)); }
  finally { loadingEarlier = false; }
}

async function refresh() {
  const active = channel;
  if (!active || !connected || refreshing === active) return;
  refreshing = active;
  const id = selected?.id;
  const query = search.value.trim();
  try {
    if (id) {
      const result = await active.call<Thread>({ action: 'session', sessionId: id });
      if (active !== channel || selected?.id !== id) return;
      renderAttentionCount(result.attentionCount);
      showThread(result);
    }
    if (!id || wide.matches) {
      const result = await active.call<Overview>({ action: 'overview', query });
      if (query !== search.value.trim() || channel !== active) return;
      phoneVersion = result.phoneVersion ?? 1;
      totalSessions = result.total ?? result.sessions.length;
      renderAttentionCount(result.attentionCount);
      $('new-chat').hidden = result.canStartChat !== true;
      $('start-chat').hidden = result.canStartChat !== true;
      if (!selected || wide.matches) {
        if (sessions.length > 100 && result.sessions.length >= 100 && lastLoadedQuery === query) {
          const first = new Set(result.sessions.map(row => row.id));
          sessions = [...result.sessions, ...sessions.slice(100).filter(row => !first.has(row.id))];
        } else sessions = result.sessions;
        lastLoadedQuery = query;
        if (!selected) showView('home');
        renderList();
      }
    }
    backoff = 1500;
  } catch (error) {
    if (channel !== active) return;
    if (id && selected?.id === id && errorText(error) === '找不到这条会话。') {
      recovery?.drafts.delete(id);
      files.delete(id);
      backToList();
      showSheet('会话已不可用', el('p','请从当前主机的会话列表重新选择。','sheet-note'));
      return;
    }
    connectionState(false, errorText(error));
    active.socket.close();
  } finally {
    if (refreshing === active) refreshing = undefined;
    if (active === channel && (selected?.id !== id || query !== search.value.trim())) void refresh();
  }
}

function reconnectLater() {
  clearTimeout(retry);
  if (document.hidden || !navigator.onLine) return;
  retry = setTimeout(() => void connect(), backoff);
  backoff = Math.min(30_000, backoff * 2);
}

function watchExpiry(device: PhoneDevice) {
  clearTimeout(expires);
  if (!device.expiresAt) return;
  const remaining = device.expiresAt - Date.now();
  if (remaining > 0) {
    expires = setTimeout(() => watchExpiry(device), Math.min(remaining, 2_147_483_647));
    return;
  }
  // Only remove this host's expired credential. Another tab may already have re-paired.
  savedDevice();
  recovery?.clear();
  const previous = channel;
  channel = undefined;
  previous?.socket.close();
  clearTimeout(retry);
  clearInlineMedia();
  if (sheet.open) sheet.close();
  connectionState(false);
  showView('welcome');
  $('welcome-copy').textContent = '配对已过期，请在原主机重新扫码。';
  $('retry').hidden = false;
}

function resumeTab(deviceId: string) {
  if (recovery && recovery.deviceId !== deviceId) {
    recovery.clear();
    location.replace(direct ? '/remote?phone=1' : '/?host=' + encodeURIComponent(host));
    return;
  }
  const first = !recovery;
  recovery ??= new TabRecovery(direct ? 'direct' : host, deviceId);
  connectionState(true);
  const task = first && !initialThread && !openAttentionOnConnect ? taskFromLink || recovery.taskId : undefined;
  const sessionId = initialThread || (first && !task && !openAttentionOnConnect ? recovery.sessionId : undefined);
  initialThread = undefined;
  if (sessionId) {
    openThread({ id: sessionId, title: '正在打开会话…', research: false });
  } else {
    void refresh();
    if (selected && recovery.drafts.get(selected.id)?.pending && !submitting) void checkReceipt();
    if (task) void showProjectTask(task);
    else if (openAttentionOnConnect) {
      openAttentionOnConnect = false;
      url.searchParams.delete('attention');
      history.replaceState(null, '', url);
      void showAttention();
    }
  }
}

async function connect() {
  if (reconnecting || connected) return;
  clearTimeout(retry);
  if (direct) {
    const connection = new DirectChannel();
    channel = connection;
    reconnecting = true;
    try {
      const { deviceId } = await connection.call<{ deviceId: string }>({ action: 'resume' });
      if (connection === channel) resumeTab(deviceId);
    } catch {
      if (connection === channel) connection.socket.close();
    } finally { reconnecting = false; }
    return;
  }
  const pairing = invitation;
  const device = pairing ?? savedDevice();
  if (!connectId.test(host) || !device) {
    showView('welcome');
    return;
  }
  reconnecting = true;
  $('retry').hidden = true;
  const progress = pairing ? '正在安全配对…' : '正在连接原主机…';
  $('welcome-copy').textContent = progress;
  connectionState(false, progress);
  let connection: Channel | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!globalThis.crypto?.subtle) throw new Error('当前浏览器无法进行加密配对，请用系统浏览器打开配对链接。');
    const next = connection = new Channel(device);
    channel = next;
    const result = await Promise.race([
      next.open().then(() => pairing ? next.call<{ device: PhoneDevice }>({ action: 'pair' }) : undefined),
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => reject(new ConnectTimeout('连接原主机超时。')), 18_000);
      }),
    ]);
    if (channel !== next || next.socket.readyState !== WebSocket.OPEN) throw new Error('连接已断开，请重试。');
    if (result) {
      try { localStorage.setItem(storageKey, JSON.stringify(result.device)); }
      catch { temporaryDevice = result.device; }
      invitation = undefined;
    }
    const authenticated: PhoneDevice = result?.device ?? device;
    watchExpiry(authenticated);
    if (channel !== next) return;
    try { localStorage.setItem('clab-connect-host', host); } catch { /* Session-only pairing. */ }
    $('welcome-copy').textContent = '正在加载会话…';
    next.socket.addEventListener('close', () => {
      if (next !== channel) return;
      channel = undefined;
      const detail = '连接断开，正在重连…';
      connectionState(false, detail);
      $('welcome-copy').textContent = detail;
      $('retry').hidden = false;
      reconnectLater();
    }, { once: true });
    resumeTab(authenticated.id);
  } catch (error) {
    if (connection === channel) channel = undefined;
    connection?.socket.close();
    const needsFreshPairing = pairing && (error instanceof ConnectTimeout || errorText(error) === '配对码已失效。');
    const detail = needsFreshPairing
      ? '配对未完成。请在电脑上的 Clab 生成新二维码后再扫码。'
      : error instanceof DOMException && error.name === 'SecurityError'
        ? '当前浏览器阻止了配对连接，请用系统浏览器打开配对链接。'
        : !pairing && error instanceof ConnectTimeout ? '连接超时。如果设备已被移除，请重新扫码。' : errorText(error);
    connectionState(false, detail);
    $('welcome-copy').textContent = detail;
    $('retry').hidden = false;
    if (needsFreshPairing && savedDevice()) {
      invitation = undefined;
      retry = setTimeout(() => void connect(), 0);
    } else if (!invitation) reconnectLater();
  } finally { clearTimeout(deadline); reconnecting = false; }
}

function showSheet(title: string, ...content: Node[]) {
  setThreadMenu(false);
  clearDeliveryUrls();
  attachmentPreview?.abort();
  attachmentPreview = undefined;
  $('sheet-title').textContent = title;
  $('sheet-content').replaceChildren(...content);
  if (!sheet.open) sheet.showModal();
}

async function showNewChat() {
  if (!channel || !connected || !recovery) return;
  const tab = recovery;
  const draft: NewChatDraft = tab.newChat ??= { sessionId: uuidv4(), agentId: '', text: '' };
  const form = document.createElement('form');
  form.className = 'new-chat-form';
  const agent = document.createElement('select');
  agent.setAttribute('aria-label', 'Agent');
  agent.required = true;
  agent.disabled = true;
  agent.append(new Option('选择 Agent', ''));
  const agentLabel = el('label', 'Agent');
  agentLabel.append(agent);
  const message = document.createElement('textarea');
  message.setAttribute('aria-label', '第一条消息');
  message.rows = 3;
  message.maxLength = 20000;
  message.required = true;
  message.value = draft.text;
  message.placeholder = '输入第一条消息';
  const messageLabel = el('label', '第一条消息');
  messageLabel.append(message);
  const button = el('button', '发送', 'primary') as HTMLButtonElement;
  const feedback = el('p', '正在读取原主机的 Agent…', 'caption');
  feedback.setAttribute('role', 'status');
  const updateButton = () => { button.disabled = agent.disabled || !agent.value || space.value === 'stale' || !message.value.trim(); };
  const model = el('select','');
  const space = el('select','');
  const modelField = selectField('模型',model);
  const spaceField = selectField('项目与工作目录',space);
  modelField.hidden = spaceField.hidden = true;
  space.append(new Option('不指定工作目录',''));
  async function loadModels() {
    modelField.hidden = true;
    const id = agent.value;
    if (!id || phoneVersion < 2) return;
    const result = await models(id).catch(() => null);
    if (id !== agent.value || !result?.models.length) return;
    model.replaceChildren(new Option('助手默认模型',''), ...result.models.map(item => new Option(item.name || item.modelId,item.modelId)));
    model.value = draft.model || '';
    modelField.hidden = false;
  }
  agent.onchange = () => { draft.model = ''; void loadModels(); };
  model.onchange = () => { draft.model = model.value; };
  space.onchange = () => {
    draft.workspace = space.value;
    draft.directoryId = space.selectedOptions[0]?.dataset.directoryId;
  };
  form.append(agentLabel, modelField, spaceField, messageLabel, button, feedback);
  form.addEventListener('change', () => tab.save());
  form.addEventListener('input', () => {
    if (!agent.disabled) draft.agentId = agent.value;
    draft.text = message.value;
    tab.save();
    updateButton();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (button.disabled || !channel || !connected) return;
    draft.agentId = agent.value;
    draft.text = message.value;
    space.disabled = model.disabled = agent.disabled = message.disabled = true;
    updateButton();
    feedback.textContent = '正在发送…';
    try {
      const result = await channel.call<{ session: Session }>({ action: 'new-chat', ...draft });
      tab.newChat = undefined;
      tab.save();
      if (form.isConnected && sheet.open) {
        sheet.close();
        openThread(result.session);
      } else void refresh();
    } catch (error) {
      feedback.textContent = errorText(error);
    } finally {
      space.disabled = model.disabled = agent.disabled = message.disabled = false;
      updateButton();
    }
  });
  updateButton();
  showSheet('新建会话', form);
  try {
    const { agents, spaces = [] } = await channel.call<{ agents: { id: string; name: string }[]; spaces?: Space[] }>({ action: 'chat-agents' });
    for (const item of spaces) {
      const choice = new Option([item.project,item.cwd].filter(Boolean).join('　'), item.sessionId);
      choice.dataset.directoryId = item.directoryId;
      space.append(choice);
    }
    spaceField.hidden = !spaces.length;
    if (draft.workspace && !spaces.some(s => s.sessionId === draft.workspace && s.directoryId === draft.directoryId)) {
      const stale = new Option('原工作目录已变化，请重新选择', 'stale');
      stale.disabled = true;
      space.append(stale);
      spaceField.hidden = false;
      space.value = 'stale';
      space.addEventListener('change', updateButton);
    } else {
      space.value = draft.workspace || '';
    }
    for (const item of agents) agent.append(new Option(item.name, item.id));
    const defaultAgent = agents.length === 1 && !draft.agentId ? agents[0].id : '';
    agent.value = agents.some(item => item.id === draft.agentId) ? draft.agentId : defaultAgent;
    draft.agentId = agent.value;
    agent.disabled = !agents.length;
    void loadModels();
    feedback.textContent = agents.length ? '' : '原主机暂时没有可用的 Agent。';
    updateButton();
  } catch (error) {
    feedback.textContent = errorText(error);
  }
}

function renderAttentionCount(count = 0) {
  $('thread-attention-dot').hidden = count === 0;
  for (const id of ['attention-count', 'thread-attention-count']) {
    const badge = $(id);
    badge.textContent = String(count);
    badge.hidden = count === 0;
  }
}

async function submitAttention(input: object, card: HTMLElement) {
  const controls = [...card.querySelectorAll<HTMLButtonElement>('button')];
  controls.forEach(button => { button.disabled = true; });
  const feedback = card.querySelector<HTMLElement>('[role="status"]')!;
  try {
    if (!channel || !connected) throw new Error('请先连接原主机。');
    await channel.call(input);
    if (sheet.open && sheet.contains(card)) await showAttention();
    else if ($('desk-list').contains(card)) await showAttention(true);
    void refresh();
  } catch (error) {
    feedback.textContent = errorText(error);
  } finally { controls.forEach(button => { button.disabled = false; }); }
}

function attentionCard(title: string, question: string, details?: string) {
  const card = el('article', '', 'attention-card');
  card.append(el('p', title, 'caption'), el('h3', question));
  if (details) card.append(el('p', details, 'sheet-note'));
  const feedback = el('p', '', 'caption');
  feedback.setAttribute('role', 'status');
  card.append(feedback);
  return card;
}

const hubNames = { conversations: '会话', attention: '需要我', tasks: '任务', profile: '我的' };
function groupBox(...content: Node[]) {
  const group = el('div', '', 'desk-group');
  group.append(...content);
  return group;
}

function taskState(status: keyof typeof mobileTaskLabel) {
  const label = el('span', mobileTaskLabel[status], 'task-state');
  label.dataset.status = status;
  if (status === 'accepted') label.prepend(icon('check'));
  return label;
}

function reportLink(item: NonNullable<MobileInbox['projectTasks']>[number]) {
  const button = option(item.title, false, () => void showProjectTask(item.id), false, false);
  button.classList.add('report-link');
  button.firstElementChild?.append(el('span', item.projectName, 'caption'));
  button.prepend(icon('document'));
  button.append(taskState(item.status), icon('chevron-right'));
  return button;
}

function setTab(next: Hub) {
  tab = next;
  for (const node of document.querySelectorAll<HTMLButtonElement>('#dock button')) {
    if (node.id === tab) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  }
  return ++hubRequest;
}

async function switchTab(next: Hub) {
  if (selected) leaveThread();
  const ticket = setTab(next);
  showView('home');
  scroller.scrollTop = 0;
  $('desk-title').textContent = hubNames[tab];
  const out = $('desk-list');
  out.replaceChildren();
  if (tab === 'conversations') { renderList(); void refresh(); return; }
  if (tab === 'attention') { await showAttention(true); return; }
  const valid = () => ticket === hubRequest && !selected;
  if (tab === 'profile') {
    const info = el('div', '', 'attention-card device-profile');
    info.append(icon('monitor'), el('h3', connectedProfile?.nickname || '我的 Clab'), el('p',
      (connected ? '原主机在线' : '正在重新连接') + (direct ? '　浏览器直连' : '　Clab Connect'), 'caption'));
    out.append(info, el('h2', '连接与设备'));
    if (direct) {
      const group = groupBox(option('重新连接', false, () => location.reload()),
        option('进入完整模式', false, openFullMode));
      out.append(group);
      try {
        const r = await fetch('/api/remote/session', {cache:'no-store'});
        const state = await r.json();
        if (state.workspace && valid()) group.append(option('打开已授权的开发工作区', false, () => location.assign('/remote?phone=0&workspace=1')));
      } catch { /* The current page still has its own status. */ }
      group.append(option('解除这台设备的配对', false, () => {
        showSheet('解除配对', el('p', '断开后需用原主机重新配对。'),
          option('确认解除配对', false, async () => {
            const r = await fetch('/api/remote/logout',{method:'POST'});
            if (r.ok || r.status === 401) { recovery?.clear(); location.replace('/remote'); }
            else showSheet('解除配对失败', el('p','请检查连接后重试。'));
          }), option('取消', false, () => {}));
      }));
    } else {
      out.append(groupBox(option('查看或切换主机', false, () => $('connection').click())));
      if ('serviceWorker' in navigator && 'PushManager' in window && connected && channel) {
        const settings = await channel.call<{enabled:boolean}>({action:'push-settings'}).catch(() => null);
        if (!valid() || !settings) return;
        const feedback = el('p', '', 'caption');
        const notify = option(settings.enabled ? '关闭手机通知' : '开启手机通知', false, () => {
          void configureNotifications(notify, feedback, notify.textContent === '开启手机通知');
        }, false, false);
        out.append(el('h2','通知'), groupBox(notify), feedback);
      }
    }
    return;
  }
  out.append(el('p', '正在读取任务…', 'caption'));
  try {
    if (!channel || !connected) throw new Error('请先连接原主机。');
    const overview = await channel.call<Overview>({ action: 'overview' });
    if (!valid()) return;
    const running = overview.sessions.filter(s => s.running);
    const reports = overview.phoneVersion === 2
      ? await channel.call<{items:NonNullable<MobileInbox['projectTasks']>}>({action:'reports'}) : undefined;
    if (!valid()) return;
    out.replaceChildren(el('h2', '正在执行'));
    out.append(running.length ? groupBox(...running.map(item => sessionRow(item))) : el('p','暂无运行中的会话。','caption'));
    out.append(el('h2', '报告与交付物'));
    if (!reports) out.append(el('p','更新原主机上的 Clab 后可查看历史交付。','caption'));
    else if (!reports.items.length) out.append(el('p','暂无项目交付。','caption'));
    else out.append(groupBox(...reports.items.map(reportLink)));
  } catch (e) {
    if (valid()) out.replaceChildren(el('p',errorText(e),'sheet-note'));
  }
}
for (const entry of Object.keys(hubNames) as Hub[]) $(entry).onclick = () => void switchTab(entry);
$('refresh-desk').onclick = () => void switchTab(tab);
$('start-chat').onclick = () => void showNewChat();
$('start-tasks').onclick = () => void switchTab('tasks');
function openFullMode() {
  if (!direct) return;
  const path = selected ? '/remote/chat/' + encodeURIComponent(selected.id) : '/remote';
  location.assign(path + '?phone=0');
}
$('full-mode').onclick = openFullMode;

function historyPanel(rows: NoticeRecord[]) {
  const panel = el('details', '', 'notice-log');
  panel.append(el('summary', '会话提醒历史 · ' + rows.length));
  const feedback = el('p', '', 'caption');
  async function change(action:string, keys:string[]) {
    try {
      if (!channel || !connected) throw new Error('请先连接原主机。');
      await channel.call({ action, keys });
      if (panel.isConnected) await showAttention(true);
    } catch (error) { feedback.textContent = errorText(error); }
  }
  function remove(keys:string[]) {
    showSheet('删除提醒记录', el('p','将同步删除这 ' + keys.length + ' 条历史提醒，保留原会话和消息。'),
      option('确认删除',false,() => void change('delete-notices',keys)), option('取消',false,() => {}));
  }
  panel.append(feedback, option('清空当前提醒列表', false, () => remove(rows.map(item => item.key)), false, false));
  for (const item of rows) {
    const row = el('div', '', 'notice-item');
    const label = el('span', item.title);
    label.append(el('small', (item.ignored ? '已忽略' : '已处理') + '　' +
      (item.at ? new Date(item.at).toLocaleString('zh-CN') : ''), 'caption'));
    row.append(label);
    if (item.ignored) row.append(option('恢复',false,() => void change('restore-notice',[item.key]),false,false));
    row.append(option('删除',false,() => remove([item.key]),false,false));
    panel.append(row);
  }
  return panel;
}

let attentionRequest = 0;
async function showAttention(inline = false, previous?: string) {
  const ticket = hubRequest;
  const request = ++attentionRequest;
  const source = channel;
  const panel = inline ? $('desk-list') : $('sheet-content');
  const present = (...nodes: Node[]) => inline ? $('desk-list').replaceChildren(...nodes) : showSheet(hubNames.attention, ...nodes);
  const valid = () => request === attentionRequest && source === channel && (inline ?
    tab === 'attention' && ticket === hubRequest && !selected :
    sheet.open && $('sheet-title').textContent === hubNames.attention);
  if (!previous) present(el('p', '正在检查原主机…', 'sheet-note'));
  let signature = previous;
  try {
    if (!channel || !connected) throw new Error('请先连接原主机。');
    if (previous && document.hidden) return;
    const result = await channel.call<Attention>({ action: 'attention' });
    if (!valid()) return;
    renderAttentionCount(result.count);
    const snapshot = JSON.stringify(result);
    if (previous === snapshot) return;
    // Never replace another question's draft, an open disclosure or a submission in flight.
    if (previous && (panel.querySelector('button:disabled,details[open],textarea:focus') ||
        [...panel.querySelectorAll('textarea')].some(field => field.value))) {
      const pending = new Set(result.permissions.map(item => item.requestId));
      for (const card of panel.querySelectorAll<HTMLElement>('[data-approval]')) {
        if (!pending.has(card.dataset.approval!)) card.remove();
      }
      return;
    }
    signature = snapshot;
    const cards: Node[] = [];
    for (const request of result.permissions) {
      const card = attentionCard(request.sessionTitle, agentName(request.agentId) + ' 请求使用' + request.toolName, request.inputSummary);
      card.dataset.approval = request.requestId;
      card.firstElementChild?.prepend(icon('shield'));
      const actions = el('div', '', 'assignment-actions');
      for (const choice of request.options) {
        const button = option(choice.kind === 'allow_once' ? '仅允许这次' : '拒绝', false, () => {
          const input = { action: 'answer-permission', sessionId: request.sessionId, requestId: request.requestId, optionId: choice.id };
          void submitAttention(input, card);
        }, false, false);
        if (choice.kind === 'allow_once') button.classList.add('primary');
        actions.append(button);
      }
      if (!request.options.length) card.append(el('p', '请到原主机处理。', 'sheet-note'));
      card.append(actions);
      cards.push(card);
    }
    for (const task of result.projectTasks ?? []) {
      const card = attentionCard(task.projectName, task.title);
      card.firstElementChild?.prepend(icon('document'));
      card.firstElementChild?.append(taskState(task.status));
      const open = option('查看原任务', false, () => void showProjectTask(task.id), false, false);
      open.append(icon('chevron-right'));
      card.append(open);
      cards.push(card);
    }
    for (const { sessionId, id, kind, title, detail, retry } of result.work ?? []) {
      if (kind === 'question') continue;
      const card = attentionCard(mobileWorkLabel[kind], title, detail);
      const actions = el('div', '', 'assignment-actions');
      actions.append(option('打开会话', false, async () => {
        try {
          if (!channel || !connected) throw new Error('请先连接原主机。');
          const session = sessions.find(s => s.id === sessionId) ?? (await channel.call<Thread>({ action: 'session', sessionId })).session;
          sheet.close();
          openThread(session);
        } catch (error) { card.querySelector<HTMLElement>('[role="status"]')!.textContent = errorText(error); }
      }, false, false));
      if (result.history) actions.append(option('忽略', false,
        () => void submitAttention({ action: 'ignore-notice', id, sessionId }, card), false, false));
      if (retry) actions.append(option('重试本轮', false, () => void submitAttention({ action: 'retry-failure', id, sessionId }, card), false, false));
      if (kind !== 'queue') actions.append(option('标记已处理', false,
        () => void submitAttention({ action: 'review-failure', id, sessionId }, card), false, false));
      card.append(actions);
      cards.push(card);
    }
    const questions = (result.work ?? []).filter(item => item.kind === 'question').map(item => ({
      sessionId: item.sessionId, sessionTitle: item.title, member: true,
      decision: { question: item.detail ?? '', reason: '成员提问', options: [] as string[], id: item.id },
    }));
    for (const { sessionId, sessionTitle, decision, member } of [...questions, ...result.research.map(item => ({ ...item, member: false }))]) {
      const card = attentionCard(sessionTitle, decision.question, decision.reason);
      card.firstElementChild?.prepend(icon('chat'));
      const form = document.createElement('form');
      const answer = document.createElement('textarea');
      answer.required = true;
      answer.maxLength = 1000;
      answer.rows = 2;
      answer.placeholder = '填写答复';
      answer.setAttribute('aria-label', '答复');
      for (const choice of decision.options) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'filter-button';
        button.textContent = choice;
        button.addEventListener('click', () => { answer.value = choice; answer.focus(); });
        form.append(button);
      }
      const submit = document.createElement('button');
      submit.className = 'primary';
      submit.textContent = member ? '答复成员' : '答复并继续';
      form.append(answer, submit);
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (answer.value.trim()) void submitAttention({
          ...(member ? { action: 'answer-question', id: decision.id } : { action: 'answer-attention', decisionId: decision.id }),
          sessionId, text: answer.value.trim(),
        }, card);
      });
      card.append(form);
      if (member && result.history) card.append(option('忽略提醒', false, () =>
        void submitAttention({action:'ignore-notice', id:decision.id, sessionId}, card), false, false));
      cards.push(card);
    }
    if (!cards.length) cards.push(el('p', '没有待处理事项。', 'sheet-note'));
    if (inline && result.history?.length) cards.push(historyPanel(result.history));
    present(...cards);
  } catch (error) {
    if (valid() && !previous) present(el('p', errorText(error), 'sheet-note'));
  } finally {
    if (signature && valid()) setTimeout(() => {
      if (valid() && connected) void showAttention(inline, signature);
    }, 1200);
  }
}

const deliveryUrls = new Set<string>();
function clearDeliveryUrls() {
  for (const url of deliveryUrls) URL.revokeObjectURL(url);
  deliveryUrls.clear();
}

function deliveryMedia(task: MobileTask, change: DeliveryChange) {
  const holder = el('div', '', 'delivery-media');
  const preview = el('div', '');
  const pdf = change.mime === 'application/pdf';
  const title = pdf ? '读取 PDF' : '预览图片';
  let url: string | undefined;
  const button = option(title, false, async () => {
    preview.replaceChildren();
    if (url) {
      URL.revokeObjectURL(url);
      deliveryUrls.delete(url);
      url = undefined;
      button.textContent = title;
      return;
    }
    button.disabled = true;
    button.textContent = '正在读取…';
    try {
      const current = channel;
      if (!current || !connected) throw new Error('请先连接原主机。');
      const file = await current.call<DeliveryFile>({ action: 'project-file', taskId: task.id,
        runId: task.run.id, fileId: change.fileId });
      if (!sheet.open || !sheet.contains(holder) || current !== channel) return;
      url = deliveryPreviewUrl(change, file);
      deliveryUrls.add(url);
      if (pdf) {
        const link = el('a', '打开此版本 PDF');
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.href = url;
        preview.append(link);
      } else {
        const image = el('img', '');
        image.alt = file.name;
        image.src = url;
        image.onerror = () => { preview.textContent = '此图片无法显示。'; };
        preview.append(image);
      }
    } catch (error) { preview.textContent = errorText(error); }
    finally { button.disabled = false; button.textContent = url ? '收起预览' : title; }
  }, false, false);
  holder.append(preview, button);
  return holder;
}

async function showProjectTask(taskId: string, runId?: string) {
  const request = ++taskRequest;
  if (recovery) {
    recovery.taskId = taskId;
    recovery.save();
  }
  showSheet('项目任务', el('p', '正在读取原任务…', 'sheet-note'));
  try {
    if (!channel || !connected) throw new Error('请先连接原主机。');
    const task = await channel.call<MobileTask>({ action: 'project-task', taskId, runId });
    if (request === taskRequest && sheet.open && $('sheet-title').textContent === '项目任务') renderProjectTask(task);
  } catch (error) {
    if (request === taskRequest && sheet.open && $('sheet-title').textContent === '项目任务') {
      showSheet('项目任务', el('p', errorText(error), 'sheet-note'),
        option('重新读取原任务', false, () => void showProjectTask(taskId, runId), false, false));
    }
  }
}

function renderProjectTask(task: MobileTask) {
  const { run } = task;
  const card = attentionCard(task.projectName, task.title);
  card.classList.add('delivery-card');
  card.firstElementChild?.prepend(icon('folder'));
  const summary = el('div', '', 'delivery-state');
  summary.append(taskState(run.status), avatar(run.agentId), agentName(run.agentId));
  card.append(summary);
  const historical = !!task.versions?.length && task.versions[0].id !== run.id;
  if (task.versions?.length) {
    const select = el('select', '', 'delivery-version');
    select.setAttribute('aria-label', '交付版本');
    for (const [index, v] of task.versions.entries()) {
      const label = `第 ${v.number} 版 · ${index ? '历史记录' : '最新'} · ${new Date(v.startedAt).toLocaleString()}`;
      select.append(new Option(label, v.id, false, v.id === run.id));
    }
    select.onchange = () => void showProjectTask(task.id, select.value);
    card.append(select);
  }
  if (task.note) card.append(el('p', '本轮要求　' + task.note, 'sheet-note'));
  for (const content of [run.progress, run.error, run.result === run.error ? null : run.result]) {
    if (!content) continue;
    const line = el('p', content, 'sheet-note');
    line.style.whiteSpace = 'pre-wrap';
    line.style.overflowWrap = 'anywhere';
    card.append(line);
  }
  if (task.resultTruncated) card.append(el('p', '其余内容请查看执行会话。', 'caption'));
  if (run.fileCount) {
    card.append(el('p', `${run.fileCount} 个文件有改动`, 'caption'));
    for (const change of task.changes ?? []) {
      const line = el('p', (change.reverted ? '已撤销' : mobileChangeLabel[change.kind]) + '　' + change.path, 'sheet-note');
      line.style.overflowWrap = 'anywhere';
      card.append(line);
      if (change.fileId) card.append(deliveryMedia(task, change));
      const diffLabel = task.previousRunId ? '与上一版比较' : '查看本轮差异';
      for (const [label, value] of [['预览文本', change.preview], [diffLabel, change.diff]] as const) {
        if (!value) continue;
        const details = el('details', '', 'delivery-text');
        details.append(el('summary', label), el('pre', value));
        card.append(details);
      }
      if (change.limited) card.append(el('p', '预览不完整，请在原主机核对。', 'caption'));
    }
    if (run.fileCount > (task.changes?.length ?? 0)) card.append(el('p', '仅显示部分改动，请在原主机核对完整记录。', 'caption'));
  }
  const feedback = el('p', '', 'caption');
  feedback.setAttribute('role', 'status');
  const actions = el('div', '', 'assignment-actions');
  if (run.sessionId) actions.append(option('打开执行会话', false, async () => {
    try {
      if (!channel || !connected) throw new Error('请先连接原主机。');
      const known = sessions.find(session => session.id === run.sessionId);
      const session = known ?? (await channel.call<Thread>({ action: 'session', sessionId: run.sessionId })).session;
      sheet.close();
      openThread(session);
    } catch (error) { feedback.textContent = errorText(error); }
  }, false, false));
  actions.append(option(['running', 'queued'].includes(run.status) ? '刷新进度' : historical ? '查看最新版本' : '刷新任务',
    false, () => void showProjectTask(task.id), false, false));
  const form = document.createElement('form');
  const note = document.createElement('textarea');
  const submit = document.createElement('button');
  async function change(action: 'project-task-accept' | 'project-task-continue', button: HTMLButtonElement) {
    if (button.disabled) return;
    for (const actionButton of card.querySelectorAll('button')) actionButton.disabled = true;
    note.disabled = true;
    selectVersion()?.setAttribute('disabled', '');
    feedback.textContent = '正在等待原主机确认…';
    try {
      if (!channel || !connected) throw new Error('请先连接原主机。');
      const next = await channel.call<MobileTask>({ action, taskId: task.id, runId: run.id, note: note.value.trim() });
      if (recovery) { recovery.notes.delete(run.id); recovery.save(); }
      if (sheet.open && sheet.contains(card)) renderProjectTask(next);
      void refresh();
    } catch (error) {
      feedback.textContent = error instanceof HostRejection ? error.message : '未收到确认，请先刷新原任务核对。';
    } finally {
      note.disabled = false;
      selectVersion()?.removeAttribute('disabled');
      for (const actionButton of card.querySelectorAll('button')) actionButton.disabled = false;
      syncReview();
    }
  }
  const selectVersion = () => card.querySelector<HTMLSelectElement>('.delivery-version');
  const accept = option('确认验收', false, () => void change('project-task-accept', accept), false, false);
  // Match desktop review. An unsent correction must not be lost to an accidental acceptance.
  function syncReview() {
    if (run.status !== 'review') return;
    const editing = !!note.value.trim();
    accept.disabled = editing;
    accept.classList.toggle('primary', !editing);
    submit.disabled = !editing;
    submit.classList.toggle('primary', editing);
  }
  card.append(actions);
  if (!historical && (run.status === 'failed' || run.status === 'review')) {
    note.value = recovery?.notes.get(run.id) ?? '';
    note.addEventListener('input', () => {
      syncReview();
      if (!recovery) return;
      recovery.notes.delete(run.id);
      if (note.value) recovery.notes.set(run.id, note.value);
      recovery.save();
    });
    note.maxLength = 6000;
    note.rows = 2;
    note.required = run.status === 'review';
    note.placeholder = run.status === 'review' ? '写下要修改的地方' : '补充要求（可选）';
    note.setAttribute('aria-label', '补充要求');
    submit.className = 'primary';
    submit.textContent = run.status === 'review' ? '交回 Agent 处理' : '接着执行';
    form.append(note, submit);
    if (run.status === 'review') form.append(accept);
    syncReview();
    form.addEventListener('submit', event => { event.preventDefault(); void change('project-task-continue', submit); });
    card.append(form);
  }
  card.append(feedback);
  showSheet('项目任务', card);
}

async function configureNotifications(button: HTMLButtonElement, feedback: HTMLElement, enable: boolean) {
  button.disabled = true;
  try {
    if (!channel || !connected) throw new Error('请先连接原主机。');
    if (!enable) {
      await channel.call({ action: 'push-subscription', subscription: null });
      if ('serviceWorker' in navigator) {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager?.getSubscription();
        await subscription?.unsubscribe();
      }
      await showAttention();
      return;
    }
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      throw new Error('此浏览器暂不支持手机通知。iPhone 请将 Clab 添加到主屏幕后打开。');
    }
    if (await Notification.requestPermission() !== 'granted') throw new Error('请在系统或浏览器设置中允许 Clab 通知。');
    const registration = await navigator.serviceWorker.register('/sw.js');
    const active = registration.active ? registration : await navigator.serviceWorker.ready;
    const settings = await channel.call<{ publicKey: string }>({ action: 'push-settings' });
    const existing = await active.pushManager.getSubscription();
    const subscription = existing ?? await active.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: settings.publicKey,
    });
    await channel.call({ action: 'push-subscription', subscription: subscription.toJSON() });
    await showAttention();
  } catch (error) { feedback.textContent = errorText(error); }
  finally { button.disabled = false; }
}

function option(label: string, selectedOption: boolean, action: () => void, disabled = false, closeOnClick = true) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'sheet-option';
  button.disabled = disabled;
  button.setAttribute('aria-pressed', String(selectedOption));
  button.append(el('span', label));
  if (selectedOption) button.append(icon('check'));
  button.addEventListener('click', () => {
    if (closeOnClick) sheet.close();
    action();
  });
  return button;
}

function resizeInput() {
  const atEnd = nearBottom();
  text.style.height = 'auto';
  text.style.height = Math.min(132, text.scrollHeight) + 'px';
  if (atEnd && selected) jumpToLatest();
}

function setThreadMenu(open: boolean) {
  $('thread-menu').hidden = !open;
  $('thread-tools-toggle').setAttribute('aria-expanded', String(open));
}

function updateThreadMenu() {
  const supported = current?.canManage === true;
  const running = !!current?.session.running;
  const disabled = !connected || managingSession;
  $('thread-management').hidden = $('thread-destructive').hidden = !supported;
  $('thread-pin-label').textContent = current?.session.pinned ? '取消置顶' : '置顶';
  $<HTMLButtonElement>('thread-pin').disabled = $<HTMLButtonElement>('thread-rename').disabled = disabled;
  $<HTMLButtonElement>('thread-archive').disabled = $<HTMLButtonElement>('thread-delete').disabled = disabled || running;
  $('research-detail').hidden = !current?.session.research;
}

type SessionOperation = { operation: 'pin'; pinned: boolean } | { operation: 'rename'; title: string }
  | { operation: 'archive' | 'delete' };

async function manageSession(sessionId: string, change: SessionOperation) {
  if (!channel || !connected) throw new Error('原主机暂时未连接。');
  if (selected?.id !== sessionId || !current?.canManage || managingSession) return;
  managingSession = true;
  updateThreadMenu();
  setFeedback('');
  try {
    const result = await channel.call<{ session?: Session }>({ action: 'manage-session', sessionId, ...change });
    if (selected?.id !== sessionId || !current) return;
    if (change.operation === 'archive' || change.operation === 'delete') {
      if (change.operation === 'delete' && sheet.open) sheet.close();
      sessions = sessions.filter(session => session.id !== sessionId);
      recovery?.drafts.delete(sessionId);
      files.delete(sessionId);
      backToList();
    } else if (result.session) {
      selected = { ...selected, ...result.session };
      current.session = { ...current.session, ...result.session };
      sessions = sessions.map(session => session.id === sessionId ? { ...session, ...result.session } : session);
      $('title').textContent = result.session.title;
    }
  } finally {
    managingSession = false;
    updateThreadMenu();
  }
}

function showSessionChange(operation: 'rename' | 'delete') {
  if (!current?.canManage) return;
  const { id, title } = current.session;
  const rename = operation === 'rename';
  const form = el('form', '', 'thread-edit-form');
  const name = el('input', '');
  name.setAttribute('aria-label', '会话名称');
  name.value = title;
  name.maxLength = 180;
  name.required = true;
  const submit = el('button', rename ? '保存名称' : '删除会话', rename ? 'primary' : 'primary thread-delete-confirm');
  submit.type = 'submit';
  const feedback = el('p', '', 'caption');
  feedback.setAttribute('role', 'status');
  if (rename) form.append(name);
  const controls = el('div', '', 'thread-dialog-actions');
  if (!rename) {
    const cancel = el('button', '取消', 'attachment-action');
    cancel.type = 'button';
    cancel.addEventListener('click', () => sheet.close());
    controls.append(cancel);
  }
  controls.append(submit);
  form.append(controls, feedback);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const next = name.value.trim();
    if (rename && !next) return;
    submit.disabled = true;
    try {
      await manageSession(id, rename ? { operation, title: next } : { operation });
      if (form.isConnected && sheet.open) sheet.close();
    } catch (error) { feedback.textContent = errorText(error); }
    finally { submit.disabled = false; }
  });
  if (rename) {
    showSheet('重命名会话', form);
    name.focus();
    name.select();
  } else {
    showSheet('删除会话', el('p', '将永久删除「' + title + '」及其聊天记录。', 'sheet-note'), form);
  }
}

$('thread-tools-toggle').addEventListener('click', () => setThreadMenu($('thread-menu').hidden));
for (const event of ['pointerdown', 'focusin']) {
  document.addEventListener(event, event => {
    if (!$('thread-menu').hidden && event.target instanceof Node && !$('thread-tools').contains(event.target)) setThreadMenu(false);
  });
}
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || $('thread-menu').hidden) return;
  event.preventDefault();
  setThreadMenu(false);
  $('thread-tools-toggle').focus();
});
$('thread-menu').querySelector('a')?.addEventListener('click', () => setThreadMenu(false));
$('thread-pin').addEventListener('click', () => {
  if (!current) return;
  setThreadMenu(false);
  void manageSession(current.session.id, { operation: 'pin', pinned: !current.session.pinned }).catch(error => setFeedback(errorText(error)));
});
$('thread-rename').addEventListener('click', () => showSessionChange('rename'));
$('thread-archive').addEventListener('click', () => {
  if (!current) return;
  setThreadMenu(false);
  void manageSession(current.session.id, { operation: 'archive' }).catch(error => setFeedback(errorText(error)));
});
$('thread-delete').addEventListener('click', () => showSessionChange('delete'));

$('filter').addEventListener('click', () => {
  showSheet('分组方式', ...(['project', 'date', 'status'] as const).map(value =>
    option(groupNames[value], grouping === value, () => {
      grouping = value;
      try { localStorage.setItem('clab-connect-grouping', value); } catch { /* Session only. */ }
      renderList();
    })));
});
$('connection').addEventListener('click', () => {
  if (direct) { void switchTab('profile'); return; }
  const prefix = 'clab-connect-device-';
  let hosts: string[] = [];
  try { hosts = Object.keys(localStorage).filter(key => key.startsWith(prefix) && connectId.test(key.slice(prefix.length)) && savedDevice(key)); }
  catch { /* Some browsers only permit session-only pairing. */ }
  const devices = hosts.map(key => {
    const id = key.slice(prefix.length);
    return option('主机 ' + id.slice(-8), id === host, () => {
      // Use a clean page and this host's own saved credential. Never transfer the
      // current host's task, conversation, invitation or draft to another host.
      location.assign('/?host=' + id);
    }, id === host || submitting);
  });
  showSheet('连接与设备', el('p', connected ? temporaryDevice ? '原主机在线，关闭网页后需重新扫码。' : '原主机在线' : '原主机尚未连接', 'sheet-note'),
    option(connected ? '刷新会话' : '重新连接', false, () => void (connected ? refresh() : connect())),
    el('p', '切换已配对主机。添加主机请扫描该主机的配对码。', 'sheet-note'), ...devices);
});
$('new-chat').addEventListener('click', () => void showNewChat());
$('research-detail').addEventListener('click', () => {
  const research = current?.research;
  const id = selected?.id;
  if (!research || !id) return;
  const status = research.steering ? '正在切换方向' : research.active ? '研究进行中' :
    research.status === 'complete' ? '研究已完成' : '研究任务';
  const content: Node[] = [el('p', status, 'sheet-note')];
  if (research.goal) content.push(el('p', research.goal, 'sheet-note'));
  if (research.pending) content.push(el('p', research.pending + ' 项任务排队', 'caption'));
  if (research.active && !research.steering) content.push(option('纠正方向', false, () => showResearchCorrection(id), false, false));
  showSheet('研究详情', ...content);
});

function showResearchCorrection(id: string) {
  const form = document.createElement('form');
  form.className = 'research-correction';
  const direction = document.createElement('textarea');
  direction.required = true;
  direction.maxLength = 20000;
  direction.rows = 3;
  direction.setAttribute('aria-label', '新的研究方向');
  direction.placeholder = '输入新的研究方向';
  const submit = el('button', '提交纠正方向', 'primary') as HTMLButtonElement;
  const feedback = el('p', '', 'caption');
  feedback.setAttribute('role', 'status');
  form.append(direction, submit, feedback);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!direction.value.trim() || selected?.id !== id || !connected || !channel || submitting) return;
    submitting = submit.disabled = true;
    updateComposer();
    try {
      await channel.call({ action: 'follow-up', sessionId: id, text: direction.value, mode: 'steer' });
      if (selected?.id === id) {
        if (form.isConnected) sheet.close();
        setFeedback('已提交方向修正。');
        void refresh();
      }
    } catch (error) {
      feedback.textContent = errorText(error);
    } finally {
      submitting = submit.disabled = false;
      updateComposer();
    }
  });
  showSheet('纠正方向', el('p', '提交后，本轮研究会按新方向重新规划。', 'sheet-note'), form);
}
$('thread-location').addEventListener('click', () => {
  if (!current) return;
  const { title, cwd, kind } = current.session;
  const location = cwd === undefined ? '原主机尚未提供完整路径' : cwd ||
    (kind === 'group' ? '未绑定，可在电脑的群聊设置中选择。' : '未绑定');
  showSheet('会话位置', el('h3', '聊天记录'), el('p', '原主机的 Clab → ' + (title || '未命名会话'), 'sheet-note'),
    el('h3', '工作文件夹'), el('p', location, 'sheet-note'));
});
async function decideAssignment(decision: AssignmentDecision) {
  const proposal = current?.research?.proposal;
  const id = selected?.id;
  if (!id || !proposal || !channel || !connected || submitting) return;
  submitting = true;
  setFeedback('');
  updateComposer();
  try {
    const result = await channel.call<{ proposal: ResearchAssignmentProposal | null }>({
      action: 'assignment-decision', sessionId: id, proposalId: proposal.id, decision,
    });
    if (selected?.id === id && current?.research) {
      current.research.proposal = result.proposal;
      setFeedback(decision === 'accept' ? '已设为本群默认。' : '已取消分工变更。');
    }
  } catch (error) {
    if (selected?.id === id) setFeedback(errorText(error));
  } finally {
    submitting = false;
    updateComposer();
    if (selected?.id === id) void refresh();
  }
}
$('assignment-accept').addEventListener('click', () => void decideAssignment('accept'));
$('assignment-dismiss').addEventListener('click', () => void decideAssignment('dismiss'));
sheet.addEventListener('close', () => {
  if (recovery?.taskId) {
    recovery.taskId = undefined;
    recovery.save();
  }
  if (url.searchParams.has('task') && !direct) {
    url.searchParams.delete('task');
    history.replaceState(null, '', url);
  }
  if (!selected && $('sheet-title').textContent === '项目任务' && (tab === 'tasks' || tab === 'attention')) void switchTab(tab);
});
$('close-sheet').addEventListener('click', () => sheet.close());
sheet.addEventListener('close', () => {
  clearDeliveryUrls();
  attachmentPreview?.abort();
  attachmentPreview = undefined;
  $('sheet-content').replaceChildren();
});
sheet.addEventListener('click', event => {
  if (event.target !== sheet) return;
  const b = sheet.getBoundingClientRect();
  if (event.clientX < b.left || event.clientX > b.right || event.clientY < b.top || event.clientY > b.bottom) sheet.close();
});
$('toggle-search').addEventListener('click', () => {
  const opening = $('search-box').hidden;
  $('search-box').hidden = !opening;
  $('toggle-search').setAttribute('aria-expanded', String(opening));
  if (opening) search.focus();
  else { search.value = ''; renderList(); void refresh(); }
});
search.addEventListener('input', () => {
  renderList();
  clearTimeout(searchTimer);
  const sync = () => { if (refreshing) searchTimer = setTimeout(sync, 150); else void refresh(); };
  searchTimer = setTimeout(sync, 250);
});
$('all-sessions').addEventListener('click', () => { activeOnly = false; renderList(); });
$('active-sessions').addEventListener('click', () => { activeOnly = true; renderList(); });
$('back').addEventListener('click', backToList);
$('retry').addEventListener('click', () => void connect());

$('thread-attention').addEventListener('click', () => void showAttention());
$('earlier').addEventListener('click', () => void loadEarlier());
$('latest').addEventListener('click', jumpToLatest);
// Resizing can rewrap many lines before a resize handler can measure the old
// bottom gap. Follow the last scroll decision, including while crossing panes.
new ResizeObserver(() => {
  if (selected && current && $('latest').hidden) jumpToLatest();
}).observe(scroller);
scroller.addEventListener('scroll', () => {
  if (!selected) return;
  const at = scroller.scrollTop;
  if (at < previousScroll && at < 36) void loadEarlier();
  previousScroll = at;
  $('latest').hidden = nearBottom();
}, { passive: true });
function saveDraft(filesChanged = false) {
  if (!selected || !recovery) return;
  const id = selected.id;
  const draft = recovery.drafts.get(id);
  const attached = !!files.get(id)?.length || (!filesChanged && draft?.files);
  if (!recovery.update(id, { text: text.value, files: attached, pending: draft?.pending })) {
    setFeedback('当前浏览器仅能在此页面保留草稿。');
  }
}

function acknowledge(id: string, pending: PendingSend, queued: boolean) {
  if (!recovery) return;
  const draft = recovery.drafts.get(id);
  if (draft?.pending && draft.pending.messageId !== pending.messageId) return;
  const remaining = draft?.text === pending.value ? '' : draft?.text ?? '';
  if (pending.attached) files.delete(id);
  recovery.update(id, { text: remaining, files: !!files.get(id)?.length });
  listStamp = '';
  if (selected?.id !== id) { renderList(); return; }
  if (text.value === pending.value) text.value = '';
  chosenModel = member = '';
  renderFiles();
  resizeInput();
  setFeedback(queued ? pending.queue ? '已排队，本轮结束后发送。' : '已加入研究队列。' : '原主机已接收。');
  jumpToLatest();
}

async function checkReceipt(manual = false, rejection?: string) {
  const id = selected?.id;
  const pending = id && recovery?.drafts.get(id)?.pending;
  const target = channel;
  if (!id || !pending || !target || !connected || checking) return;
  const valid = () => selected?.id === id && channel === target &&
    recovery?.drafts.get(id)?.pending?.messageId === pending.messageId;
  checking = pending.messageId;
  setFeedback('正在核对回执，不会重新发送。');
  updateComposer();
  try {
    const result = await target.call<{ status: string }>({ action: 'message-receipt', sessionId: id, messageId: pending.messageId });
    if (!valid()) return;
    if (result.status === 'accepted' || result.status === 'queued') {
      acknowledge(id, pending, result.status === 'queued');
      void refresh();
    } else if (result.status === 'pending') {
      setFeedback('原主机仍在接收，请稍后再核对。');
    } else if (rejection && result.status === 'missing') {
      const draft = recovery!.drafts.get(id)!;
      recovery!.update(id, { ...draft, pending: undefined });
      setFeedback(rejection);
    } else {
      setFeedback('尚未确认是否送达。草稿已保留，请先查看原会话和队列。');
      if (manual) showSheet('核对发送回执',
        el('p', '原主机尚无可用回执。请核对会话和队列，避免重复发送。', 'sheet-note'),
        el('p', pending.value || '含附件的消息', 'sheet-note'),
        option('我已核对，保留草稿', false, () => {
          if (!valid()) return;
          const draft = recovery!.drafts.get(id)!;
          const retryId = !pending.attached && draft.text === pending.value ? pending.messageId : undefined;
          recovery!.update(id, { ...draft, pending: undefined, retryId });
          setFeedback('已保留草稿，没有再次发送。');
          updateComposer();
        }),
        option('稍后再核对', false, () => {}));
    }
  } catch {
    if (valid()) setFeedback('还没收到回执，连接恢复后可以再次核对。');
  } finally {
    checking = undefined;
    updateComposer();
  }
}

$('receipt-check').onclick = () => void checkReceipt(true);
$('discard-files').onclick = () => {
  saveDraft(true);
  setFeedback('已移除附件。');
  updateComposer();
};
text.addEventListener('input', () => {
  saveDraft();
  resizeInput(); updateComposer();
});
composer.addEventListener('submit', async event => {
  event.preventDefault();
  if (send.disabled || !selected || !channel || !recovery) return;
  const id = selected.id;
  const value = text.value;
  const queueOnOlderHost = !current?.research?.automaticSend && researchWillQueue(current);
  const action = queueOnOlderHost ? 'follow-up' : 'send';
  const mode = queueOnOlderHost ? 'queue' : current?.runId && current.session.running && !current.research ? 'queue-direct' : 'auto';
  const attached = files.get(id) ?? [];
  const pending = { messageId: recovery.drafts.get(id)?.retryId ?? uuidv4(), value,
    attached: !!attached.length, queue: mode === 'queue-direct' };
  const tracked = current?.receipts && action === 'send';
  let dispatched = false;
  submitting = true;
  updateComposer();
  setFeedback('正在提交…');
  try {
    const target = channel;
    const options = { model: chosenModel, member, runId: current?.runId, messageId: pending.messageId };
    const batch = attached.length ? await uploadBatch(target, id, attached) : undefined;
    if (target !== channel || !connected) throw new Error('连接已断开，尚未发送。');
    if (tracked) recovery.update(id, { text: recovery.drafts.get(id)?.text ?? value, files: pending.attached, pending });
    dispatched = true;
    const result = await target.call<{ queued?: boolean }>({ action, sessionId: id, text: value.trim() || '请查看以下附件', mode, ...options, batch });
    acknowledge(id, pending, result?.queued ?? queueOnOlderHost);
    void refresh();
  } catch (error) {
    if (selected?.id === id) {
      if (tracked && dispatched) {
        setFeedback('还没收到回执，恢复连接后将核对，不会自动重发。');
        if (connected) await checkReceipt(false, error instanceof HostRejection ? error.message : undefined);
      } else setFeedback(errorText(error));
    }
  } finally {
    submitting = false;
    updateComposer();
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void (connected ? refresh() : connect());
});
window.addEventListener('online', () => { if (!document.hidden) void (connected ? refresh() : connect()); });
window.addEventListener('offline', () => {
  clearTimeout(retry);
  channel?.socket.close();
});
window.visualViewport?.addEventListener('resize', () => {
  const viewport = window.visualViewport;
  if (!viewport || viewport.scale !== 1) return;
  const atEnd = !!selected && nearBottom();
  document.documentElement.style.setProperty('--app-height', Math.round(viewport.height) + 'px');
  if (atEnd) jumpToLatest();
});
setInterval(() => { if (!document.hidden && connected) void refresh(); }, 5000);
void connect();

