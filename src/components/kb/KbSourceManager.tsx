import { useRef, useState } from 'react';
import { AlertTriangle, Check } from 'lucide-react';
import { EnumSelect } from '../EnumSelect';
import { hasNativeDialogs, localFilePath, pickDirectory } from '../../workspace';
import { useTranslation, type MessageKey } from '../../i18n';
import { formatTime } from './format';
import { addKnowledgeSource, indexKnowledgeSource, isSourceIndexing, removeKnowledgeSource } from './kbApi';
import type { KnowledgeBinding } from './types';

interface Props {
  sources: KnowledgeBinding[];
  onRefresh: () => void;
  onRemove: (id: string) => void;
}

const SOURCE_KINDS = ['papers', 'zotero', 'folder', 'obsidian', 'notion', 'endnote', 'mendeley', 'citavi', 'paper-archive'] as const;
const KIND_LABEL: Record<string, MessageKey> = {
  papers: 'settings.kb.kind.papers',
  zotero: 'settings.kb.kind.zotero',
  folder: 'settings.kb.kind.folder',
  obsidian: 'settings.kb.kind.obsidian',
  notion: 'settings.kb.kind.notion',
  endnote: 'settings.kb.kind.endnote',
  mendeley: 'settings.kb.kind.mendeley',
  citavi: 'settings.kb.kind.citavi',
  'paper-archive': 'settings.kb.kind.papers',
};
KIND_LABEL['paper-archive'] = 'settings.kb.kind.paperArchive';

type Feedback = { kind: 'ok' | 'err'; text: string };

