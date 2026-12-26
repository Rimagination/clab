import { useState } from 'react';
import { ChevronDown, ChevronUp, Globe, RefreshCw, Terminal } from 'lucide-react';
import { AgentAvatar } from './AgentAvatar';
import { FeatureDialog } from './FeatureDialog';
import { useOverflowY } from '../hooks/useOverflowY';
import { useAgentRemarks } from '../agentRemarks';
import { agentStatusViewOf, agentEntryAction, type AgentSetupSection, type ComingSoonAgent, type RegisteredAgent } from '../types';
import { useTranslation } from '../i18n';

interface GetAgentsDialogProps {
  open: boolean;
  agents: RegisteredAgent[];
  hiddenAgents?: RegisteredAgent[];
  comingSoon?: ComingSoonAgent[];
  onClose: () => void;
  onReprobe: () => void;
  onAddCli: () => void;
  probing: boolean;
  onViewDetail: (agentId: string, section?: AgentSetupSection) => void;
  onRestore?: (agentId: string) => Promise<boolean>;
  onOpenAcpSearch: () => void;
}

export function isInstallable(agent: RegisteredAgent): boolean {
  return ['install', 'key'].includes(agentEntryAction(agent));
}

const common = ['codex', 'claude', 'grok-build', 'opencode', 'antigravity', 'muse-code', 'pi'];
const muted = { color: 'var(--td-text-color-secondary)' };

export function GetAgentsDialog(props: GetAgentsDialogProps) {
  return props.open ? <Catalog {...props} /> : null;
}

function Catalog({ agents, hiddenAgents = [], comingSoon = [], onClose, onReprobe, probing, onAddCli,
  onViewDetail, onRestore, onOpenAcpSearch }: GetAgentsDialogProps) {
  const { ref: scrollRef, overflowing } = useOverflowY<HTMLDivElement>();
  const { t } = useTranslation();
  const remarks = useAgentRemarks();
  const [more, setMore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const catalog = [...agents, ...hiddenAgents].filter(a => !a.custom);
  const top = common.flatMap(id => catalog.filter(a => a.id === id));
  const rest = catalog.filter(a => !common.includes(a.id));
  async function choose(agent: RegisteredAgent, removed: boolean) {
    if (removed) {
      setRestoring(true);
      try {
        if (!await onRestore?.(agent.id)) return;
      } finally { setRestoring(false); }
    }
    const entry = agentEntryAction(agent);
    onClose();
    onViewDetail(agent.id, entry === 'chat' || entry === 'details' ? undefined : entry);
  }

  function tile(a: RegisteredAgent) {
    const removed = hiddenAgents.some(item => item.id === a.id);
    const meta = agentStatusViewOf(a);
    return <button type="button" key={a.id} disabled={restoring || (removed && !onRestore)} data-get-agents-row={a.id}
      data-get-agents-hidden-row={removed ? a.id : undefined} data-get-agents-restore={removed ? a.id : undefined} onClick={() => void choose(a, removed)}
      className="flex min-h-12 min-w-0 items-center gap-2.5 rounded-lg border border-solid px-3 py-2 text-left hover:bg-[var(--td-bg-color-container-hover)]"
      style={{ borderColor: 'var(--tc-edge-strong)' }}>
      <AgentAvatar id={a.id} name={a.name} icon={a.icon} src={a.logoUrl} color={a.color} tileSize={24} showStatus={false} />
      <span className="min-w-0 flex-1 truncate text-body font-medium" title={a.name}>{remarks[a.id] || a.name}</span>
      <span className="max-w-[42%] truncate text-caption" style={muted}>
        {removed ? '恢复到通讯录' : meta.labelKey ? t(meta.labelKey as never) : meta.label}
      </span>
    </button>;
  }

  return <FeatureDialog title={t('contacts.getAgents')} width={680} height={440} onClose={onClose} anchor="data-get-agents">
    <div ref={scrollRef} className="tc-scroll-fade clab-feature-body flex-1 overflow-y-auto"
      data-fade={overflowing ? '1' : undefined}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{top.map(tile)}{(more || !top.length) && rest.map(tile)}</div>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-secondary" style={muted}>
          {top.length > 0 && (rest.length > 0 || comingSoon.length > 0) &&
            <button type="button" className="flex items-center gap-1" aria-expanded={more}
              onClick={() => setMore(!more)}>{more ? '收起' : '显示更多'}{more ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</button>}
        </div>
        {(more || !top.length) && !!comingSoon.length && <section className="mt-4 text-secondary" style={muted} data-coming-soon-group>
          <h4>即将接入</h4>
          <div className="mt-2 flex flex-wrap gap-3">{comingSoon.map(a => <span key={a.id} title={a.reason}
            data-coming-soon-row={a.id} data-coming-soon-selectable="0">{a.name}</span>)}</div>
        </section>}
    </div>
    <footer className="clab-feature-footer flex-wrap">
      <button type="button" className="tc-btn-secondary mr-auto" data-get-agents-reprobe disabled={probing} onClick={onReprobe}>
        <RefreshCw size={14} className={probing ? 'animate-spin' : undefined} />{t('contacts.reprobe')}
      </button>
      <button type="button" className="tc-btn-secondary" data-contacts-add-cli onClick={onAddCli}>
        <Terminal size={14} />{t('contacts.addCliAgent')}
      </button>
      <button type="button" className="tc-btn-secondary" data-get-agents-acp-search data-contacts-add-acp onClick={onOpenAcpSearch}>
        <Globe size={14} />{t('contacts.searchAcpAgent')}
      </button>
    </footer>
  </FeatureDialog>;
}
