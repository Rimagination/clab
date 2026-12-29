import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { PencilLine, Plus, Trash2 } from 'lucide-react';
import { MessagePlugin } from 'tdesign-react';
import { v4 as uuidv4 } from 'uuid';
import type { PullRequestSummary } from '../../shared/worktree-review';
import { memberBlock, type AssistantRoutingView } from '../../shared/assistant-routing';
import { api } from '../api';
import { writeDraftItem } from '../draftStorage';
import { composerTrigger, composerUsage, readSavedDrafts, savedDraftsKey, type ComposerTrigger, type SavedDraft } from '../composerActions';
import { runQuickAction, type QuickAction } from '../quickActions';
import { exampleTemplates, readPromptTemplates, type PromptTemplate } from '../promptTemplates';
import { PromptTemplateEditor } from './PromptTemplateEditor';
import { ModelAvatar } from './ModelAvatar';
import { ComposerMemberAvatar } from './GroupComposerMenu';
import { findSenderTextarea } from '../senderEdit';
import type { Model, PermissionMode, RegisteredAgent, Session } from '../types';

interface Options {
  enabled: boolean;
  en: boolean;
  group: boolean;
  assistantAgents?: RegisteredAgent[];
  permissionMode: PermissionMode;
  session?: Session;
  value: string;
  models: Model[];
  attachments: SavedDraft['attachments'];
  maxAttachments: number;
  busy: boolean;
  clearAttachments: () => void;
  mergeAttachments: (files: SavedDraft['attachments']) => void;
  replace: (start: number, end: number, text: string) => string;
  openModels: () => void;
}

type Command = QuickAction | 'mention' | 'skill' | 'pr' | 'stash' | 'drafts' | 'context' | 'template';
const commands: [Command, string, string][] = [
  ['mention', '引用文件、会话、项目或模型', 'Mention files, chats, projects or models'],
  ['skill', '使用共享技能', 'Use a shared skill'],
  ['template', '提示词模板', 'Prompt templates'],
  ['pr', '引用 GitHub PR', 'Reference a GitHub PR'],
  ['stash', '暂存当前草稿', 'Save this draft'],
  ['drafts', '查看暂存草稿', 'Browse saved drafts'],
  ['context', '查看上下文用量', 'Show context usage'],
  ['search', '全局搜索', 'Search everywhere'],
  ['reference', '引用会话', 'Reference a chat'],
  ['file', '引用文件', 'Reference a file'],
  ['project', '引用项目', 'Reference a project'],
  ['agent', '引用 Agent', 'Reference an agent'],
  ['model', '查看或切换模型', 'View or change model'],
  ['compare', '多方案对比', 'Compare solutions'],
  ['dispatch', '派发任务', 'Dispatch task'],
  ['transfer', '迁移会话与工作现场', 'Transfer chat and workspace'],
  ['workspace', '打开工作区', 'Open workspace'],
  ['worktree', '创建工作树', 'Create worktree'],
  ['branch', '创建会话分支', 'Branch this chat'],
  ['inbox', '查看「需要我」', 'Open Needs me'],
  ['tasks', '查看助理任务树', 'Assistant tasks'],
  ['new-chat', '新建对话', 'New chat'],
  ['settings', '打开设置', 'Open settings'],
];

interface Item {
  label: string;
  member?: RegisteredAgent;
  model?: Model;
  note?: string;
  title?: string;
  choose: () => void;
  edit?: () => void;
  remove?: () => void;
}

interface SkillLabel {
  name: string;
  title?: string;
  description?: string;
}

type Source = {
  routing?: AssistantRoutingView;
  skills?: SkillLabel[];
  repo?: string;
  prs?: PullRequestSummary[];
  error?: string;
};

