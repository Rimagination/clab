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
  const activeKey = choice?.plan.key === key ? choice.plan.active?.id ?? (choice.plan.busy ? key : undefined) : undefined;
  useEffect(() => {
    if (!activeKey || !key) return;
    const abort = new AbortController();
    const timer = window.setInterval(async () => {
      if (document.hidden) return;
      try {
        const res = await api.get(endpoint(key), { signal: abort.signal });
        if (!res.ok) return;
        const plan = await res.json() as LocalContinuation;
        if (!abort.signal.aborted && !plan.active && !plan.busy && plan.key === key) {
          setChoice(prev => prev?.plan.key === key ? { ...prev, plan } : prev);
        }
      } catch { /* Keep the active warning until the server confirms a change. */ }
    }, 4000);
    return () => { clearInterval(timer); abort.abort(); };
  }, [key, activeKey]);
  return {
    choice: choice?.plan.key === key ? choice : undefined, error: key ? error : '',
    retry: () => retry(value => value + 1),
    change: (patch: Partial<Choice>) =>
      setChoice(prev => prev?.plan.key === key ? { ...prev, ...patch } : prev),
  };
}

type Props = Pick<ComponentProps<typeof ChatInput>, 'models' | 'modelSource' | 'selectedModel' |
  'onModelChange' | 'onSetModelEnabled' | 'configuredModels' | 'onSelectUnverified' | 'onRefreshModelList'> & {
  choice: Choice;
  agents: RegisteredAgent[];
  hidden: boolean;
  restore: (id: string) => Promise<boolean>;
  select: (id: string) => void;
  onPlan: (plan: LocalContinuation) => void;
  onSetup: (id: string, section?: AgentSetupSection) => void;
  onOpen: (sessionId: string, first?: { session: Session; message: string }) => void;
};

