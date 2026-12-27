import { useEffect, useRef, useState } from 'react';
import type { PersonalLearning } from '../../shared/personal-agent';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';

const path = '/api/assistant/personal/learning';

const seenOfferKey = 'clab.assistant.seenOffer';

export function useSeenOffer(id?: string) {
  useEffect(() => {
    if (!id) return;
    const mark = () => {
      if (document.hidden) return;
      try { localStorage.setItem(seenOfferKey, id); } catch { /* Storage may be disabled. */ }
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [id]);
}

export function useLearningBadge(running: number, enabled: boolean, viewing: boolean, monitoring: boolean) {
  const [offer, setOffer] = useState<string>();
  useEffect(() => {
    if (!enabled) { setOffer(undefined); return; }
    let current: AbortController | undefined;
    const refresh = async () => {
      current?.abort();
      // The visible assistant has its own full learning view. Only fetch the ID elsewhere.
      if (viewing && !document.hidden) { setOffer(undefined); return; }
      if (document.hidden && !monitoring) return;
      const req = current = new AbortController();
      try {
        const res = await api.get(path + '?badge=1', { signal: req.signal, cache: 'no-store' });
        if (!res.ok) return;
        const badge = await res.json();
        let seen: string | null = null;
        try { seen = localStorage.getItem(seenOfferKey); } catch { /* Show the suggestion if unsure. */ }
        if (!req.signal.aborted) setOffer(badge.available && seen !== badge.offerId ? badge.offerId : undefined);
      } catch { /* Keep the last known badge while reconnecting. */ }
    };
    void refresh();
    const timer = window.setInterval(refresh, 60000);
    document.addEventListener('visibilitychange', refresh);
    return () => { current?.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [running, enabled, viewing, monitoring]);
  return enabled && (!viewing || document.hidden) ? offer : undefined;
}

export function useAssistantLearning(open: boolean, revision: number, onDraft: (text: string) => void) {
  const [view, setView] = useState<PersonalLearning>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController>();
  const en = useTranslation().locale === 'en';
  useEffect(() => {
    if (busy) return;
    const read = () => {
      if (document.hidden) return;
      request.current?.abort();
      const req = new AbortController();
      request.current = req;
      void api.get(path, { signal: req.signal, cache: 'no-store' }).then(async res => {
        if (!res.ok) throw new Error();
        const result = await res.json();
        if (!req.signal.aborted) setView(result);
      }).catch(() => { if (!req.signal.aborted) setView(undefined); });
    };
    read();
    const timer = window.setInterval(read, open ? 5000 : 60000);
    document.addEventListener('visibilitychange', read);
    return () => { request.current?.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', read); };
  }, [open, revision, busy]);

  async function change(action: string, id?: string, preference?: string) {
    if (busy) return;
    request.current?.abort();
    setBusy(true);
    setError('');
    try {
      const response = await api.post(path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, id, preference }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setView(result);
      if (action === 'draft' && view?.offer) onDraft(view.offer.draft);
      return true;
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  return { view, change, busy, error, en };
}

type Learning = ReturnType<typeof useAssistantLearning>;
function ReviewControls({ learning }: { learning: Learning }) {
  const { view, change, busy, en } = learning;
  const review = view?.review;
  if (!review || !view?.enabled) return null;
  const { budget, native } = review;
  const number = (value: number) => value.toLocaleString(en ? 'en' : 'zh-CN');
  const date = (at: number) => new Date(at).toLocaleString(en ? 'en' : 'zh-CN', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  return <div className="my-2 space-y-1 border-y border-[var(--tc-divider)] py-2" data-codex-review>
    <div className="flex flex-wrap items-center gap-2">
      <span className="mr-auto text-body font-medium">{en ? 'Daily review with ' + review.reviewer : review.reviewer + ' 每日复盘'}</span>
      {review.enabled ? <>
        <CompactButton variant="outline" disabled={busy || review.running || budget.used} onClick={() => void change('reviewNow')}>
          {review.running ? (en ? 'Reviewing' : '复盘中') : (en ? 'Review now' : '立即复盘')}
        </CompactButton>
        <CompactButton variant="text" disabled={busy} onClick={() => void change('stopReview')}>
          {en ? 'Turn off' : '关闭复盘'}
        </CompactButton>
      </> : <CompactButton variant="outline" disabled={busy} onClick={() => void change('startReview')}>
        {en ? 'Enable review' : '开启复盘'}
      </CompactButton>}
    </div>
    <p className="tc-hint">{en
      ? `Clab filters chats locally. Only selected, redacted excerpts go to ${review.reviewer} without tools. One attempt a day, up to ${number(budget.maxChars)} characters including instructions. Manual and failed attempts count.`
      : `先在本机筛选，有值得复盘的内容才将脱敏片段交给 ${review.reviewer}。每天最多 1 次，含指令在内最多 ${number(budget.maxChars)} 字符。手动和失败都计次，使用账号额度，不调用工具。`}</p>
    {(review.enabled || budget.used) && <div data-review-budget className="flex flex-wrap gap-x-3 gap-y-1 text-secondary">
      <span>{en ? `Reviews today ${budget.calls}` : `今日复盘 ${budget.calls} 次`}</span>
      {budget.chars != null && <span>{en ? `Input ${number(budget.chars)} characters` : `输入 ${number(budget.chars)} 字符`}</span>}
      {budget.used && <span>{budget.tokens != null ? `${number(budget.tokens)} tokens` :
        en ? 'Token usage unavailable' : '未收到 token 用量'}</span>}
      {budget.used && <span>{en ? 'Resets ' : '次数重置 '}{date(budget.resets)}</span>}
    </div>}
    {review.enabled && <div role="status" className="flex flex-wrap gap-x-3 gap-y-1 text-secondary">
      <span>{en ? `Clab reviewed ${review.reviewed} turns, ${review.pending} pending` : `Clab 已复盘 ${review.reviewed} 轮，待筛选 ${review.pending} 轮`}</span>
      {review.last > 0 && <span>{en ? 'Last ' : '上次 '}{date(review.last)}</span>}
      {!review.running && review.next > Date.now() && <span>{en ? 'Next check ' : '下次检查 '}{date(review.next)}</span>}
      {review.error && <span className="text-[var(--td-error-color)]">{review.error}</span>}
    </div>}
    {(review.enabled || native.enabled) && <>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <span className="mr-auto text-body">{en ? 'Other agents on this device' : '本机其他 Agent 的历史'}</span>
        <CompactButton variant="outline" disabled={busy} onClick={() => void change(native.enabled ? 'disableNative' : 'enableNative')}>
          {native.enabled ? (en ? 'Exclude history' : '移出复盘') : (en ? 'Include history' : '纳入复盘')}
        </CompactButton>
      </div>
      <p className="tc-hint">{en
        ? 'Includes local Codex and Claude Code history, including archived imports. All sources share the daily limit.'
        : '包含 Codex、Claude Code 等客户端的本机记录及已归档的外部历史。所有来源共用每天 1 次额度。'}</p>
      {native.enabled && <p className="text-secondary" data-native-history>{!native.scanned
        ? (en ? 'Waiting for local indexing' : '等待本机整理')
        : en ? `Scanned ${number(native.conversations)} chats, ${number(native.pairs)} unique turns. Reviewed ${number(native.reviewed)} of ${number(native.candidates)} selected turns.`
        : `本机已整理 ${number(native.conversations)} 条会话，去重后 ${number(native.pairs)} 轮。候选 ${number(native.candidates)} 轮，模型已复盘 ${number(native.reviewed)} 轮。`}
        {native.partial && (en ? ' Some sources could not be read.' : ' 部分来源未能读取。')}</p>}
    </>}
  </div>;
}

export function LearningPanel({ learning, onOpen, onLibrary, onLater }: {
  onLater: (id: string) => void;
  onLibrary: (key: string) => void;
  learning: Learning; onOpen: (session: string, message: string) => void;
}) {
  const { view, change, busy, error, en } = learning;
  const [edit, setEdit] = useState<{ id: string; action: 'correct' | 'forget'; value: string }>();
  const [clear, setClear] = useState(false);
  const [expanded, setExpanded] = useState(!!view?.offer);
  const names = en ? { correction: 'Correction', habit: 'Habit', work: 'Recent work', sequence: 'Usual next step' }
    : { correction: '纠正', habit: '习惯', work: '近期工作', sequence: '常做的下一步' };
  if (!view) return null;
  return <section data-learning className="border-b border-[var(--tc-divider)] py-2">
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        className="min-w-0 flex-1 text-left text-body font-medium">
        {en ? 'Learning from your chats' : '主动学习'}
        <span className="ml-2 text-secondary font-normal text-[var(--td-text-color-secondary)]">
          {view.enabled ? (expanded ? (en ? 'Collapse' : '收起') : (en ? 'Review' : '查看判断与来源')) : (en ? 'Paused' : '已暂停')}
        </span>
      </button>
      <CompactButton variant="outline" disabled={busy} onClick={() => void change(view.enabled ? 'pause' : 'resume')}>
        {view.enabled ? (en ? 'Pause learning' : '暂停学习') : (en ? 'Resume learning' : '恢复学习')}
      </CompactButton>
    </div>
    {expanded && <>
      <p className="tc-hint py-2">{en
        ? 'Skips pure mode, excluded chats, archived Clab chats, groups and known background jobs. Inferences never authorize actions.'
        : '跳过纯净模式、已排除会话、Clab 内的归档会话、群聊和已知后台任务。推断只供助理参考。'}</p>
      <ReviewControls learning={learning} />
      {view.unavailable && <p role="status" className="tc-hint">{en ? 'Unable to verify chat access.' : '暂时无法核实可用会话，已跳过学习。'}</p>}
      {view.offer && <div className="flex flex-wrap items-center gap-2 pb-2" data-learning-offer>
        <p className="min-w-0 flex-[1_1_16rem] break-words text-body">{view.offer.label}</p>
        <CompactButton disabled={busy} theme="primary" onClick={() => void change('draft', view.offer!.id)}>
          {en ? 'Add to draft' : '加入草稿'}
        </CompactButton>
        <CompactButton disabled={busy} variant="outline" onClick={() => onLater(view.offer!.id)}
          title={en ? 'Keep this in Follow-ups without another alert' : '保留在「跟进」里，不再主动提醒这条建议'}>
          {en ? 'Later' : '稍后再看'}
        </CompactButton>
        <CompactButton disabled={busy} variant="text" onClick={() => void change('dismiss', view.offer!.id)}
          title={en ? 'Ignore this pattern for 90 days' : '90 天内忽略这条判断'}>
          {en ? 'Dismiss' : '忽略'}
        </CompactButton>
      </div>}
      {view.patterns.map(item => <div key={item.id} className="border-t border-[var(--tc-divider)] py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-caption">{item.origin && (en ? 'Review ' : '复盘')}{names[item.kind]}
            {item.localOnly && <span title={en ? 'Excluded from automatic chat context' : '不会自动带入助理对话'}>{en ? ' (Local only)' : '（仅本机）'}</span>}
          </span>
          <span className="min-w-0 flex-1 break-words text-body">{item.label}</span>
          <span className="text-caption">{item.count}{item.origin ? (en ? ' turns' : ' 轮对话') : (en ? ' times' : ' 次')}</span>
          <CompactButton variant="text" disabled={busy} onClick={() => setEdit({ id: item.id, action: 'correct', value: '' })}>
            {en ? 'Correct' : '更正'}
          </CompactButton>
          <CompactButton variant="text" disabled={busy} onClick={() => setEdit({ id: item.id, action: 'forget', value: '' })}>
            {en ? 'Forget' : '忘记'}
          </CompactButton>
          {item.id !== view.offer?.id && <CompactButton variant="text" disabled={busy} onClick={() => void change('dismiss', item.id)}>
            {en ? 'Dismiss' : '忽略'}
          </CompactButton>}
        </div>
        {edit?.id === item.id && <div className="flex flex-wrap items-center gap-2 py-2">
          {edit.action === 'correct' ? <>
            <label className="w-full text-secondary">
              {en ? 'Replace this inference with a private preference for your assistant.' : '写下你的偏好。保存后，助理将用这条私有偏好替代原判断。'}
              <input className="tc-input mt-1 w-full" maxLength={120} value={edit.value} disabled={busy}
                onChange={event => setEdit({ ...edit, value: event.currentTarget.value })} />
            </label>
            <CompactButton theme="primary" disabled={busy || !edit.value.trim()}
              onClick={async () => { if (await change('correct', item.id, edit.value.trim())) setEdit(undefined); }}>
              {en ? 'Save private preference' : '保存为私有偏好'}
            </CompactButton>
          </> : <>
            <span className="w-full text-secondary">{en ? 'Forget this pattern and learn it again from new chats only. Keep chats and saved preferences.' : '忘记这条判断，今后只依据新消息重新学习。保留对话和已保存的偏好。'}</span>
            <CompactButton disabled={busy} onClick={async () => { if (await change('forget', item.id)) setEdit(undefined); }}>
              {en ? 'Confirm' : '确认忘记'}
            </CompactButton>
          </>}
          <CompactButton variant="text" disabled={busy} onClick={() => setEdit(undefined)}>{en ? 'Cancel' : '取消'}</CompactButton>
        </div>}
        <details open={!item.origin || undefined}>
          <summary className="cursor-pointer text-secondary">{en ? 'View sources' : '查看来源'}</summary>
          <div className="flex flex-wrap gap-x-3 gap-y-1 py-1">
            {item.sources.map(source => <button type="button" key={source.messageId} title={source.title}
              className="max-w-full truncate text-left text-secondary underline underline-offset-2"
              onClick={() => source.libraryKey ? onLibrary(source.libraryKey) : onOpen(source.sessionId, source.messageId)}>
              {source.at && new Date(source.at).toLocaleString(en ? 'en' : 'zh-CN', {
                month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
              })} {source.agentId}　{source.title}
            </button>)}
          </div>
        </details>
      </div>)}
      {view.enabled && !view.unavailable && !view.patterns.length &&
        <p className="tc-hint">{en ? 'No patterns yet.' : '还在了解你。明确纠正或跨会话、跨天重复的做法会出现在这里。'}</p>}
      <div className="flex flex-wrap items-center gap-2 pt-2">
        {clear && <>
          <span className="text-secondary">{en ? 'Keep chats and saved preferences?' : '只清空学习记录和忽略项，保留对话和已保存的偏好。'}</span>
          <CompactButton variant="outline" onClick={() => setClear(false)}>{en ? 'Cancel' : '取消'}</CompactButton>
        </>}
        <CompactButton variant="text" theme={clear ? 'danger' : 'default'} disabled={busy} onClick={() => {
          if (clear) void change('clear');
          setClear(!clear);
        }}>{clear ? (en ? 'Confirm reset' : '确认清空') : (en ? 'Reset learning' : '清空学习记录')}</CompactButton>
      </div>
    </>}
    {error && <p role="alert" className="text-secondary text-[var(--td-error-color)]">{error}</p>}
  </section>;
}