async function read<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await api.get(url, { cache: 'no-store', signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function useSource(kind: ComposerTrigger['kind'] | undefined, session: Session | undefined, en: boolean) {
  const [source, setSource] = useState<Source>({});
  const base = session?.cwd && !session.isLocal
    ? '/api/sessions/' + encodeURIComponent(session.id) + '/workspace-git' : undefined;
  useEffect(() => {
    setSource({});
    if (kind !== '$' && kind !== '#' && kind !== '@') return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load(): Promise<Source> {
      if (kind === '@') return { routing: await read<AssistantRoutingView>('/api/assistant/routing', signal) };
      if (kind === '$') return { skills: await read<SkillLabel[]>('/api/composer/skills', signal) };
      const info = base && await read<{ github?: string }>(base + '/status', signal);
      if (!info || !info.github) return { error: en ? 'Bind this chat to a GitHub repository first.' : '请先为当前会话绑定 GitHub 仓库。' };
      return { repo: info.github, prs: await read<PullRequestSummary[]>(base + '/pull-requests', signal) };
    }
    // Skip network work when the user immediately completes a Markdown heading.
    const timer = window.setTimeout(() => {
      void load().then(result => {
        if (!signal.aborted) setSource(result);
      }).catch(() => {
        if (!signal.aborted && kind !== '@') setSource({ error: kind === '$'
          ? en ? 'Could not load shared skills.' : '共享技能加载失败。'
          : en ? 'Could not read pull requests. Check your repository and GitHub sign-in.' : '无法读取 PR，请检查仓库和 GitHub 登录状态。' });
      });
    }, kind === '#' ? 200 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [kind, base, session?.cwd, en]);
  return source;
}

function ContextUsage({ session, value, en }: Pick<Options, 'session' | 'value' | 'en'>) {
  const { context, tokens } = composerUsage(session);
  return <div className="space-y-1 px-2 pb-2 text-body" role="status">
    <p>{context
      ? context.used.toLocaleString() + ' / ' + context.size.toLocaleString() + ' tokens (' + Math.round(context.used / context.size * 100) + '%)'
      : en ? 'The agent did not report context usage.' : 'Agent 未报告上下文占用。'}</p>
    {typeof tokens === 'number' && <p>{en ? 'Last reply' : '最近一轮消耗'} {tokens.toLocaleString()} tokens</p>}
    <p>{en ? 'Draft characters' : '草稿字符数'} {Array.from(value).length.toLocaleString()}</p>
  </div>;
}

export function useComposerActions(options: Options) {
  const { enabled, en, group, session, value, models, attachments, replace } = options;
  const [active, setActive] = useState<ComposerTrigger & { text: string }>();
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<SavedDraft[]>([]);
  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const [editor, setEditor] = useState<PromptTemplate>();
  const menuRef = useRef<HTMLDivElement>(null);
  const trigger = enabled && !editor && active?.text === value ? active : undefined;
  const kind = trigger?.kind;
  // Only a leading address can dispatch a task. Ordinary @ references keep
  // their existing menu and never need to load assistant permissions.
  const addressing = trigger?.kind === '@' && !!options.assistantAgents && !value.slice(0, trigger.start).trim();
  const source = useSource(kind === '@' && !addressing ? undefined : kind, session, en);
  const draftKey = savedDraftsKey(session?.id);

  function show(text: string, marker?: ComposerTrigger) {
    setActive(marker && { ...marker, text });
    setIndex(0);
  }

  function locate(text: string, caret: number) {
    if (enabled) show(text, composerTrigger(text, caret, group));
  }

  function open() {
    const textarea = findSenderTextarea();
    const caret = textarea?.selectionStart ?? value.length;
    textarea?.focus();
    show(value, { kind: '/', start: caret, end: caret, query: '' });
  }

  function close() { setActive(undefined); }

  function insert(text: string) {
    close();
    return trigger ? replace(trigger.start, trigger.end, text) : value;
  }

  function save(list: SavedDraft[]) {
    writeDraftItem(draftKey, list.length ? JSON.stringify(list) : null);
    setDrafts(list);
    setIndex(0);
  }

  function storageError() {
    void MessagePlugin.error(en ? 'Unable to access saved drafts. Check local storage.' : '无法读写暂存草稿，请检查本地存储。');
  }

  function run(command: Command, query?: string) {
    if (!trigger) return;
    const { start, end } = trigger;
    if (command === 'mention' || command === 'skill' || command === 'pr') {
      const marker = command === 'mention' ? '@' : command === 'skill' ? '$' : '#';
      const next = insert(marker);
      show(next, { start, end: start + 1, query: '', kind: marker });
      return;
    }
    if (command === 'stash') {
      const text = (value.slice(0, start) + value.slice(end)).trimEnd();
      if (options.busy || (!text.trim() && !attachments.length)) {
        void MessagePlugin.info(options.busy ? (en ? 'Wait for the current operation to finish.' : '请等待当前操作完成。')
          : (en ? 'Write a draft or add an attachment first.' : '请先输入草稿或添加附件。'));
        return;
      }
      try {
        const files = attachments.map(({ path, name, size, kind }) => ({ path, name, size, kind }));
        save([{ id: uuidv4(), text, attachments: files }, ...readSavedDrafts(draftKey)]);
      } catch { storageError(); return; }
      close();
      replace(0, value.length, '');
      options.clearAttachments();
      void MessagePlugin.success(en ? 'Saved locally. Use /drafts to restore.' : '已暂存到本机，输入 /drafts 可恢复。');
      return;
    }
    if (command === 'drafts' || command === 'context' || command === 'template') {
      if (command === 'template') {
        try { setTemplates(readPromptTemplates()); }
        catch {
          void MessagePlugin.error(en ? 'Could not read local templates.' : '无法读取本机模板，请检查本地存储。');
          return;
        }
      }
      if (command === 'drafts') {
        try { setDrafts(readSavedDrafts(draftKey)); }
        catch { storageError(); return; }
      }
      const next = insert('');
      show(next, { start, end: start, query: '', kind: command });
      return;
    }
    const next = insert('');
    if (command === 'model') options.openModels();
    else runQuickAction(command, command === 'compare' || command === 'dispatch' ? next.trim() : query);
  }

  function restore(draft: SavedDraft) {
    if (new Set([...attachments, ...draft.attachments].map(file => file.path)).size > options.maxAttachments) {
      void MessagePlugin.info(en ? 'Too many attachments. Remove some before restoring.' : '附件数量超出上限，请先移除部分附件。');
      return;
    }
    insert(draft.text);
    options.mergeAttachments(draft.attachments);
  }

  const items: Item[] = [];
  const query = trigger?.query.toLowerCase() ?? '';
  const matches = (...values: (string | undefined)[]) => values.some(text => text?.toLowerCase().includes(query));
  let heading = en ? 'Commands' : '快捷操作';
  let empty = en ? 'No matches' : '没有匹配项';
  if (kind === '/') {
    for (const [command, zh, english] of commands) {
      if (options.assistantAgents && (command === 'worktree' || (command === 'branch' && !session?.messages.length))) continue;
      if (group && ['mention', 'model', 'agent', 'file', 'workspace', 'pr', 'worktree', 'branch', 'context'].includes(command)) continue;
      if (!command.startsWith(query) && !zh.includes(query)) continue;
      const marker = command === 'mention' ? ' @' : command === 'skill' ? ' $' : command === 'pr' ? ' #' : '';
      items.push({ label: en ? english : zh, note: '/' + command + marker, choose: () => run(command) });
    }
  } else if (trigger?.kind === '@') {
    heading = en ? 'Reference' : '引用';
    const view = source.routing;
    if (addressing && view?.policy.auto && view.policy.delegate) {
      heading = en ? 'Address or reference' : '点名或引用';
      for (const member of options.assistantAgents ?? []) {
        if (!matches(member.name, member.id)) continue;
        const row = view.agents.find(agent => agent.id === member.id);
        if (!row || memberBlock(view.policy, row, options.permissionMode)) continue;
        items.push({ member, label: member.name, note: en ? 'This turn' : '本轮点名',
          choose: () => insert('@' + member.id + ' ') });
      }
    }
    for (const action of ['file', 'reference', 'project'] as const) {
      const [, zh, english] = commands.find(command => command[0] === action)!;
      items.push({ label: en ? english : zh, note: trigger.query, choose: () => run(action, trigger.query) });
    }
    items.push({ label: en ? 'Reference an agent' : '引用 Agent', note: trigger.query, choose: () => run('agent', trigger.query) });
    for (const model of models) {
      if (model.enabled === false || !matches(model.name, model.modelId)) continue;
      items.push({ model, label: model.name || model.modelId, note: en ? 'Model' : '模型', title: model.modelId,
        choose: () => insert('@' + model.modelId + ' ') });
    }
    if (!models.length) items.push({ label: en ? 'View models' : '查看模型', choose: () => run('model') });
  } else if (kind === '$') {
    heading = en ? 'Request a shared skill' : '请求使用共享技能';
    for (const skill of source.skills ?? []) {
      if (!matches(skill.name, skill.title, skill.description)) continue;
      items.push({ label: '$' + skill.name, note: skill.title || skill.description, title: skill.description,
        choose: () => insert((en ? 'Use the $' : '请使用 $') + skill.name + (en ? ' skill ' : ' 技能 ')) });
    }
    if (!source.skills) empty = source.error ?? (en ? 'Loading skills…' : '正在加载技能…');
  } else if (kind === '#') {
    heading = en ? 'Open pull requests' : '开放的 GitHub PR';
    for (const pr of source.prs ?? []) {
      if (!matches(String(pr.number), pr.title, pr.headRefName)) continue;
      items.push({ label: '#' + pr.number + ' ' + pr.title, note: pr.headRefName,
        choose: () => insert('https://github.com/' + source.repo + '/pull/' + pr.number + ' ') });
    }
    if (!source.prs) empty = source.error ?? (en ? 'Loading pull requests…' : '正在加载 PR…');
  } else if (kind === 'template') {
    heading = en ? 'Prompt templates' : '提示词模板';
    for (const template of [...templates, ...exampleTemplates(en)]) {
      const { id, name, systemPrompt } = template;
      if (!matches(name, systemPrompt)) continue;
      items.push({
        label: name, note: systemPrompt, title: systemPrompt,
        choose: () => systemPrompt.trim() ? insert(systemPrompt) : setEditor(template),
        edit: id ? () => setEditor(template) : undefined,
      });
    }
  } else if (kind === 'drafts') {
    heading = en ? 'Saved locally in this chat' : '当前会话的本机暂存草稿';
    empty = en ? 'No saved drafts. Use /stash to save one.' : '还没有暂存草稿，输入 /stash 可暂存。';
    for (const draft of drafts) {
      items.push({ label: draft.text || draft.attachments[0]?.name, note: draft.attachments.length
        ? String(draft.attachments.length) + (en ? ' files' : ' 个附件') : undefined,
        choose: () => restore(draft), remove: () => {
          try { save(readSavedDrafts(draftKey).filter(item => item.id !== draft.id)); }
          catch { storageError(); }
        } });
    }
  } else if (kind === 'context') heading = en ? 'Context usage' : '上下文用量';

  // Unmatched /commands belong to the underlying agent. Never capture their Enter.
  const visible = !!trigger && (kind !== '/' || items.length > 0);
  useEffect(() => {
    if (kind !== 'template') return;
    // ChatSender re-emits its textarea value on blur. Let it apply the edit first.
    const frame = requestAnimationFrame(() => menuRef.current?.querySelector('input')?.focus());
    return () => cancelAnimationFrame(frame);
  }, [kind]);
  useEffect(() => {
    if (!visible) return;
    const outside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [visible]);
  useEffect(() => {
    menuRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [index, trigger, items.length]);

  function keyDown(event: KeyboardEvent): boolean {
    if (!visible) return false;
    const searching = kind === 'template' && event.target instanceof HTMLInputElement;
    if (kind === 'template' && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      findSenderTextarea()?.focus();
      return true;
    }
    if (!searching && !event.nativeEvent.composedPath().some(node => node instanceof HTMLTextAreaElement)) return false;
    if (searching && ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab'].includes(event.key)) return false;
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { close(); return false; }
    if (!['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp'].includes(event.key) ||
      event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
    if (event.key === 'Tab' && !items.length) { close(); return false; }
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape' || kind === 'context') close();
    else if (event.key === 'Enter' || event.key === 'Tab') items[index]?.choose();
    else if (items.length) setIndex((index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
    return true;
  }

  const menu = visible && <div className="group-composer-menu" ref={menuRef} data-composer-actions={kind}>
    <div className="group-composer-menu-heading">{heading}<span className="ml-auto">Esc</span></div>
    {trigger?.kind === 'template' && <input className="group-composer-search tc-input"
      aria-label={en ? 'Search templates' : '搜索模板'} placeholder={en ? 'Search templates' : '搜索模板'}
      value={trigger.query} onChange={event => show(value, { ...trigger, query: event.target.value })} />}
    {kind === 'context' ? <ContextUsage session={session} value={value} en={en} /> :
      items.length ? <div className="group-composer-menu-scroll" role="listbox" aria-label={heading}>
        {items.map((item, i) => <div key={i} className="flex items-center">
          <button type="button" role="option" className="group-composer-option min-w-0" title={item.title || item.label}
            aria-selected={index === i} onPointerDown={event => event.preventDefault()} onClick={item.choose}>
            {item.member && <ComposerMemberAvatar member={item.member} size={18} />}
            {item.model && <ModelAvatar agentId={session?.agentId} id={item.model.modelId} name={item.model.name} provider={item.model.providerName} size={18} />}
            <span>{item.label}</span>
            {item.note && <small>{item.note}</small>}
          </button>
          {item.edit && <button type="button" className="tc-icon-btn size-8 shrink-0"
            title={en ? 'Edit template' : '编辑模板'} aria-label={(en ? 'Edit ' : '编辑') + item.label}
            onClick={item.edit}><PencilLine size={14} /></button>}
          {item.remove && <button type="button" className="tc-icon-btn size-8 shrink-0"
            title={en ? 'Delete saved draft' : '删除暂存草稿'} aria-label={en ? 'Delete saved draft' : '删除暂存草稿'}
            onPointerDown={event => event.preventDefault()} onClick={item.remove}><Trash2 size={14} /></button>}
        </div>)}
      </div> : <div className="group-composer-menu-heading" role="status">{empty}</div>}
    {kind === 'template' && <button type="button" className="group-composer-option shrink-0"
      onClick={() => setEditor({ name: '', systemPrompt: value.trim() })}>
      <Plus size={14} />
      {value.trim() ? (en ? 'Save draft as template' : '将草稿存为模板') : (en ? 'New template' : '新建模板')}
    </button>}
  </div>;
  const dialog = editor && <PromptTemplateEditor template={editor} en={en} onClose={() => setEditor(undefined)}
    onChange={rows => {
      setTemplates(rows);
      setEditor(undefined);
      if (active) show(value, { ...active, query: '' });
    }} />;
  return { open, close, locate, menu, dialog, keyDown, visible: visible || !!editor };
}