export function LocalConversationComposer({ choice, agents, hidden, restore, select, onPlan, onSetup, onOpen, ...models }: Props) {
  const { plan, agentId, cwd } = choice;
  const agent = agents.find(item => item.id === agentId);
  const action = hidden ? 'details' : plan.targeted && agentId === plan.agentId && agent?.status.installed
    ? 'chat' : agent ? agentEntryAction(agent) : 'details';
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
  const runtime = agents.find(item => item.id === plan.agentId)?.status;
  const runtimeKey = [runtime?.installed, runtime?.availability, runtime?.version, runtime?.binaryPath].join('|');
  const priorRuntime = useRef(runtimeKey);
  const updatePlan = useRef(onPlan);
  updatePlan.current = onPlan;
  useEffect(() => {
    if (priorRuntime.current === runtimeKey) return;
    priorRuntime.current = runtimeKey;
    const abort = new AbortController();
    void api.get(endpoint(plan.key), { signal: abort.signal }).then(async res => {
      if (!res.ok) return;
      const next = await res.json() as LocalContinuation;
      if (next.key === plan.key && !abort.signal.aborted) updatePlan.current(next);
    }).catch(() => {});
    return () => abort.abort();
  }, [runtimeKey, plan.key]);
  const needsDirectory = plan.missingCwd && (!cwd || cwd === plan.cwd);
  const native = usesOriginalThread(plan, agentId, cwd, permission);
  const noHandoff = plan.nativeOnly && !native;
  const originalMode = plan.nativePermission;
  const occupied = !!(plan.active || plan.busy);
  const canMatch = !native && !occupied && action === 'chat' && originalMode &&
    usesOriginalThread(plan, agentId, cwd, originalMode) && !blocksPermissionMode(originalMode, agent?.permissionSupport);
  const notice = native && plan.busy === 'recent' && !plan.active
    ? (en ? 'Recent activity detected. Checking again shortly.' : '原会话近期有写入，稍后自动复查。')
    : native && plan.busy && !plan.active ? (en ? 'This thread is in use. Wait for it to finish.' : '原会话正在处理中，结束后可续接。')
    : native && plan.active ? (en ? 'Active in the original client. Follow up there.' : '原客户端仍在处理，请跟进原会话。')
    : needsDirectory ? (en ? 'Choose a new working directory above.' : '原工作目录不可用，请在上方重新选择。')
    : hidden ? (en ? 'Restore this agent to resume its thread.' : '原助手已从通讯录移除，恢复后可继续。')
    : !agent ? (en ? 'The original agent is unavailable.' : '当前无法找到原助手，请检查接入配置。')
    : action === 'install' ? (en ? 'Install ' + agent.name + ' to resume. Your history and draft will be kept.'
      : '已找到历史记录。续接需要安装 ' + agent.name + '，记录和草稿会保留。')
    : action !== 'chat' ? (en ? 'Connect this agent to continue.' : '连接原助手后可继续。')
    : noHandoff ? (en ? 'No transcript available. Check the original agent and workspace.' : '没有可交接的历史正文，请核对原助手、工作目录和连接状态。')
    : native && plan.nativeOnly
      ? (en ? 'The original thread will be checked before sending. Earlier messages remain in the original client.'
        : '发送前会核对原会话。早期消息仅在原客户端可见。')
    : native && plan.needsCheck
      ? (en ? 'Check resume support before sending. Your draft is kept if unavailable.' : '发送前会确认能否续接原会话，无法续接时保留草稿。')
    : native && plan.antigravityDesktop
      ? (en ? 'Continue the original thread. Quit Antigravity Desktop before sending.' : '将续接桌面版原会话，发送前请退出 Antigravity 桌面版。')
    : native ? (en ? 'Continue in the original thread' : '将接续原会话')
    : agentId !== plan.agentId ? (en ? 'Send a redacted summary to ' + agent?.name : '将向 ' + agent?.name + ' 交接脱敏摘要')
    : plan.problem === 'missingThread' ? (en ? 'Original thread unavailable. Send a redacted summary to a new thread.' : '未找到可核实的原会话，将用脱敏摘要开启新会话。')
    : plan.problem === 'account' ? (en ? 'The account or service changed. Continue with a redacted summary.' : '账号或服务绑定已变化，将用脱敏摘要交接。')
    : plan.problem === 'unsupported' ? (en ? 'This version cannot restore the thread. Continue with a redacted summary.' : '当前版本未提供原会话恢复能力，将用脱敏摘要交接。')
    : plan.problem === 'directory' || (plan.native || plan.needsCheck) && cwd !== plan.cwd
      ? (en ? 'Different workspace. Continue with a redacted summary.' : '工作目录与原会话不同，将用脱敏摘要交接。')
    : plan.native && plan.nativePermission && cwd === plan.cwd
      ? (en ? 'Different permissions. Continue with a redacted summary.' : '权限与原会话不同，将用脱敏摘要续聊')
      : (en ? 'Start a new thread with a redacted summary' : '无法直接续接，将用脱敏摘要开启新会话');
  const session: Session = {
    id: draftId, title: '', agentId, kind: 'direct', cwd: cwd || undefined,
    permissionMode: permission, reasoningEffort: effort, model: models.selectedModel,
    createdAt: new Date(), messages: [],
  };

  async function submit(message: string) {
    if (submitting.current || unsupported || action !== 'chat' || needsDirectory || noHandoff || (native && occupied)) return;
    submitting.current = true;
    setBusy(true);
    try {
      const res = await api.post(endpoint(plan.key), {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: plan.revision, agentId, model: models.selectedModel, cwd,
          reasoningEffort: effort, permissionMode: permission }),
      });
      const data = await res.json();
      if (res.status === 409 && mounted.current) {
        const refresh = await api.get(endpoint(plan.key)).catch(() => undefined);
        if (refresh?.ok && mounted.current) onPlan(await refresh.json());
      }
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
        {canMatch && originalMode && <button type="button" className="tc-btn-secondary" disabled={busy}
          onClick={() => setPermission(originalMode)}>
          {originalMode === 'bypassPermissions' ? (en ? 'Use original full access' : '切换到原权限（完全访问）')
            : originalMode === 'acceptEdits' ? (en ? 'Use original edit access' : '切换到原权限（允许编辑）')
            : (en ? 'Use original read-only access' : '切换到原权限（只读）')}
        </button>}
        {plan.active && <NativeFollowup item={plan.active} />}
        {hidden && <button type="button" className="tc-btn-secondary" disabled={busy}
          onClick={() => void restore(agentId)}>{en ? 'Restore agent' : '恢复助手'}</button>}
        {!hidden && agent && action !== 'chat' && <button type="button" className="tc-btn-secondary"
          onClick={() => onSetup(agentId, action === 'details' ? undefined : action)}>
          {action === 'install' ? (en ? 'Install' : '去安装') : action === 'key' ? (en ? 'Set API key' : '填写 API 密钥')
            : action === 'login' ? (en ? 'Sign in' : '去登录') : (en ? 'Check connection' : '检查连接')}
        </button>}
      </div>
    </div>
    <ChatInput {...models} session={session} draftExtras={extras} inputValue={text}
      onChange={value => { if (!submitting.current) { setText(value); writeDraftItem(draftPrefix + draftId, value); } }}
      permissionSupport={agent?.permissionSupport} permissionMode={permission} onPermissionModeChange={setPermission}
      reasoningEffort={effort} onReasoningEffortChange={setEffort}
      isLoading={false} onStop={() => {}} sendBlocked={busy || unsupported || noHandoff || needsDirectory || action !== 'chat' || (native && occupied)}
      agentControls={<NewChatControls agents={agents} agentId={agentId} existing disabled={busy}
        onSelectAgent={id => { if (id !== agentId) { setEffort(''); setPermission(initialPermission(id)); select(id); } }} />}
      onSend={message => { void submit(message); return false; }} />
  </div>;
}
