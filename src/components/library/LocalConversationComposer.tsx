import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { MessagePlugin } from 'tdesign-react';
import { api } from '../../api';
import { ChatInput } from '../ChatInput';
import { NativeFollowup } from '../NativeFollowup';
import { NewChatControls } from '../NewChatControls';
import { agentEntryAction, type AgentSetupSection, type PermissionMode, type RegisteredAgent, type Session } from '../../types';
import { discardDraftItems, draftPrefix, readDraftFiles, readDraftItem, writeDraftItem } from '../../draftStorage';
import { blocksPermissionMode } from '../../scenarios';
import { getLocale } from '../../i18n';
import { type LocalContinuation, usesOriginalThread } from '../../../shared/local-continuation';

function endpoint(key: string) {
  return '/api/library/conversations/' + encodeURIComponent(key) + '/continue';
}

type Choice = { plan: LocalContinuation; agentId: string; cwd: string };

export function useLocalContinuation(key: string | null) {
  const [choice, setChoice] = useState<Choice>();
  const [error, setError] = useState('');
  const [epoch, retry] = useState(0);
  useEffect(() => {
    setChoice(undefined);
    setError('');
    if (!key) return;
    const abort = new AbortController();
    void (async () => {
      try {
        const res = await api.get(endpoint(key), { signal: abort.signal });
        const data = await res.json();
        if (!res.ok || data.key !== key) throw new Error(data.error);
        if (!abort.signal.aborted) setChoice({ plan: data, agentId: data.agentId, cwd: data.cwd });
      } catch (e) {
        if (!abort.signal.aborted) setError((e as Error).message || '无法读取会话');
      }
    })();
    return () => abort.abort();
  }, [key, epoch]);
  const activeKey = choice?.plan.key === key ? choice.plan.active?.id : undefined;
  useEffect(() => {
    if (!activeKey || !key) return;
    const abort = new AbortController();
    const timer = window.setInterval(async () => {
      if (document.hidden) return;
      try {
        const res = await api.get(endpoint(key), { signal: abort.signal });
        if (!res.ok) return;
        const plan = await res.json() as LocalContinuation;
        if (!abort.signal.aborted && !plan.active && plan.key === key) {
          setChoice(prev => prev?.plan.key === key ? { ...prev, plan } : prev);
        }
      } catch { /* Keep the active warning until the server confirms a change. */ }
    }, 4000);
    return () => { clearInterval(timer); abort.abort(); };
  }, [key, activeKey]);
  return {
    choice: choice?.plan.key === key ? choice : undefined, error: key ? error : '',
    retry: () => retry(value => value + 1),
    change: (patch: Partial<Pick<Choice, 'agentId' | 'cwd'>>) =>
      setChoice(prev => prev?.plan.key === key ? { ...prev, ...patch } : prev),
  };
}

type Props = Pick<ComponentProps<typeof ChatInput>, 'models' | 'modelSource' | 'selectedModel' |
  'onModelChange' | 'onSetModelEnabled' | 'configuredModels' | 'onSelectUnverified' | 'onRefreshModelList'> & {
  choice: Choice;
  agents: RegisteredAgent[];
  select: (id: string) => void;
  onSetup: (id: string, section?: AgentSetupSection) => void;
  onOpen: (sessionId: string, first?: { session: Session; message: string }) => void;
};

