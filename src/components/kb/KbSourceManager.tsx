import { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronLeft, Plus } from 'lucide-react';
import { SettingDisclosure } from '../SettingDisclosure';
import { KbSourceCatalog, SourceIcon, sourceNamePlaceholder, useSourceName, type SourceKind } from './KbSourceCatalog';
import { hasNativeDialogs, localFilePath, pickDirectory } from '../../workspace';
import { useTranslation } from '../../i18n';
import { formatTime } from './format';
import { addKnowledgeSource, indexKnowledgeSource, isSourceIndexing, pauseKnowledgeSource, removeKnowledgeSource } from './kbApi';
import type { KnowledgeBinding } from './types';
import { AssistantHandoffButton } from '../AssistantHandoff';
import { FeishuAccess, OneNoteSections } from './NoteSourceFields';
import { FeishuDocumentPicker } from './FeishuDocumentPicker';
import { dismissFeishuBatch, indexFeishuDocuments, needsFeishuIndex, useFeishuIndexBatch } from './feishuIndexBatch';
import { feishuDocument, type FeishuDocumentItem } from '../../../shared/knowledge-notes';

interface Props {
  sources: KnowledgeBinding[];
  onRefresh: () => void;
  onRemove: (id: string) => void;
}

type Feedback = { kind: 'ok' | 'err'; text: string; failedSource?: string };

