import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import {
  feishuDocumentKey, feishuQueryLimit, type FeishuAuthIssue, type FeishuDocumentItem, type FeishuListIssue,
} from '../../../shared/knowledge-notes';
import { useOverflowY } from '../../hooks/useOverflowY';
import { useTranslation } from '../../i18n';
import { notesBridge } from '../../workspace';
import { formatTime } from './format';
import type { KnowledgeBinding } from './types';

type Props = {
  sources: KnowledgeBinding[];
  adding: boolean;
  onAdd: (docs: FeishuDocumentItem[], index: boolean) => Promise<FeishuDocumentItem[]>;
  onPaste: () => void;
};

function byDocument(items: FeishuDocumentItem[]) {
  return new Map(items.map(item => [feishuDocumentKey(item.url)!, item]));
}

export function FeishuDocumentPicker({ sources, adding, onAdd, onPaste }: Props) {
  const { t } = useTranslation();
  const bridge = notesBridge();
  const { ref, overflowing } = useOverflowY<HTMLDivElement>();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<FeishuDocumentItem[]>([]);
  const [next, setNext] = useState<string>();
  const [selected, setSelected] = useState(new Map<string, FeishuDocumentItem>());
  const [review, setReview] = useState(false);
  const [partial, setPartial] = useState(false);
  const [loading, setLoading] = useState(true);
  const [issue, setIssue] = useState<FeishuListIssue | 'desktopList'>();
  const [authorizing, setAuthorizing] = useState(false);
  const [authError, setAuthError] = useState<FeishuAuthIssue>();
  const generation = useRef(0);
  const bound = new Set(sources.filter(s => s.kind === 'feishu').map(s => feishuDocumentKey(s.path)));
  const chosen = [...selected.values()].filter(doc => !bound.has(feishuDocumentKey(doc.url)));
  const tooLong = Array.from(query.trim()).length > feishuQueryLimit;

  async function load(pageToken?: string) {
    const request = ++generation.current;
    setLoading(true);
    setIssue(undefined);
    setAuthError(undefined);
    try {
      const page = await bridge?.('documents', { query: query.trim(), pageToken });
      if (request !== generation.current) return;
      if (!page) setIssue('desktopList');
      else if ('error' in page) setIssue(page.error);
      else {
        setItems(old => [...byDocument(pageToken ? [...old, ...page.items] : page.items).values()]);
        setNext(page.next !== pageToken ? page.next : undefined);
      }
    } catch {
      if (request === generation.current) setIssue('searchFailed');
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    setItems([]);
    setNext(undefined);
    setIssue(undefined);
    setLoading(!tooLong);
    const timer = tooLong ? undefined : setTimeout(() => void load(), query.trim() ? 300 : 0);
    return () => { clearTimeout(timer); generation.current++; };
  }, [query]);

  async function authorize() {
    if (!bridge || authorizing) return;
    const request = generation.current;
    setAuthorizing(true);
    setAuthError(undefined);
    try {
      const result = await bridge('authorizeSearch');
      if (request !== generation.current) return;
      if (result === true) await load();
      else setAuthError(result ? result.error : 'failed');
    } catch { setAuthError('failed'); }
    finally { setAuthorizing(false); }
  }

  async function submit(index: boolean) {
    if (adding || !chosen.length) return;
    const failed = await onAdd(chosen, index);
    if (failed.length) {
      setSelected(byDocument(failed));
      setReview(true);
      setPartial(true);
    }
  }

  function changeSelection(docs: FeishuDocumentItem[], checked: boolean) {
    const updated = new Map(selected);
    for (const item of docs) {
      const key = feishuDocumentKey(item.url)!;
      if (checked) updated.set(key, item);
      else updated.delete(key);
    }
    setSelected(updated);
    if (!updated.size) setReview(false);
    setPartial(false);
  }

  const list = review ? chosen : items;
  const selectable = list.filter(item => !bound.has(feishuDocumentKey(item.url)));
  const selectedHere = selectable.filter(item => selected.has(feishuDocumentKey(item.url)!)).length;
  const all = selectable.length > 0 && selectedHere === selectable.length;
  const selectLabel = t(all ? 'settings.kb.feishu.deselectAll'
    : !review && next ? 'settings.kb.feishu.selectLoaded' : 'settings.kb.feishu.selectAll');
  return <div className="kb-binding-fields kb-feishu-picker" data-feishu-picker>
    <div className="kb-feishu-tools">
      <div className="kb-feishu-search">
        <Search size={16} aria-hidden="true" />
        <input className="kb-input" type="search" value={query} disabled={adding || authorizing}
          aria-label={t('settings.kb.feishu.search')} placeholder={t('settings.kb.feishu.search')}
          onChange={event => { setReview(false); setQuery(event.target.value); }} />
      </div>
      <button type="button" className="kb-link" disabled={adding || authorizing} onClick={onPaste}>{t('settings.kb.feishu.paste')}</button>
    </div>
    {partial && <p role="alert" className="kb-feedback is-error">{t('settings.kb.feishu.partial')}</p>}
    {selectable.length > 0 && <label className="tc-list-item kb-feishu-select-all">
      <input type="checkbox" aria-label={selectLabel} checked={all} disabled={adding || authorizing || loading}
        ref={el => { if (el) el.indeterminate = !all && selectedHere > 0; }}
        onChange={event => changeSelection(selectable, event.currentTarget.checked)} />
      {selectLabel}
      <small aria-live="polite">{t('settings.kb.feishu.selectedHere', { count: selectedHere, total: selectable.length })}</small>
    </label>}
    {list.length > 0 && <div ref={ref} className="kb-feishu-results tc-scroll-fade" data-fade={overflowing ? '1' : undefined}
      role="group" aria-label={t('settings.kb.feishu.list')}>
      {list.map(item => {
        const key = feishuDocumentKey(item.url)!;
        const exists = bound.has(key);
        const label = item.title || t('settings.kb.feishu.untitled');
        return <label className="tc-list-item" key={key}>
          <input type="checkbox" disabled={exists || adding} checked={exists || selected.has(key)}
            aria-label={label} onChange={event => changeSelection([item], event.currentTarget.checked)} />
          <span title={label}>{label}</span>
          {exists ? <small>{t('settings.kb.feishu.bound')}</small> :
            item.updatedAt && <time dateTime={item.updatedAt} title={formatTime(item.updatedAt)}>{formatTime(item.updatedAt).slice(0,10)}</time>}
        </label>;
      })}
    </div>}
    {!review && <>
      {tooLong ? <p className="kb-section-desc" role="alert">{t('settings.kb.feishu.queryLimit', { count: feishuQueryLimit })}</p>
        : authorizing || loading ? <p className="kb-section-desc" role="status">{t(authorizing ? 'settings.kb.feishu.wait' : 'settings.kb.feishu.loading')}</p>
        : issue ? <div>
          <p className="kb-section-desc" role="alert">{t(`settings.kb.feishu.${authError ?? issue}`)}</p>
          <div className="kb-inline-actions">
            {issue === 'searchPermission' && <button type="button" className="tc-btn-brand" onClick={authorize}>
              {t('settings.kb.feishu.allowSearch')}
            </button>}
            {issue !== 'desktopList' && <button type="button" className="kb-link" onClick={() => void load(next)}>{t('settings.kb.retry')}</button>}
          </div>
        </div>
        : next ? <button type="button" className="kb-link" disabled={adding} onClick={() => void load(next)}>{t('settings.kb.feishu.more')}</button>
        : !items.length && <p className="kb-section-desc" role="status">{t(query.trim() ? 'settings.kb.feishu.noMatch' : 'settings.kb.feishu.empty')}</p>}
    </>}
    {(chosen.length > 0 || list.length > 0) && <div className="kb-inline-actions">
      <button type="button" className="tc-btn-brand" disabled={!chosen.length || adding || authorizing} onClick={() => submit(false)}>
        {adding ? t('settings.kb.addingSource') : t('settings.kb.feishu.addSelected', { count: chosen.length })}
      </button>
      <button type="button" className="tc-btn-secondary" disabled={!chosen.length || adding || authorizing}
        onClick={() => submit(true)}>{t('settings.kb.feishu.addAndIndex')}</button>
      {chosen.length > 0 && <button type="button" className="kb-link" disabled={adding} onClick={() => setReview(!review)}>
        {t(review ? 'settings.kb.feishu.backToList' : 'settings.kb.feishu.review')}
      </button>}
    </div>}
  </div>;
}