export function KbSourceManager({ sources, onRefresh, onRemove }: Props) {
  const { t } = useTranslation();
  const [kind, setKind] = useState('papers');
  const [path, setPath] = useState('');
  const [label, setLabel] = useState('');
  const [adding, setAdding] = useState(false);
  const [confirmId, setConfirmId] = useState('');
  const [removing, setRemoving] = useState('');
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const directoryOnly = kind === 'obsidian' || kind === 'folder';
  const kindLabel = (value: string) => KIND_LABEL[value] ? t(KIND_LABEL[value]) : value;
  const errorText = (error: unknown) =>
    error instanceof Error && error.message ? error.message : t('settings.kb.actionFailed');

  async function add() {
    if (!path.trim() || adding) return;
    setAdding(true);
    try {
      const result = await addKnowledgeSource({ kind, path: path.trim(), label: label.trim() || undefined });
      setPath('');
      setLabel('');
      setFeedback({ kind: 'ok', text: t('settings.kb.added', { label: result.source.label }) });
      onRefresh();
    } catch (e) {
      setFeedback({ kind: 'err', text: errorText(e) });
    } finally {
      setAdding(false);
    }
  }

  async function update(source: KnowledgeBinding) {
    const job = indexKnowledgeSource(source.id);
    setFeedback({ kind: 'ok', text: t('settings.kb.indexing', { label: source.label }) });
    try {
      const { source: updated } = await job;
      setFeedback({ kind: 'ok', text: t('settings.kb.indexed', { label: updated.label, count: updated.documents }) });
    } catch (e) {
      setFeedback({ kind: 'err', text: errorText(e) });
    }
  }

  async function remove(source: KnowledgeBinding) {
    setRemoving(source.id);
    try {
      await removeKnowledgeSource(source.id);
      setConfirmId('');
      onRemove(source.id);
      setFeedback({ kind: 'ok', text: t('settings.kb.unbound', { label: source.label }) });
      onRefresh();
    } catch (e) {
      setFeedback({ kind: 'err', text: errorText(e) });
    } finally {
      setRemoving('');
    }
  }

  return (
    <div className="kb-bindings">
      {sources.length === 0 && <p className="kb-settings-empty" data-kb-sources-empty>{t('settings.kb.sourcesEmpty')}</p>}
      {sources.some(source => source.indexing) && <div className="kb-settings-source-tools">
        <button type="button" className="kb-link" onClick={onRefresh}>{t('settings.kb.refreshSourceStatus')}</button>
      </div>}
      {sources.map(source => (
        <article key={source.id} className="kb-binding" data-kb-binding={source.id}>
          <div className="kb-section-head kb-binding-head">
            <b>{source.label}</b>
            <small className="kb-results-meta">{kindLabel(source.kind)}</small>
          </div>
          <p className="kb-results-meta kb-binding-path">{source.path}</p>
          <p className="kb-results-meta">{source.indexedAt
            ? t('settings.kb.indexMeta', { count: source.documents, time: formatTime(source.indexedAt) })
            : t('settings.kb.notIndexed')}</p>
          {!!source.warningCount && <details className="kb-results-meta kb-binding-warnings">
            <summary>{t('settings.kb.warnings', { count: source.warningCount })}</summary>
            {source.warnings?.map((item, index) => <p key={index}>{item}</p>)}
          </details>}
          <div className="kb-inline-actions">
            <button type="button" className="tc-btn-secondary" data-kb-source-index
              disabled={isSourceIndexing(source.id) || source.indexing || removing === source.id}
              onClick={() => void update(source)}>
              {isSourceIndexing(source.id) || source.indexing
                ? t('settings.kb.indexingAction')
                : source.indexedAt ? t('settings.kb.reindexAction') : t('settings.kb.indexAction')}
            </button>
            {confirmId === source.id ? <>
              <button type="button" className="tc-btn-secondary kb-danger-action" disabled={removing === source.id}
                onClick={() => void remove(source)}>{t('settings.kb.confirmUnbind')}</button>
              <button type="button" className="kb-link" onClick={() => setConfirmId('')}>{t('settings.kb.cancel')}</button>
            </> : <button type="button" className="kb-link" disabled={isSourceIndexing(source.id) || source.indexing}
              onClick={() => setConfirmId(source.id)}>{t('settings.kb.unbind')}</button>}
          </div>
        </article>
      ))}
      <form className="kb-binding-form" data-kb-source-form onSubmit={event => { event.preventDefault(); void add(); }}>
        <h4 className="kb-settings-subtitle">{t('settings.kb.addSourceTitle')}</h4>
        <div className="kb-binding-field">
          <span>{t('settings.kb.sourceKindLabel')}</span>
          <EnumSelect label={t('settings.kb.sourceKindLabel')} size="field" value={kind} onChange={setKind}
            options={SOURCE_KINDS.map(value => ({ value, label: kindLabel(value) }))} />
        </div>
        <label>
          {t('settings.kb.sourceNameLabel')}
          <input className="kb-input" value={label} onChange={event => setLabel(event.target.value)}
            placeholder={t('settings.kb.sourceNamePlaceholder')} />
        </label>
        <label>
          {t('settings.kb.sourcePathLabel')}
          <input className="kb-input" value={path} onChange={event => setPath(event.target.value)}
            placeholder={directoryOnly ? t('settings.kb.sourcePathPlaceholderDir') : t('settings.kb.sourcePathPlaceholderFile')} required />
        </label>
        <div className="kb-inline-actions kb-binding-actions">
          {hasNativeDialogs() && <>
            <button type="button" className="tc-btn-secondary" onClick={async () => {
              const picked = await pickDirectory();
              if (picked) setPath(picked);
            }}>{t('settings.kb.pickDirectory')}</button>
            {!directoryOnly && <>
              <input type="file" hidden ref={fileInput} onChange={event => {
                const file = event.target.files?.[0];
                if (file) {
                  const picked = localFilePath(file);
                  if (picked) setPath(picked);
                  else setFeedback({ kind: 'err', text: t('settings.kb.pathRequired') });
                }
                event.target.value = '';
              }} />
              <button type="button" className="tc-btn-secondary" onClick={() => fileInput.current?.click()}>
                {t('settings.kb.pickFile')}
              </button>
            </>}
          </>}
          <button type="submit" className="tc-btn-brand" disabled={!path.trim() || adding}>
            {adding ? t('settings.kb.addingSource') : t('settings.kb.addSource')}
          </button>
        </div>
      </form>
      {feedback && <p className={`kb-feedback${feedback.kind === 'err' ? ' is-error' : ''}`}
        data-kb-source-feedback data-kind={feedback.kind}
        role={feedback.kind === 'err' ? 'alert' : 'status'}>
        {feedback.kind === 'ok'
          ? <Check size={13} strokeWidth={1.5} aria-hidden="true" />
          : <AlertTriangle size={13} strokeWidth={1.5} aria-hidden="true" />}
        {feedback.text}
      </p>}
    </div>
  );
}
