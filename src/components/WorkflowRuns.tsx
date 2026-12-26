import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { WorkflowRecovery, WorkflowRunDetail, WorkflowRunSummary } from '../../shared/workflow-runs';
import { api } from '../api';
import { useTranslation } from '../i18n';

interface Props {
  sessionId: string;
  running: boolean;
  onRun: (source: string, recovery?: WorkflowRecovery) => void;
}

export function WorkflowRuns({ sessionId, running, onRun }: Props) {
  const en = useTranslation().locale === 'en';
  const [selected, select] = useState('');
  const [revision, refresh] = useState(0);
  const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
  const [detail, setDetail] = useState<WorkflowRunDetail>();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [confirmed, confirm] = useState(false);
  const labels = en
    ? { running: 'Running', failed: 'Failed', interrupted: 'Interrupted', complete: 'Completed' }
    : { running: '运行中', failed: '失败', interrupted: '中断', complete: '完成' };

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ sessionId });
    if (selected) query.set('runId', selected);
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const response = await api.get('/api/workflow/runs?' + query, { signal: controller.signal });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (selected) {
          if (data.id !== selected || data.sessionId !== sessionId) throw new Error();
          setDetail(data);
        } else setRuns(data.runs);
        setStatus('ready');
        if (selected ? data.state === 'running' : data.runs.some((r: WorkflowRunSummary) => r.state === 'running')) {
          timer = setTimeout(load, 5000);
        }
      } catch {
        if (!controller.signal.aborted) setStatus('error');
      }
    };
    setStatus('loading');
    setDetail(undefined);
    confirm(false);
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, selected, revision]);

  return <>
    <div className="workflow-editor-tools">
      {selected ? <button type="button" className="workflow-link" onClick={() => select('')}>
        {en ? 'Back to runs' : '返回运行记录'}
      </button> : <span>{en ? 'Last 50 runs in this group' : '本群最近 50 次运行'}</span>}
      <button type="button" className="workflow-link" onClick={() => refresh(r => r + 1)}>{en ? 'Refresh' : '刷新'}</button>
    </div>
    {status !== 'ready' ? <p className="workflow-note" role="status">
      {status === 'error' ? (en ? 'Could not load this record. Refresh to retry.' : '记录读取失败，请刷新重试。') :
        en ? 'Loading…' : '加载中…'}
    </p> : !selected ? <>
      {!runs.length && <p className="workflow-note">{en ? 'No runs yet.' : '暂无运行记录。'}</p>}
      {runs.map(item => <button type="button" key={item.id} className="workflow-run-row" onClick={() => select(item.id)}>
        <span>{new Date(item.updatedAt).toLocaleString()}<br />
          <span className="workflow-note">{en ? 'Completed steps' : '已完成步骤'} {item.completed} / {item.completed + item.pending}</span>
        </span>
        <span>{labels[item.state]}</span><ChevronRight size={16} aria-hidden="true" />
      </button>)}
    </> : detail && detail.id === selected && <>
      <strong>{labels[detail.state]}　{en ? 'Attempt' : '执行次数'} {detail.attempt}</strong>
      {detail.error && <p className="workflow-note" role="status">{detail.error}</p>}
      <details className="workflow-reference">
        <summary><ChevronRight size={14} aria-hidden="true" />{en ? 'Saved script' : '查看本轮脚本'}</summary>
        <pre>{detail.source}</pre>
      </details>
      {detail.steps.map(step => <div className="workflow-step" key={step.sequence}>
        <strong>{step.sequence}　{step.member} {step.phase}　{step.state === 'complete' ? labels.complete :
          step.state === 'failed' ? labels.failed : detail.state === 'running' ? labels.running : en ? 'Unknown outcome' : '结果未知'}</strong>
        <p className="workflow-note">{step.preview}</p>
        {step.error && <p className="workflow-note">{step.error}</p>}
      </div>)}
      {(detail.state === 'failed' || detail.state === 'interrupted') && <div className="workflow-recovery">
        <p className="workflow-note">{en ? 'The saved script will run with previous results. Completed Agent calls are skipped.' :
          '按本轮脚本恢复，复用已完成的结果。编辑区的改动只影响新运行。'}</p>
        {detail.pending > 0 && <label>
          <input type="checkbox" checked={confirmed} onChange={e => confirm(e.currentTarget.checked)} />
          {en ? 'I checked for existing changes. Retry failed or uncertain calls even if this repeats an action.' :
            '失败或中断的步骤可能已改动文件或执行外部操作。我已核对结果，确认重试这些步骤。'}
        </label>}
        <button type="button" className="tc-btn-brand" disabled={running || (detail.pending > 0 && !confirmed)}
          onClick={() => onRun(detail.source, { runId: detail.id, attempt: detail.attempt, confirmRetry: confirmed })}>
          {en ? 'Resume from checkpoint' : '从断点继续'}
        </button>
      </div>}
    </>}
  </>;
}
