import { useRef, useState } from 'react';
import { Pencil, Plug, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Switch } from 'tdesign-react';
import { AssistantHandoffButton, connectionFailure } from './AssistantHandoff';
import { modelSelection, type ProviderSettings, type ProviderView } from '../../shared/shared-providers';
import { useTranslation } from '../i18n';
import { ModelAvatar } from './ModelAvatar';
import { ServiceModelChoices } from './ServiceModelChoices';
import { serviceRequest } from './SharedServiceEditor';

type ModelEdit = { id: string; action: 'rename' | 'remove'; value: string };

export function ServiceModels({ provider, onSaved }: { provider: ProviderView; onSaved: (p: ProviderView, settings: ProviderSettings) => void }) {
  const { t } = useTranslation();
  const previous = modelSelection(provider);
  const { active, disabled } = previous;
  const all = [...active, ...disabled].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const [adding, setAdding] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [manual, setManual] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  const [hint, setHint] = useState('');
  const [error, setError] = useState('');
  const [edit, setEdit] = useState<ModelEdit>();
  const [errorRow, setErrorRow] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, { message: string; failed: boolean }>>({});
  const additions = [...new Set([...selected, ...manual.split(/[,，\n]/).map(m => m.trim()).filter(Boolean)])];

  function close() {
    request.current++;
    setAdding(false); setEdit(undefined); setHint(''); setError('');
    setManual(''); setSelected([]); setLoading(false); setModels([]); setErrorRow(undefined);
  }
  async function discover() {
    const n = ++request.current;
    setAdding(true); setLoading(true); setHint(''); setError(''); setErrorRow(undefined);
    try {
      const result = await serviceRequest<{ ok: boolean; models: string[]; error?: string }>('/models', 'post', provider);
      if (n !== request.current) return;
      setModels(result.models);
      if (!result.models.length) setHint(result.error || t('service.noModels'));
    } catch (e) { if (n === request.current) setHint((e as Error).message); }
    finally { if (n === request.current) setLoading(false); }
  }
  async function save(next: string[], off = disabled) {
    setBusy(true); setError('');
    try {
      const updated = await serviceRequest<ProviderSettings>('/' + provider.id + '/models?settings=1', 'put', { previous, active: next, disabled: off });
      close(); setResults({}); onSaved(updated.providers.find(p => p.id === provider.id)!, updated);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function test(model: string) {
    setBusy(true); setError('');
    const report = (message: string, failed = false) => setResults(prev => ({ ...prev, [model]: { message, failed } }));
    report(t('sharedProvider.testing'));
    try {
      const response = await serviceRequest<{ ok: boolean; steps?: { step: string; detail: string }[]; error?: string }>(
        '/' + provider.id + '/test', 'post', { model });
      report(response.ok ? t('service.modelPassed') : response.error || response.steps?.find(s => s.step === 'chat')?.detail || t('sharedProvider.testFailed'), !response.ok);
    } catch (e) { report((e as Error).message, true); }
    finally { setBusy(false); }
  }
  function startEdit(id: string, action: ModelEdit['action'] | 'enable' | 'disable') {
    setErrorRow(id);
    setError('');
    if (action === 'enable') return void save([...active, id], disabled.filter(m => m !== id));
    if (action === 'disable') return void save(active.filter(m => m !== id), [...disabled, id]);
    setEdit({ id, action, value: id });
  }
  function applyEdit({ id, action, value }: ModelEdit) {
    if (action === 'rename') {
      const replace = (m: string) => m === id ? value.trim() : m;
      return void save(active.map(replace), disabled.map(replace));
    }
    void save(active.filter(m => m !== id), disabled.filter(m => m !== id));
  }
  return <fieldset className="ms-editor" data-service-model-list disabled={busy} aria-busy={busy}>
    <div className="ms-between">
      <h3 className="tc-section-title">{t('service.modelList')} · {all.length}</h3>
      {!adding && <button type="button" className="tc-btn-secondary" disabled={!!edit} data-add-model onClick={discover}>
        <Plus size={16} />{t('service.addModels')}
      </button>}
    </div>
    {adding && <div className="clab-setting-surface ms-model-add ms-field">
      <div className="ms-between">
        <strong>{t('service.addModels')}</strong>
        <button type="button" className="tc-btn-secondary" disabled={loading} data-refresh-models onClick={discover}>
          <RefreshCw size={14} />{t(loading ? 'settings.provider.loading' : 'service.refreshModels')}
        </button>
      </div>
      {!!models.length && <ServiceModelChoices models={models} existing={all} selected={selected} setSelected={setSelected} />}
      {hint && <p role="status" className="tc-hint">{hint}</p>}
      <label className="ms-field">{t('service.manual')}
        <input className="tc-input" data-manual-model value={manual} placeholder={t('service.manualBatch')}
          onChange={e => setManual(e.target.value)} />
      </label>
      {!!additions.length && <span className="tc-hint">{t('service.selectedModels', { names: additions.join(', ') })}</span>}
      <div className="ms-actions">
        <button type="button" className="tc-btn-secondary" onClick={close}>{t('settings.common.cancel')}</button>
        <button type="button" className="tc-btn-brand" data-save-models disabled={!additions.length}
          onClick={() => save([...active, ...additions])}>{t('service.addSelected', { n: additions.length })}</button>
      </div>
    </div>}
    {all.length > 0 && <div className="clab-setting-surface ms-box">
      {all.map(id => {
        const on = !disabled.includes(id);
        const label = (name: string) => ({ title: name, 'aria-label': name + ' ' + id });
        return <div className="ms-between ms-protocol" key={id} data-service-model={id}>
          <div className="ms-inline ms-grow">
            <ModelAvatar size={20} id={id} name={id} />
            <span className="ms-grow">{id}
              {Object.prototype.hasOwnProperty.call(results, id) && <span className="ms-sub" role="status">{results[id].message}</span>}
              {results[id]?.failed && <AssistantHandoffButton kind="model" disabled={busy}
                items={[[provider.name, id, connectionFailure(results[id].message)].join('  ')]} />}
            </span>
          </div>
          {edit?.id === id ? <div className="ms-actions ms-model-edit">
            {edit.action === 'rename' ?
              <input className="tc-input" aria-label={t('service.editModel')} value={edit.value} maxLength={256}
                onChange={e => setEdit({ ...edit, value: e.target.value })} />
              : <span>{t('service.confirmModelRemove')}</span>}
            <button type="button" className="tc-btn-secondary" onClick={close}>{t('settings.common.cancel')}</button>
            <button type="button" className={edit.action === 'remove' ? 'tc-btn-secondary ms-danger' : 'tc-btn-brand'}
              data-apply-model disabled={edit.action === 'rename' && !edit.value.trim()}
              onClick={() => applyEdit(edit)}>{t(edit.action === 'remove' ? 'sharedProvider.confirmDeleteAction'
                : 'sharedProvider.save')}</button>
          </div> : <fieldset className="ms-actions ms-model-controls" disabled={!!edit || adding}>
            <button type="button" className="tc-icon-btn size-8" data-test-model disabled={!on}
              {...label(t(on ? 'service.testModel' : 'service.enableToTest'))} onClick={() => test(id)}>
              <Plug size={16} />
            </button>
            <button type="button" className="tc-icon-btn size-8" data-edit-model {...label(t('service.editModel'))} onClick={() => startEdit(id, 'rename')}><Pencil size={16} /></button>
            <button type="button" className="tc-icon-btn size-8" data-remove-model {...label(t('service.removeModel'))} onClick={() => startEdit(id, 'remove')}><Trash2 size={16} /></button>
            <Switch className="tc-switch-hit" size="small" value={on} aria-checked={on} disabled={busy || adding || !!edit}
              {...label(t(on ? 'service.disableModel' : 'service.enableModel'))}
              onChange={() => startEdit(id, on ? 'disable' : 'enable')} />
          </fieldset>}
          {error && errorRow === id && <span role="alert" className="ms-danger">{error}</span>}
        </div>;
      })}
    </div>}
    {error && !errorRow && <p role="alert" className="ms-danger">{error}</p>}
    <p className="tc-hint">{t(!active.length ? 'service.noneActive' : provider.contactModels ? 'service.modelsDirect' : 'service.modelsShared')}</p>
  </fieldset>;
}
