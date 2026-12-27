import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Play, Workflow, X } from 'lucide-react';
import { api } from '../api';
import { useTranslation } from '../i18n';
import type { WorkflowRecovery } from '../../shared/workflow-runs';
import { WorkflowRuns } from './WorkflowRuns';
import './workflow-dialog.css';

interface WorkflowDialogProps {
  open: boolean;
  onClose: () => void;
  sessionId: string | null;
  memberIds: string[];
  memberNames: string[];
  running: boolean;
  draft: { source?: string };
  onRun: (source: string, recovery?: WorkflowRecovery) => void;
}

const STARTER = `export default async function run(ctx) {
  const first = await ctx.assign(ctx.members()[0], '把这个需求拆成两个子任务');
  ctx.log('第一棒完成', first.text.length);
  return { chars: first.text.length };
}
`;

export function GroupWorkflowSetting(props: Omit<WorkflowDialogProps, 'open' | 'onClose'>) {
  const [open, setOpen] = useState(false);
  const en = useTranslation().locale === 'en';
  const label = en ? 'Agent workflows' : '用脚本编排 Agent';
  return <>
    <button type="button" className="group-setting-row" aria-label={label} aria-haspopup="dialog" data-chat-workflow
      onClick={() => setOpen(true)}>
      <Workflow size={15} aria-hidden="true" />
      <span><span>{label}</span><span className="clab-setting-row__hint block">{en ? 'Run a script or resume from a checkpoint' : '自定义执行步骤，或从上次中断处继续'}</span></span>
      <ChevronRight size={14} aria-hidden="true" />
    </button>
    <WorkflowDialog key={props.sessionId} {...props} open={open} onClose={() => setOpen(false)} onRun={(source, recovery) => {
      setOpen(false);
      props.onRun(source, recovery);
    }} />
  </>;
}

function WorkflowDialog({ open, onClose, sessionId, memberIds, memberNames, running, draft, onRun }: WorkflowDialogProps) {
  const en = useTranslation().locale === 'en';
  const [history, setHistory] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [source, setSource] = useState(() => draft.source ?? STARTER);
  const [loadingExample, setLoadingExample] = useState(false);
  const [feedback, setFeedback] = useState('');
  const revision = useRef(0);
  const request = useRef<AbortController | null>(null);

  const edit = (text: string) => {
    revision.current++;
    draft.source = text;
    setSource(text);
  };

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!open || !node) return;
    const trigger = document.activeElement;
    node.showModal();
    return () => {
      request.current?.abort();
      node.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [open]);

  async function loadExample() {
    if (loadingExample) return;
    const controller = new AbortController();
    request.current = controller;
    const version = revision.current;
    setLoadingExample(true);
    setFeedback('');
    try {
      const response = await api.get('/api/workflow/template', { signal: controller.signal });
      const data = await response.json();
      if (!response.ok || typeof data.template !== 'string') throw new Error();
      if (controller.signal.aborted) return;
      if (version === revision.current) edit(data.template);
      else setFeedback(en ? 'Your recent edits were kept.' : '已保留你刚才的编辑。');
    } catch {
      if (!controller.signal.aborted) setFeedback(en ? 'Example unavailable. You can keep editing.' : '完整示例未加载，可继续编辑。');
    } finally {
      if (request.current === controller) setLoadingExample(false);
    }
  }

  if (!open) return null;

  return createPortal(
    <dialog ref={dialog} className="workflow-dialog" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <form className="workflow-form" onSubmit={event => {
        event.preventDefault();
        if (!history && source.trim() && sessionId && memberIds.length && !running) onRun(source);
      }}>
        <header className="workflow-header">
          <h2 id={titleId}>{en ? 'Agent workflows' : '用脚本编排 Agent'}</h2>
          {sessionId && <button type="button" className="workflow-link" onClick={() => setHistory(h => !h)}>
            {history ? (en ? 'Script editor' : '返回编辑') : en ? 'Run history' : '运行记录'}
          </button>}
          <button autoFocus aria-label={en ? 'Close workflows' : '关闭脚本编排'} title={en ? 'Close' : '关闭'} type="button" className="tc-icon-btn" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="workflow-body">
          {history && sessionId ? <WorkflowRuns sessionId={sessionId} running={running} onRun={onRun} /> : <>
          <div className="workflow-editor-tools">
            <label htmlFor={titleId + '-script'}>{en ? 'TypeScript script' : 'TypeScript 脚本'}</label>
            <button type="button" className="workflow-link" disabled={loadingExample} onClick={() => void loadExample()}>
              {loadingExample ? (en ? 'Loading…' : '正在加载…') : en ? 'Load example' : '载入完整示例'}
            </button>
          </div>
          <textarea id={titleId + '-script'} className="workflow-editor" value={source} spellCheck={false}
            onChange={event => edit(event.currentTarget.value)} />
          {feedback && <p className="workflow-note" role="status">{feedback}</p>}
          <details className="workflow-reference">
            <summary><ChevronRight size={14} aria-hidden="true" />{en ? 'Script reference' : '脚本参考'}</summary>
            {en ? <p>Use ctx.assign, ctx.broadcast, ctx.relay or ctx.debate to send tasks to members. Results appear in the group chat.</p> : <>
            <p><code>ctx.assign(id, 任务)</code> 分派给某位成员，<code>ctx.broadcast(任务)</code> 全员并行，
              <code>ctx.relay(任务)</code> 依次传递，<code>ctx.debate(议题)</code> 发起辩论。</p>
            <p>可用 <code>ctx.memorySearch()</code>、<code>ctx.log()</code> 和 <code>ctx.note()</code>。结果显示在群聊里。</p>
            </>}
          </details>
          <p className="workflow-note">{en ? 'Only run trusted scripts. Scripts and step results are saved locally with this group.' :
            '只运行可信脚本。脚本和步骤结果随本群保存在本机。'}</p>
          </>}
        </div>
        <footer className="workflow-footer">
          <span className="workflow-note">{en ? 'Members' : '成员'} {memberNames.length ? memberNames.join(en ? ', ' : '、') : en ? 'None' : '暂无'}</span>
          <button type="button" className="tc-btn-secondary" onClick={onClose}>{en ? 'Close' : '关闭'}</button>
          {!history && <button type="submit" className="tc-btn-brand" disabled={!sessionId || !memberIds.length || !source.trim() || running}>
            <Play size={16} aria-hidden="true" />{running ? (en ? 'Running…' : '正在运行…') : en ? 'Run' : '运行'}
          </button>}
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