export function LocalConversationComposer({ choice, agents, select, onSetup, onOpen, ...models }: Props) {
  const { plan, agentId, cwd } = choice;
  const agent = agents.find(item => item.id === agentId);
  const action = agent ? agentEntryAction(agent) : 'details';
  const en = getLocale() === 'en';
  const { draftId } = plan;
  const [text, setText] = useState(() => readDraftItem(draftPrefix + draftId) ?? '');
  const [extras] = useState(() => ({ attachments: readDraftFiles(draftId) }));
  const initialPermission = (id: string): PermissionMode =>
    id === plan.agentId && plan.nativePermission === 'plan' ? 'plan' : 'default';
  const [permission, setPermission] = useState<PermissionMode>(() => initialPermission(agentId));
  const unsupported = blocksPermissionMode(permission, agent?.permissionSupport);
  const [effort, setEffort] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const needsDirectory = plan.missingCwd && (!cwd || cwd === plan.cwd);
  const native = usesOriginalThread(plan, agentId, cwd, permission);
  const notice = native && plan.active ? (en ? 'Active in the original client. Follow up there.' : '原客户端仍在处理，请跟进原会话。')
    : needsDirectory ? (en ? 'Choose a new working directory above.' : '原工作目录不可用，请在上方重新选择。')
    : action !== 'chat' ? (en ? 'Connect this agent or select another.' : '连接原助手，或选择其他助手接手。')
    : native && plan.antigravityDesktop
      ? (en ? 'Continue the original thread. Quit Antigravity Desktop before sending.' : '将续接桌面版原会话，发送前请退出 Antigravity 桌面版。')
    : native ? (en ? 'Continue in the original thread' : '将接续原会话')
    : agentId !== plan.agentId ? (en ? 'Send a redacted summary to ' + agent?.name : '将向 ' + agent?.name + ' 交接脱敏摘要')
    : plan.native && plan.nativePermission && cwd === plan.cwd
      ? (en ? 'Different permissions. Continue with a redacted summary.' : '权限与原会话不同，将用脱敏摘要续聊')
      : (en ? 'Start a new thread with a redacted summary' : '无法直接续接，将用脱敏摘要开启新会话');
  const session: Session = {
    id: draftId, title: '', agentId, kind: 'direct', cwd: cwd || undefined,
    permissionMode: permission, reasoningEffort: effort, model: models.selectedModel,
    createdAt: new Date(), messages: [],
  };

  async function submit(message: string) {
    if (submitting.current || unsupported || (native && plan.active)) return;
    submitting.current = true;
    setBusy(true);
    try {
      const res = await api.post(endpoint(plan.key), {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: plan.revision, agentId, model: models.selectedModel, cwd,
          reasoningEffort: effort, permissionMode: permission }),
      });
      const data = await res.json();
      if (!res.ok || !data.sessionId) throw new Error(data.error);
      if (!data.created) {
        if (mounted.current) {
          MessagePlugin.info(en ? 'Already opened in another window. Review before sending.' : '这条记录已在其他窗口接续，请核对后发送。');
          onOpen(data.sessionId);
        }
        return;
      }
      // Leave a recoverable draft if loading the saved messages or navigating fails.
      writeDraftItem(draftPrefix + data.sessionId, message);
      discardDraftItems(draftId);
      if (mounted.current) onOpen(data.sessionId, {
        session: { ...session, id: data.sessionId, title: data.title, projectId: data.projectId,
          model: data.model, createdAt: new Date(data.createdAt), updatedAt: new Date() },
        message,
      });
    } catch (e) {
      MessagePlugin.error((e as Error).message || (en ? 'Could not continue' : '暂时无法继续'));
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return <div data-local-composer data-chat-composer className="relative z-10 shrink-0">
    <div className="px-4 pt-2">
      <div className="tc-chat-column flex flex-wrap items-center gap-2 text-secondary text-[var(--td-text-color-secondary)]" role="status">
        <span className="min-w-0 break-words">{notice}</span>
        {plan.active && <NativeFollowup item={plan.active} />}
        {agent && action !== 'chat' && <button type="button" className="tc-btn-secondary"
          onClick={() => onSetup(agentId, action === 'details' ? undefined : action)}>
          {action === 'install' ? (en ? 'Install' : '去安装') : action === 'key' ? (en ? 'Set API key' : '填写 API Key')
            : action === 'login' ? (en ? 'Sign in' : '去登录') : (en ? 'Check connection' : '检查连接')}
        </button>}
      </div>
    </div>
    <ChatInput {...models} session={session} draftExtras={extras} inputValue={text}
      onChange={value => { if (!submitting.current) { setText(value); writeDraftItem(draftPrefix + draftId, value); } }}
      permissionSupport={agent?.permissionSupport} permissionMode={permission} onPermissionModeChange={setPermission}
      reasoningEffort={effort} onReasoningEffortChange={setEffort}
      isLoading={false} onStop={() => {}} sendBlocked={busy || unsupported || needsDirectory || action !== 'chat' || (native && !!plan.active)}
      agentControls={<NewChatControls agents={agents} agentId={agentId} existing disabled={busy}
        onSelectAgent={id => { if (id !== agentId) { setEffort(''); setPermission(initialPermission(id)); select(id); } }} />}
      onSend={message => { void submit(message); return false; }} />
  </div>;
}
