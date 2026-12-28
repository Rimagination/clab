import { useEffect, useRef, useState } from 'react';
import { MessagePlugin, Switch } from 'tdesign-react';
import { ChevronDown } from 'lucide-react';
import { nativeAgents, type NativeActivitySnapshot, type NativeAgent } from '../../shared/native-activity';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { AgentAvatar } from './AgentAvatar';
import { ActivityAvatar } from './ActivityAvatar';
import { NativeFollowup } from './NativeFollowup';

const endpoint = '/api/library/live';
const names = { codex: 'Codex', claude: 'Claude Code' };
const labels = { tool: ['调用工具','Tool'], running: ['运行中','Running'], waiting: ['待回复','Waiting'],
  finished: ['已完成','Done'], failed: ['失败','Failed'], stopped: ['已停止','Stopped'] };

export async function openNativeActivity(id: string, open: (key: string) => void) {
  try {
    const res = await api.post(endpoint + '/open', { headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }) });
    if (!res.ok) throw new Error();
    const { key } = await res.json();
    open(key);
  } catch {
    MessagePlugin.warning(document.documentElement.lang.startsWith('en') ?
      'The original session is unavailable. Check the native client.' : '暂时无法读取这条会话，请在原客户端查看。');
  }
}

export function ExternalActivity({ onOpen }: { onOpen: (key: string) => void }) {
  const en = useTranslation().locale === 'en';
  const [data, setData] = useState<NativeActivitySnapshot>();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const version = useRef(0);
  async function refresh(agent?: NativeAgent, enabled?: boolean) {
    const attempt = ++version.current;
    if (agent) setBusy(true);
    try {
      const response = await (agent ? api.put(endpoint, { headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent, enabled }) }) : api.get(endpoint, { cache: 'no-store' }));
      if (!response.ok) throw new Error();
      const next = await response.json();
      if (version.current === attempt) { setData(next); setError(false); }
      if (agent) window.dispatchEvent(new Event('clab:attention-changed'));
    } catch { if (version.current === attempt) setError(true); }
    finally { if (agent) setBusy(false); }
  }
  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    if (!data?.enabled.length || busy) return;
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 4000);
    return () => clearInterval(timer);
  }, [busy, data?.enabled.length]);
  return <section className="mb-2 text-secondary" data-external-activity>
    <button type="button" className="tc-pane-button tc-pane-button--label w-full justify-between"
      aria-expanded={expanded} onClick={() => { setExpanded(!expanded); if (error) void refresh(); }}>
      {en ? 'External agents' : '外部 Agent 监控'}
      <ChevronDown size={14} strokeWidth={1.75} className={expanded ? 'rotate-180' : ''} />
    </button>
    {expanded && <div className="px-2 py-1">
      <p className="mb-1 text-[var(--td-text-color-secondary)]">{en
        ? 'Read status from local logs. Open to sync one session or follow up to check available actions.'
        : '从本机日志读取状态。点击会话同步记录，点「跟进」查看原客户端支持的操作。'}</p>
      {nativeAgents.map(agent => <div key={agent} className="flex min-h-9 items-center gap-2">
        <AgentAvatar id={agent} name={names[agent]} tileSize={20} />
        <span className="min-w-0 flex-1">{names[agent]}</span>
        <Switch className="tc-switch-hit" aria-label={(en ? 'Monitor ' : '监控 ') + names[agent]}
          value={!!data?.enabled.includes(agent)} disabled={busy || !data}
          onChange={value => void refresh(agent, !!value)} />
      </div>)}
      {data?.unavailable.map(agent => <p key={agent} className="tc-hint">{names[agent]}{en ? ' logs unavailable' : ' 日志目录不可用'}</p>)}
    </div>}
    {error && <p role="alert" className="px-2 text-[var(--td-error-color)]">{en ? 'Could not refresh' : '读取或更新监控设置失败'}</p>}
    {data?.items.map(item => <div key={item.id} className="flex min-w-0 items-center gap-1">
      <button type="button" data-native-status={item.state}
      className="tc-list-item flex min-h-10 min-w-0 flex-1 items-center gap-2 px-2 text-left"
      title={item.id} onClick={() => void openNativeActivity(item.id, onOpen)}>
      <ActivityAvatar phase={item.state === 'waiting' ? 'question' : item.state}>
        <AgentAvatar id={item.agent} name={names[item.agent]} tileSize={20} />
      </ActivityAvatar>
      <span className="min-w-0 flex-1 truncate">{names[item.agent]} {item.id.slice(-6)}</span>
      <span>{labels[item.state][en ? 1 : 0]}</span>
    </button>
      <NativeFollowup item={item} />
    </div>)}
  </section>;
}
