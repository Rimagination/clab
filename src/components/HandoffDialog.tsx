import { modelName } from '../modelPresentation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Check, ChevronDown, Folder, Forward, Loader2, MessagesSquare, Search } from 'lucide-react';
import { AgentAvatar } from './AgentAvatar';
import { FeatureDialog } from './FeatureDialog';
import { useTranslation } from '../i18n';
import { api } from '../api';
import type { Model, RegisteredAgent, Session } from '../types';
import './handoff-dialog.css';

export type ForwardRecipient = { kind: 'agent' | 'session'; id: string };

const RECENTS_KEY = 'clab:forward-recipients';

export function HandoffDialog({ source, messageId, sessions, agents, onClose, onSend }: {
  source: Session;
  messageId?: string;
  sessions: Session[];
  agents: RegisteredAgent[];
  onClose: () => void;
  onSend: (recipient: ForwardRecipient, prompt: string, model?: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<ForwardRecipient['kind']>('agent');
  const [keyword, setKeyword] = useState('');
  const [recipient, setRecipient] = useState<ForwardRecipient>();
  const [catalog, setCatalog] = useState<{ agentId: string; models: Model[]; defaultModel?: string }>();
  const [model, setModel] = useState<string>();
  const [prompt, setPrompt] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const instruction = useRef<HTMLTextAreaElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [recents] = useState(() => (localStorage.getItem(RECENTS_KEY) || '').split('\n'));
  const selectedAgentId = recipient?.kind === 'agent' ? recipient.id : undefined;
  const currentCatalog = catalog?.agentId === selectedAgentId ? catalog : undefined;
  const selectedMessage = messageId ? source.messages.find(message => message.id === messageId) : undefined;
  useEffect(() => {
    if (!selectedAgentId) return;
    const controller = new AbortController();
    api.get(`/api/agents/${encodeURIComponent(selectedAgentId)}/models`, { signal: controller.signal })
      .then(async res => {
        if (!res.ok) return;
        const data = await res.json();
        if (controller.signal.aborted) return;
        setCatalog({ agentId: selectedAgentId,
          models: data.selectable === false || !Array.isArray(data.models) ? [] :
            (data.models as Model[]).filter(model => model.enabled !== false).map(m => ({ ...m, name: modelName(m.modelId, m.name) })),
          defaultModel: data.defaultModel,
        });
      }).catch(() => undefined);
    return () => controller.abort();
  }, [selectedAgentId]);
  const matches = useMemo(() => {
    const term = keyword.trim().toLocaleLowerCase();
    const candidates = kind === 'agent'
      ? agents.filter(agent => agent.status.availability === 'ready').map(agent => ({ id: agent.id, title: agent.name, agent }))
      : sessions.filter(s => (s.kind === 'group' || s.agentId) && !s.isLocal && !s.archivedAt && s.id !== source.id)
        .map(s => ({ id: s.id, title: s.title, agent: undefined }));
    const rank = (id: string) => {
      const index = recents.indexOf(`${kind}:${id}`);
      return index < 0 ? recents.length : index;
    };
    return candidates.filter(row => `${row.title} ${row.id}`.toLocaleLowerCase().includes(term))
      .sort((a, b) => rank(a.id) - rank(b.id));
  }, [agents, kind, keyword, recents, sessions, source.id]);

  async function send() {
    if (!recipient || pending) return;
    setPending(true);
    setError('');
    try {
      await onSend(recipient, prompt, model);
    } catch (error) {
      setError(error instanceof Error ? error.message : t('handoff.failed'));
      setPending(false);
      return;
    }
    const key = `${recipient.kind}:${recipient.id}`;
    try { localStorage.setItem(RECENTS_KEY, [key, ...recents.filter(id => id && id !== key)].slice(0, 8).join('\n')); }
    finally { onClose(); }
  }

  return <FeatureDialog title={t(messageId ? 'handoff.forwardMessage' : 'chat.handoff')}
    width={648} onClose={() => { if (!pending) onClose(); }} closeOnEscape={!pending} anchor="data-handoff-dialog">
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={event => { event.preventDefault(); void send(); }}>
      <div className="clab-feature-body handoff-body">
        <div className="handoff-source">
          <span className="handoff-source-icon"><Forward size={19} aria-hidden="true" /></span>
          <div className="min-w-0">
            <p>{t('handoff.source')}</p>
            <strong title={source.title}>{source.title}</strong>
            {selectedMessage?.content.trim() && <blockquote className="line-clamp-2">{selectedMessage.content.trim()}</blockquote>}
          </div>
        </div>
        <div className="handoff-grid">
          <section className="handoff-targets" aria-label={t('handoff.recipient')}>
            <h3>{t('handoff.recipient')}</h3>
            <div className="handoff-switch" role="group" aria-label={t('handoff.recipient')}>
              {(['agent', 'session'] as const).map(value => <button key={value} type="button" disabled={pending}
                aria-pressed={kind === value}
                onClick={() => {
                  if (kind === value) return;
                  setKind(value); setKeyword(''); setRecipient(undefined); setModel(undefined); setError(''); search.current?.focus();
                }}>
                {value === 'agent' ? <Bot size={15} aria-hidden="true" /> : <MessagesSquare size={15} aria-hidden="true" />}
                {t(value === 'agent' ? 'handoff.newAgentChat' : 'handoff.existingChat')}
              </button>)}
            </div>
            <div className="tc-input handoff-search">
              <Search size={15} className="shrink-0 text-[var(--td-text-color-secondary)]" aria-hidden="true" />
              <input ref={search} value={keyword} onChange={event => setKeyword(event.target.value)}
                aria-label={t('handoff.search')} placeholder={t('handoff.search')} disabled={pending}
                onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
                className="min-w-0 flex-1 bg-transparent outline-none" data-handoff-search />
            </div>
            <div className="handoff-options" role="group" aria-label={t('handoff.recipient')}>
              {matches.map(option => {
                const selected = recipient?.kind === kind && recipient.id === option.id;
                return <button key={option.id} type="button" disabled={pending} aria-pressed={selected} data-handoff-option={option.id}
                  className="handoff-option"
                  onClick={() => {
                    if (!selected) { setRecipient({ kind, id: option.id }); setModel(undefined); }
                    setError(''); instruction.current?.focus();
                  }}>
                  {option.agent ? <AgentAvatar id={option.id} name={option.title} src={option.agent.logoUrl}
                    icon={option.agent.icon} color={option.agent.color} tileSize={24} /> :
                    <span className="handoff-chat-icon"><MessagesSquare size={14} aria-hidden="true" /></span>}
                  <span className="flex-1 truncate" title={option.title}>{option.title}</span>
                  {selected && <span className="handoff-check"><Check size={13} aria-hidden="true" /></span>}
                </button>;
              })}
              {!matches.length && <p className="px-2 py-2 text-caption text-[var(--td-text-color-secondary)]">{t('handoff.noCandidate')}</p>}
            </div>
          </section>
          <div className="handoff-instruction">
            <label>
              <strong>{t('handoff.instruction')}</strong>
              <textarea ref={instruction} value={prompt} onChange={event => setPrompt(event.target.value)}
                placeholder={t('handoff.promptPlaceholder')} disabled={pending} rows={3}
                onKeyDown={event => {
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                className="tc-input" />
            </label>
            {currentCatalog && currentCatalog.models.length > 0 && <details key={selectedAgentId} className="text-caption">
              <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-md px-2 py-1 hover:bg-[var(--tc-fill-hover)]">
                {currentCatalog.models.find(option => option.modelId === (model ?? currentCatalog.defaultModel))?.name || t('handoff.defaultModel')}
                <ChevronDown size={13} aria-hidden="true" />
              </summary>
              <div className="mt-1 max-h-32 overflow-auto border-l border-[var(--tc-edge)] pl-2">
                {[{ modelId: '', name: t('handoff.defaultModel') }, ...currentCatalog.models].map(option => <button
                  key={option.modelId} type="button" disabled={pending} aria-pressed={(model ?? '') === option.modelId}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left hover:bg-[var(--tc-fill-hover)] aria-pressed:bg-[var(--tc-fill-selected)]"
                  onClick={event => { setModel(option.modelId || undefined); event.currentTarget.closest('details')?.removeAttribute('open'); }}>
                  <span className="truncate">{option.name}</span>
                  {(model ?? '') === option.modelId && <Check size={14} aria-hidden="true" />}
                </button>)}
              </div>
            </details>}
            {kind === 'agent' && source.cwd && <div className="flex min-w-0 items-center gap-2 text-caption text-[var(--td-text-color-secondary)]" title={source.cwd}>
              <Folder size={14} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{source.cwd}</span>
            </div>}
          </div>
        </div>
        {error && <p role="alert" className="text-body text-[var(--td-error-color)]" data-handoff-error>{error}</p>}
      </div>
      <div className="clab-feature-footer handoff-footer">
        <button type="button" onClick={onClose} disabled={pending} className="tc-btn-secondary">{t('handoff.cancel')}</button>
        <button type="submit" disabled={pending || !recipient} className="tc-btn-brand inline-flex items-center gap-1.5">
          {pending ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Forward size={14} aria-hidden="true" />}
          {t('handoff.send')}
        </button>
      </div>
    </form>
  </FeatureDialog>;
}