export function KbSourceManager({ sources, onRefresh, onRemove }: Props) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<SourceKind>();
  const [addingDocument, setAddingDocument] = useState(false);
  const [pasteLink, setPasteLink] = useState(false);
  const sourceFormId = useId();
  const connecting = kind === 'feishu' && !addingDocument;
  const [pausing, setPausing] = useState('');
  const [addedId, setAddedId] = useState('');
  const pathInput = useRef<HTMLInputElement>(null);
  const home = useRef<HTMLDivElement>(null);
  const lastChoice = useRef<HTMLButtonElement | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState('');
  const [label, setLabel] = useState('');
  const [adding, setAdding] = useState(false);
  const [confirmId, setConfirmId] = useState('');
  const [removing, setRemoving] = useState('');
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [recentDocs, setRecentDocs] = useState<string[]>([]);
  const batch = useFeishuIndexBatch();
  const processed = batch.completed.length + batch.failed.length;
  const eligible = sources.filter(source => needsFeishuIndex(source) && source.id !== removing && source.id !== confirmId);
  const failedDocs = eligible.filter(source => batch.failed.includes(source.id));
  const recentPending = eligible.filter(source => recentDocs.includes(source.id));
  const targets = recentPending.length ? recentPending : eligible;
  const batchNotice = useRef<HTMLDivElement>(null);
  const kindLabel = useSourceName();
  const fileOnly = kind === 'endnote' || kind === 'citavi';
  const directoryOnly = kind === 'obsidian' || kind === 'folder';
  const isNote = kind === 'onenote' || kind === 'feishu';

  useEffect(() => {
    if (kind) pathInput.current?.focus();
    else lastChoice.current?.focus();
  }, [kind, pasteLink]);

  const added = sources.find(source => source.id === addedId);
  useEffect(() => {
    if (!addedId || !added) return;
    const summary = home.current?.querySelector<HTMLElement>(`[data-kb-binding="${CSS.escape(addedId)}"] > summary`);
    if (summary?.parentElement instanceof HTMLDetailsElement) {
      summary.parentElement.open = true;
      summary.focus({ preventScroll: true });
      summary.parentElement.scrollIntoView({ block: 'nearest' });
    }
    setAddedId('');
  }, [added, addedId]);

  function leaveForm() {
    setPasteLink(false);
    setAddingDocument(false);
    setKind(undefined);
    setPath('');
    setLabel('');
    setFeedback(null);
  }

  async function addDocuments(docs: FeishuDocumentItem[], index: boolean) {
    const failed: FeishuDocumentItem[] = [];
    const saved: KnowledgeBinding[] = [];
    setAdding(true);
    setFeedback(null);
    try {
      for (const doc of docs) {
        try {
          const { source } = await addKnowledgeSource({ kind: 'feishu', path: doc.url, label: doc.title || undefined });
          saved.push(source);
        } catch { failed.push(doc); }
      }
      if (saved.length) {
        if (index) void indexFeishuDocuments(saved);
        else setRecentDocs(ids => [...ids, ...saved.map(source => source.id)]);
        onRefresh();
      }
      if (!failed.length) {
        leaveForm();
        lastChoice.current = null;
        if (!index) setFeedback({ kind: 'ok', text: t('settings.kb.feishu.added', { count: saved.length }) });
        requestAnimationFrame(() => batchNotice.current?.scrollIntoView({ block: 'nearest' }));
      }
      return failed;
    } finally { setAdding(false); }
  }

  function startBatch(docs: KnowledgeBinding[]) {
    setFeedback(null);
    setRecentDocs([]);
    void indexFeishuDocuments(docs);
  }

  const errorText = (error: unknown) =>
    error instanceof Error && error.message ? error.message : t('settings.kb.actionFailed');

  async function add() {
    if (!kind || !path.trim() || adding) return;
    setAdding(true);
    try {
      const result = await addKnowledgeSource({ kind, path: path.trim(), label: label.trim() || undefined });
      leaveForm();
      lastChoice.current = null;
      setAddedId(result.source.id);
      const existing = sources.some(item => item.id === result.source.id);
      setFeedback({ kind: 'ok', text: t(existing ? 'settings.kb.exists' : 'settings.kb.added', { label: result.source.label }) });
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
      setFeedback({ kind: 'err', text: errorText(e), failedSource: source.kind + '  ' + source.label });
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

  async function togglePause(source: KnowledgeBinding) {
    if (pausing) return;
    setPausing(source.id);
    try {
      const { source: updated } = await pauseKnowledgeSource(source.id, !source.paused);
      setFeedback({ kind: 'ok', text: t(updated.paused ? 'settings.kb.pauseDone' : 'settings.kb.resumeDone', { label: updated.label }) });
      onRefresh();
    } catch (e) {
      setFeedback({ kind: 'err', text: errorText(e) });
    } finally {
      setPausing('');
    }
  }

  return (
    <div className="kb-bindings">
      {feedback && <p className={`kb-feedback${feedback.kind === 'err' ? ' is-error' : ''}`}
        data-kb-source-feedback data-kind={feedback.kind}
        role={feedback.kind === 'err' ? 'alert' : 'status'}>
        {feedback.kind === 'ok'
          ? <Check size={13} strokeWidth={1.5} aria-hidden="true" />
          : <AlertTriangle size={13} strokeWidth={1.5} aria-hidden="true" />}
        {feedback.text}
      </p>}
      {feedback?.failedSource && <AssistantHandoffButton kind="knowledge"
        items={[feedback.failedSource + '  ' + feedback.text]} />}
      {(batch.pending.length > 0 || processed > 0 || (!kind && targets.length > 0)) &&
        <div className="kb-inline-actions kb-feishu-batch" ref={batchNotice} data-feishu-batch>
          {batch.pending.length > 0 ? <span role="status">
            {t('settings.kb.feishu.progress', { done: processed, total: processed + batch.pending.length })}
          </span> : processed > 0 ? <>
            <span role="status" title={failedDocs.map(doc => doc.label).join('\n')}>
              {batch.failed.length ? t('settings.kb.feishu.indexFailed', { done: batch.completed.length, failed: batch.failed.length })
                : t('settings.kb.feishu.indexDone', { count: processed })}
            </span>
            {failedDocs.length > 0 && <button type="button" className="tc-btn-secondary" onClick={() => startBatch(failedDocs)}>
              {t('settings.kb.feishu.retryFailed', { count: failedDocs.length })}
            </button>}
            {failedDocs.length > 0 && <AssistantHandoffButton kind="knowledge" count={failedDocs.length}
              items={failedDocs.map(doc => 'Feishu  ' + doc.label + '  ' + batch.errors[doc.id])} />}
            <button type="button" className="kb-link" onClick={dismissFeishuBatch}>{t('settings.kb.feishu.dismiss')}</button>
          </> : <>
            <span>{t(recentPending.length ? 'settings.kb.feishu.recentPending' : 'settings.kb.feishu.pending')}</span>
            <button type="button" className="tc-btn-secondary" onClick={() => startBatch(targets)}>
              {t('settings.kb.feishu.batchIndex', { count: targets.length })}
            </button>
          </>}
        </div>}
      <div ref={home} hidden={!!kind} className="kb-source-home">
        {sources.length > 0 && <section>
          <div className="kb-settings-section-head kb-sources-head">
            <h2 className="tc-section-title">{t('settings.kb.sourcesTitle')}</h2>
            {sources.some(source => source.indexing) &&
              <button type="button" className="kb-link" onClick={onRefresh}>{t('settings.kb.refreshSourceStatus')}</button>}
            <button type="button" className="tc-btn-secondary" data-kb-add-source onClick={() => {
              const catalog = home.current?.querySelector<HTMLElement>('.kb-source-catalog');
              catalog?.scrollIntoView({ block: 'start' });
              catalog?.querySelector('button')?.focus({ preventScroll: true });
            }}><Plus size={14} aria-hidden="true" />{t('settings.kb.addSource')}</button>
          </div>
          <div className="clab-setting-surface">
            {sources.map(source => {
              const queued = batch.pending.includes(source.id) && batch.pending[0] !== source.id;
              const indexing = queued || batch.pending[0] === source.id || isSourceIndexing(source.id) || source.indexing;
              const pending = removing === source.id || pausing === source.id;
              const name = kindLabel(source.kind);
              const state = source.paused ? t('settings.kb.paused') : queued ? t('settings.kb.feishu.queued')
                : indexing ? t('settings.kb.indexingAction')
                : source.warningCount ? t('settings.kb.checkWarnings') : !source.indexedAt ? t('settings.kb.notIndexed')
                : source.documents ? t('settings.kb.searchable') : t('settings.kb.noEvidence');
              return <SettingDisclosure key={source.id} className="kb-binding" data-kb-binding={source.id}
                onToggle={event => {
                  if (!event.currentTarget.open && confirmId === source.id) setConfirmId('');
                }}
                label={<span className="kb-binding-head">
                  <SourceIcon kind={source.kind} />
                  <span className="kb-binding-text">
                    <b>{source.label}</b>
                    <span className="clab-setting-row__hint">
                      {source.label !== name && <span>{name}</span>}
                      {source.indexedAt && <span>{t('settings.kb.indexMeta', {
                        count: source.documents, time: formatTime(source.indexedAt),
                      })}</span>}
                    </span>
                  </span>
                  <span className="kb-binding-state">{state}</span>
                </span>}>
                {source.kind !== 'onenote' && <p className="kb-binding-path">{source.path}</p>}
                {!!source.warningCount && <SettingDisclosure className="kb-binding-warnings"
                  label={t('settings.kb.warnings', { count: source.warningCount })}>
                  {source.warnings?.map((item, index) => <p key={index}>{item}</p>)}
                </SettingDisclosure>}
                {confirmId === source.id && <p className="kb-section-desc">{t('settings.kb.removeHint')}</p>}
                <div className="kb-inline-actions">
                  {confirmId === source.id ? <>
                    <button type="button" className="tc-btn-secondary kb-danger-action" disabled={pending}
                      onClick={() => void remove(source)}>{t('settings.kb.confirmUnbind')}</button>
                    <button type="button" className="kb-link" disabled={pending} onClick={() => setConfirmId('')}>{t('settings.kb.cancel')}</button>
                  </> : <>
                    <button type="button" className="tc-btn-secondary" data-kb-source-index disabled={indexing || pending}
                      onClick={() => void update(source)}>
                      {t(queued ? 'settings.kb.feishu.queued' : indexing ? 'settings.kb.indexingAction' : source.indexedAt ? 'settings.kb.reindexAction' : 'settings.kb.indexAction')}
                    </button>
                    {source.indexedAt && <button type="button" className="tc-btn-secondary" disabled={!!pausing || pending}
                      onClick={() => void togglePause(source)}>{t(source.paused ? 'settings.kb.resume' : 'settings.kb.pause')}</button>}
                    <button type="button" className="kb-link" disabled={indexing || !!removing || pending}
                      onClick={() => setConfirmId(source.id)}>{t('settings.kb.unbind')}</button>
                  </>}
                </div>
              </SettingDisclosure>;
            })}
          </div>
        </section>}
        <KbSourceCatalog onChoose={(value, button) => {
          lastChoice.current = button;
          setRecentDocs([]);
          dismissFeishuBatch();
          setKind(value);
          setConfirmId('');
          setFeedback(null);
        }} />
      </div>
      {kind && <div className="kb-binding-form" data-kb-source-form>
        <button type="button" className="kb-link kb-source-back" disabled={adding} onClick={() => {
          if (pasteLink) {
            setPasteLink(false);
            setFeedback(null);
            return;
          }
          if (!addingDocument) return leaveForm();
          setAddingDocument(false);
          setFeedback(null);
        }}>
          <ChevronLeft size={15} aria-hidden="true" />{t(pasteLink ? 'settings.kb.feishu.list' : addingDocument ? 'settings.kb.kind.feishu' : 'settings.kb.page.sources')}
        </button>
        <div className="clab-setting-surface">
          <div className="clab-setting-row">
            <SourceIcon kind={kind} />
            <div className="clab-setting-row__text">
              <h3 className="clab-setting-row__heading">{kindLabel(kind)}</h3>
              <p className="clab-setting-row__hint">{t(pasteLink ? 'settings.kb.feishu.documentHint' : addingDocument ? 'settings.kb.feishu.chooseHint' : `settings.kb.guide.${kind}`)}</p>
            </div>
          </div>
          {connecting && <FeishuAccess onAddDocument={() => setAddingDocument(true)} />}
          {addingDocument && <div hidden={pasteLink}>
            <FeishuDocumentPicker sources={sources} adding={adding} onAdd={addDocuments} onPaste={() => setPasteLink(true)} />
          </div>}
          {(kind !== 'feishu' || pasteLink) &&
          <form id={sourceFormId} className="kb-binding-fields" onSubmit={event => { event.preventDefault(); void add(); }}>
            {kind === 'onenote' ? <OneNoteSections selected={path} onChoose={(id, name) => {
              setPath(id);
              setLabel(name);
            }} /> : <label>
              {t(kind === 'feishu' ? 'settings.kb.feishu.link' : 'settings.kb.sourcePathLabel')}
              <input ref={pathInput} className="kb-input" value={path} disabled={adding} onChange={event => setPath(event.target.value)}
                placeholder={kind === 'feishu' ? 'https://…feishu.cn/docx/…' : directoryOnly ? t('settings.kb.sourcePathPlaceholderDir') : fileOnly ? t('settings.kb.filePath') : t('settings.kb.sourcePathPlaceholderFile')} required />
            </label>}
            {addingDocument && !!path.trim() && !feishuDocument(path.trim()) &&
              <p role="alert" className="kb-section-desc">{t('settings.kb.feishu.invalid')}</p>}
            {!isNote && hasNativeDialogs() && <div className="kb-inline-actions">
                {!fileOnly && <button type="button" disabled={adding} className="tc-btn-secondary" onClick={async () => {
                  const picked = await pickDirectory();
                  if (picked) setPath(picked);
                }}>{t('settings.kb.pickDirectory')}</button>}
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
                  <button type="button" disabled={adding} className="tc-btn-secondary" onClick={() => fileInput.current?.click()}>
                    {t('settings.kb.pickFile')}
                  </button>
                </>}
            </div>}
            <label>
              {t('settings.kb.sourceNameLabel')}
              <input className="kb-input" value={label} disabled={adding} onChange={event => setLabel(event.target.value)}
                placeholder={t(sourceNamePlaceholder(kind))} />
            </label>
          </form>}
        </div>
        {(kind !== 'feishu' || pasteLink) && <>
          <p className="kb-section-desc">{t('settings.kb.sourcesDesc')}</p>
          <div className="kb-inline-actions">
            <button type="submit" form={sourceFormId} className="tc-btn-brand" disabled={!path.trim() || adding || (kind === 'feishu' && !feishuDocument(path.trim()))}>
              {adding ? t('settings.kb.addingSource') : t('settings.kb.addSource')}
            </button>
          </div>
        </>}
      </div>}
    </div>
  );
}
