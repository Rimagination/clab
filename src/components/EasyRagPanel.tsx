import { useState } from 'react';
import { BookOpen, ExternalLink } from 'lucide-react';
import { useTranslation } from '../i18n';
import { SettingDisclosure } from './SettingDisclosure';
import { easyRagBridge, type EasyRagResult } from '../workspace';
import { SourceIcon, useSourceName } from './kb/KbSourceCatalog';
import './kb/kb-settings.css';

export function EasyRagPanel() {
  const { t, locale } = useTranslation();
  const name = useSourceName();
  const bridge = easyRagBridge();
  const [busy, setBusy] = useState<'status' | 'open'>();
  const [result, setResult] = useState<EasyRagResult>();
  async function request(action: 'status' | 'open') {
    if (!bridge || busy) return;
    setBusy(action);
    try {
      const next = await bridge(action);
      if (next.state !== 'opened') setResult(next);
    } catch {
      setResult({ state: 'unavailable' });
    } finally {
      setBusy(undefined);
    }
  }
  const n = (value: number) => value.toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN');
  return <div className="clab-setting-surface kb-research" data-ext-easyrag>
    <div className="clab-setting-row">
      <span className="kb-source-icon" aria-hidden="true"><BookOpen size={17} /></span>
      <div className="clab-setting-row__text">
        <h3 className="clab-setting-row__heading">{t('settings.kb.rag.usage')}</h3>
        <p className="clab-setting-row__hint">{t('settings.kb.rag.desc')}</p>
      </div>
      {bridge && <button className="tc-btn-secondary" type="button" disabled={!!busy}
        onClick={() => void request('status')}>
        {busy === 'status' ? t('settings.kb.rag.checking') : result ? t('settings.kb.rag.retry') : t('settings.kb.rag.check')}
      </button>}
    </div>
    {(!bridge || result) && <div className="clab-setting-row kb-research-status">
      <span role="status">{!bridge ? t('settings.kb.rag.desktop')
        : result?.state === 'ready' ? t('settings.kb.rag.status', {
          sources: n(result.sources), documents: n(result.documents), evidence: n(result.evidence),
        }) : result?.state === 'missing' ? t('settings.kb.rag.missing') : t('settings.kb.rag.error')}</span>
      {result?.state === 'ready' && <button className="tc-btn-secondary" type="button" disabled={!!busy}
        onClick={() => void request('open')}>
        <ExternalLink size={14} aria-hidden="true" />
        {busy === 'open' ? t('settings.kb.rag.opening') : t('settings.kb.rag.open')}
      </button>}
    </div>}
    {result?.state === 'ready' && result.breakdown.length > 0 &&
      <SettingDisclosure label={t('settings.kb.rag.view')} className="kb-research-breakdown">
        {result.breakdown.map(row => <div className="clab-setting-row" key={row.kind}>
          <SourceIcon kind={row.kind} />
          <span className="kb-research-kind">{row.kind === 'references' ? t('settings.kb.rag.bibliography')
            : row.kind === 'other' ? t('settings.kb.rag.other') : name(row.kind)}</span>
          <span className="kb-binding-state">{t('settings.kb.rag.count', {
            documents: n(row.documents), evidence: n(row.evidence),
          })}</span>
        </div>)}
        <p className="clab-setting-row__hint">{t('settings.kb.rag.privacy')}</p>
      </SettingDisclosure>}
  </div>;
}
