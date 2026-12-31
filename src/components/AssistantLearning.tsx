import { useEffect, useRef, useState } from 'react';
import { CalendarClock, ChevronDown, ChevronRight, Lightbulb, MessageCircle, PencilLine } from 'lucide-react';
import { MessagePlugin, Popconfirm } from 'tdesign-react';
import { discussionDraft, isLearningDiscussion, type LearnedPattern, type PersonalLearning, type UpcomingPlan } from '../../shared/personal-agent';
import { daySeenKey } from '../../shared/assistant-day';
import type { Message } from '../types';
import { api } from '../api';
import { useTranslation } from '../i18n';
import { CompactButton } from './CompactButton';
import { SettingDisclosure } from './SettingDisclosure';
import './assistant-learning.css';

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
        let id = badge.available && seen !== badge.offerId ? badge.offerId : undefined;
        if (!badge.available) {
          const day = await api.get('/api/assistant/personal/day?badge=1', { signal:req.signal, cache:'no-store' });
          if (day.ok) {
            const { stamp } = await day.json();
            if (stamp && stamp !== localStorage.getItem(daySeenKey)) id = stamp;
          }
        }
        if (!req.signal.aborted) setOffer(id);
      } catch { /* Keep the last known badge while reconnecting. */ }
    };
    void refresh();
    const timer = window.setInterval(refresh, 60000);
    document.addEventListener('visibilitychange', refresh);
    return () => { current?.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [running, enabled, viewing, monitoring]);
  return enabled && (!viewing || document.hidden) ? offer : undefined;
}

export function useAssistantLearning(open: boolean, revision: number, onDraft: (text: string, session?: string) => void) {
  const [view, setView] = useState<PersonalLearning>();
  const [reloadId, setReloadId] = useState(0);
  const [failed, setFailed] = useState(false);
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
        if (!req.signal.aborted) { setView(result); setFailed(false); }
      }).catch(() => { if (!req.signal.aborted) setFailed(true); });
    };
    read();
    const timer = window.setInterval(read, open ? 5000 : 60000);
    document.addEventListener('visibilitychange', read);
    return () => { request.current?.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', read); };
  }, [open, revision, busy, reloadId]);

  async function change(action: string, id?: string, preference?: string, expectedLabel?: string) {
    if (busy) return;
    request.current?.abort();
    setBusy(true);
    setError('');
    try {
      const response = await api.post(path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, id, preference, expectedLabel }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setView(result);
      setFailed(false);
      if (action === 'draft' && view?.offer) onDraft(view.offer.draft);
      if (action === 'topicDraft' && result.topic) onDraft(result.topic.draft, result.topic.id);
      if (action === 'planDraft' && result.prepare) {
        onDraft(preparationDraft(result.prepare, en), result.prepare.sessionId);
      }
      if (action === 'planRemind') void MessagePlugin.success(en ? 'Reminder set for 30 minutes before' : '已设好提醒，会提前 30 分钟提醒你');
      const feedback: Record<string, string> = en
        ? { correct: 'Private preference saved', dismiss: 'Ignored for 90 days', forget: 'Inference forgotten', clear: 'Learning history cleared' }
        : { correct: '已保存为私有偏好', dismiss: '90 天内不再使用这条判断', forget: '已忘记这条判断', clear: '已清空学习记录' };
      if (feedback[action]) void MessagePlugin.success(feedback[action]);
      return true;
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  return { view, change, busy, error, en, failed, reload: () => setReloadId(n => n + 1) };
}

type Learning = ReturnType<typeof useAssistantLearning>;

function planTime(due: number, en: boolean) {
  const date = new Date(due);
  const today = new Date();
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const day = date.toDateString() === today.toDateString() ? (en ? 'Today' : '今天')
    : date.toDateString() === tomorrow.toDateString() ? (en ? 'Tomorrow' : '明天')
    : date.toLocaleDateString(en ? 'en' : 'zh-CN', { month:'short', day:'numeric' });
  return day + ' ' + date.toLocaleTimeString(en ? 'en-GB' : 'zh-CN', { hour:'2-digit', minute:'2-digit', hourCycle:'h23' });
}

function preparationDraft(plan: UpcomingPlan, en: boolean) {
  const task = en ? {
    meeting:'Draft a short speaking outline with the main point, supporting evidence and decisions needed.',
    reply:'Draft a reply covering the questions, commitments and next steps. Do not send it.',
    delivery:'Check the deliverables against the requirements and list the missing pieces in priority order.',
  } : {
    meeting:'请按开场、关键依据、需要讨论的决定，帮我起草一份能直接照着讲的简短提纲。',
    reply:'请逐项核对对方的问题，起草一份回复，标出需要我确认的承诺。不要代发。',
    delivery:'请对照要求检查现有材料，按紧急程度列出还缺什么、怎么补。不要直接提交。',
  };
  const date = new Date(plan.due).toLocaleString(en ? 'en-GB' : 'zh-CN', { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23' });
  return en ? `For “${plan.title}” on ${date}, use this conversation and check what has changed. ${task[plan.kind]} Flag missing facts.`
    : `我在${date}要${plan.title}。结合这段对话，先核实之前提到的问题哪些已经解决。${task[plan.kind]}缺少实际材料时先标出待补项，不编造内容。`;
}

export function PlanSuggestion({ plan, learning, onOpen }: {
  plan: UpcomingPlan; learning: Learning; onOpen: (session: string, message: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { en, change, busy, error } = learning;
  const help = en ? { meeting:'Shall we prepare an outline?', reply:'Shall we draft a reply?', delivery:'Shall we check what’s missing?' }
    : { meeting:'要一起过一遍提纲吗？', reply:'要先拟一版回复吗？', delivery:'要先核对一下还缺什么吗？' };
  const first = plan.points[0];
  const hint = first && first.length <= 32 && !expanded
    ? (en ? `Last time we noted “${first}”.` : `上次提到「${first}」。`) : help[plan.kind];
  const text = planTime(plan.due, en) + ' ' + plan.title + (en ? '. ' : '。') + hint;
  const remaining = plan.due - Date.now();
  return <div data-plan-suggestion>
    <button type="button" className="assistant-suggestion" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <span className="assistant-bulb"><CalendarClock size={16} aria-hidden="true" /></span>
      <span className="assistant-suggestion-text" title={text}>{text}</span>
      <span className="assistant-review">{expanded ? (en ? 'Less' : '收起') : en ? 'Prepare' : '看看准备项'}
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
    </button>
    {expanded && <div className="assistant-plan-details">
      {plan.points.length > 0 && <div className="assistant-plan-points">
        <div className="flex items-center justify-between gap-1">
          <span>{en ? 'From the earlier reply' : '上次提到的待确认项'}</span>
          <CompactButton variant="text" onClick={() => onOpen(plan.sessionId, plan.answerId)}>{en ? 'See reply' : '查看回复'}</CompactButton>
        </div>
        {plan.points.map(point => <p key={point}>{point}</p>)}
      </div>}
      <div className="assistant-plan-source">
        <details>
          <summary><ChevronRight size={14} aria-hidden="true" />{en ? 'Preview draft' : '预览草稿'}</summary>
          <p>{preparationDraft(plan, en)}</p>
        </details>
        <CompactButton variant="text" onClick={() => onOpen(plan.sessionId, plan.messageId)}>{en ? 'See plan' : '查看原话'}</CompactButton>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <CompactButton disabled={busy} theme="primary" onClick={() => void change('planDraft', plan.id)}>
          {en ? 'Draft in original chat' : '加入原对话草稿'}</CompactButton>
        {remaining > 30 * 60000 && <CompactButton disabled={busy} variant="outline" onClick={() => void change('planRemind', plan.id)}
          title={en ? 'Follows clear changes and cancellations in the source chat until manually edited' : '原对话明确改期或取消时同步调整，手动修改提醒后停止同步'}>
          {en ? 'Remind 30 min before' : '提前半小时提醒'}</CompactButton>}
        {remaining > 35 * 60000 && <CompactButton disabled={busy} variant="text" onClick={() => void change('planLater', plan.id)}>
          {en ? 'Later' : '稍后再看'}</CompactButton>}
        <CompactButton disabled={busy} variant="text" onClick={() => void change('planDismiss', plan.id)}>
          {en ? 'Dismiss' : '不用了'}</CompactButton>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>}
  </div>;
}

// A suggestion is editable text only. Only a local click on the form can save it.
export function DiscussionPreference({ learning, messages, discussion, onClose }: {
  learning: Learning;
  messages: Message[];
  discussion: { id: string; label: string; after?: string };
  onClose: () => void;
}) {
  const { view, en, busy, change, error } = learning;
  const [edited, setEdited] = useState<string>();
  const last = messages.at(-1);
  if (!view?.enabled || !last || last.role !== 'assistant' || last.isStreaming || last.error || learning.failed) return null;
  const current = view.patterns.find(item => item.id === discussion.id && item.label === discussion.label);
  if (!current) return null;
  // Only offer a save on a fresh reply to this discussion or its short follow-up.
  const recent = messages.slice(-8);
  const start = discussion.after ? recent.findIndex(m => m.id === discussion.after) : -1;
  if (discussion.after && start < 0) return null;
  if (!recent.slice(start + 1).some(m => m.role === 'user' && isLearningDiscussion(m.content) && m.content.includes(current.label))) return null;
  const proposed = last.content.trim().match(/(?:^|\n)(?:建议记住\s*「([^「」\n]{1,120})」|Suggest remembering\s*“([^“”\n]{1,120})”)[。.]?$/i);
  const suggestion = (proposed?.[1] || proposed?.[2])?.trim();
  if (!suggestion) return null;
  const value = edited ?? suggestion;
  return <form className="tc-chat-column learning-confirm tc-card" data-learning-confirm onSubmit={async event => {
    event.preventDefault();
    if (value.trim() && await change('correct', current.id, value.trim(), current.label)) onClose();
  }}>
    <label className="block text-secondary">
      <span className="block truncate" title={current.label}>{en ? 'Replace this inference with a private preference' : '保存后将替代这条判断'}「{current.label}」</span>
      <input className="tc-input mt-1 w-full px-2" maxLength={120} value={value} disabled={busy}
        onChange={event => setEdited(event.currentTarget.value)} />
    </label>
    {error && <p role="alert" className="text-secondary text-[var(--td-error-color)]">{error}</p>}
    <div className="learning-row mt-2 justify-end">
      <CompactButton variant="text" disabled={busy} onClick={onClose}>{en ? 'Skip' : '暂不保存'}</CompactButton>
      <CompactButton type="submit" theme="primary" disabled={busy || !value.trim()}>{en ? 'Save private preference' : '保存为私有偏好'}</CompactButton>
    </div>
  </form>;
}

function ReviewControls({ learning }: { learning: Learning }) {
  const { view, change, busy, en } = learning;
  const review = view?.review;
  if (!review || !view?.enabled) return null;
  const { budget, native } = review;
  const number = (value: number) => value.toLocaleString(en ? 'en' : 'zh-CN');
  const date = (at: number) => new Date(at).toLocaleString(en ? 'en' : 'zh-CN', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  return <div className="grid min-w-0 gap-3" data-codex-review>
    <section className="tc-card tc-card--lg learning-card">
      <div className="learning-row">
        <h3>{en ? 'Daily review with ' + review.reviewer : review.reviewer + ' 每日复盘'}</h3>
        {review.enabled ? <>
          <CompactButton variant="outline" disabled={busy || review.running || budget.used} onClick={() => void change('reviewNow')}>
            {review.running ? (en ? 'Reviewing' : '复盘中') : (en ? 'Review now' : '立即复盘')}
          </CompactButton>
          <CompactButton variant="outline" disabled={busy} onClick={() => void change('stopReview')}>
            {en ? 'Turn off' : '关闭复盘'}
          </CompactButton>
        </> : <CompactButton theme="primary" disabled={busy} onClick={() => void change('startReview')}>
          {en ? 'Enable review' : '开启复盘'}
        </CompactButton>}
      </div>
      <p className="learning-note">{en
        ? `Only selected, redacted excerpts go to ${review.reviewer}. No tools are used. Manual and failed attempts count toward one call a day, up to ${number(budget.maxChars)} characters including instructions. Uses account quota.`
        : `Clab 在本机筛选后，只把脱敏片段交给 ${review.reviewer}，不调用工具。每天最多 1 次，手动和失败都计次。每次最多 ${number(budget.maxChars)} 字符（含指令），使用账号额度。`}</p>
      {(review.enabled || budget.used) && <div className="learning-stats" data-review-budget>
        <strong>{en ? `Reviews today ${budget.calls}` : `今日复盘 ${budget.calls} 次`}</strong>
        {budget.chars != null && <span>{en ? `Input ${number(budget.chars)} characters` : `输入 ${number(budget.chars)} 字符`}</span>}
        {budget.used && <span>{budget.tokens != null ? `${number(budget.tokens)} tokens` :
          en ? 'Token usage unavailable' : '未收到 token 用量'}</span>}
        {budget.used && <span>{en ? 'Limit resets ' : '次数重置于 '}{date(budget.resets)}</span>}
      </div>}
      {review.enabled && <div role="status" className="learning-stats">
        <strong>{en ? `Clab reviewed ${number(review.reviewed)} turns, ${number(review.pending)} pending` : `Clab 已复盘 ${number(review.reviewed)} 轮，待筛选 ${number(review.pending)} 轮`}</strong>
        {review.last > 0 && <span>{en ? 'Last ' : '上次复盘 '}{date(review.last)}</span>}
        {!review.running && review.next > Date.now() && <span>{en ? 'Next check ' : '下次检查 '}{date(review.next)}</span>}
        {review.error && <span className="text-[var(--td-error-color)]">{review.error}</span>}
      </div>}
    </section>
    {(review.enabled || native.enabled) && <section className="tc-card tc-card--lg learning-card">
      <div className="learning-row">
        <h3>{en ? 'Other agents on this device' : '本机其他 Agent 的历史'}</h3>
        <CompactButton variant="outline" disabled={busy} onClick={() => void change(native.enabled ? 'disableNative' : 'enableNative')}>
          {native.enabled ? (en ? 'Exclude history' : '移出复盘') : (en ? 'Include history' : '纳入复盘')}
        </CompactButton>
      </div>
      <p className="learning-note">{en
        ? 'Includes local Codex and Claude Code history, including archived imports. All sources share the daily limit.'
        : '包括 Codex、Claude Code 等客户端的本机记录和已归档的外部会话。所有来源共用每日额度。移出后助理将停用相关判断。'}</p>
      {native.enabled && <div data-native-history>
        {native.scanned ? <dl className="learning-metrics">
          {([[en ? 'Chats' : '已整理会话', native.conversations], [en ? 'Unique turns' : '去重后轮数', native.pairs],
            [en ? 'Selected turns' : '候选轮数', native.candidates], [en ? 'Reviewed turns' : '模型已复盘轮数', native.reviewed]
          ] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{number(value)}</dd></div>)}
        </dl> : <p className="learning-note">{en ? 'Waiting for local indexing' : '等待本机整理'}</p>}
        {native.partial && <p className="learning-note">{en ? 'Some sources could not be read.' : '部分来源未能读取。'}</p>}
      </div>}
    </section>}
  </div>;
}

export function LearningPanel({ learning, settings, onOpen, onLibrary, onLater, onDiscuss }: {
  onDiscuss: (item: LearnedPattern, prompt: string) => void;
  settings: boolean;
  onLater: (id: string) => void;
  onLibrary: (key: string) => void;
  learning: Learning; onOpen: (session: string, message: string) => void;
}) {
  const { view, change, busy, error, en, failed } = learning;
  const [edit, setEdit] = useState<{ id: string; value: string }>();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [manual, setManual] = useState<string>();
  const names = en ? { correction: 'Correction', habit: 'Habit', work: 'Recent work', sequence: 'Usual next step' }
    : { correction: '你曾纠正过', habit: '工作习惯', work: '近期工作', sequence: '常做的下一步' };
  const dismiss = (id: string) => <CompactButton variant="text" theme="default" disabled={busy}
    onClick={() => void change('dismiss', id)}>{en ? 'Ignore for 90 days' : '忽略 90 天'}</CompactButton>;
  const issue = error || (failed && (en ? 'Could not refresh learning. Try refreshing again.' : '无法读取学习记录，请点击右上角刷新。'));
  if (!view) return <p role="status" className="learning-note">{issue || (en ? 'Loading…' : '正在读取学习记录…')}</p>;
  const { offer } = view;
  const basis = offer && view.patterns.find(item => item.id === offer.id);
  const discuss = (item: LearnedPattern, suggestion?: string) =>
    <CompactButton variant="outline" theme="primary" disabled={busy} data-learning-discuss={item.id}
      icon={<MessageCircle size={14} aria-hidden="true" />}
      title={en ? 'Draft a question to review before sending' : '把这条内容和问题带到输入框，你可以修改后再发送'}
      onClick={() => onDiscuss(item, discussionDraft(item, en, suggestion))}>
      {suggestion ? (en ? 'Discuss first' : '先聊聊建议') : (en ? 'Discuss' : '和助理聊聊')}
    </CompactButton>;
  return <section data-learning className="learning-panel">
    {issue && <p role="alert" className="text-secondary text-[var(--td-error-color)]">{issue}</p>}
    {settings ? <>
      <section className="tc-card tc-card--lg learning-card">
        <div className="learning-row">
          <h3>{en ? 'Learn from conversations' : '从对话中学习'}</h3>
          <CompactButton variant="outline" disabled={busy} onClick={() => void change(view.enabled ? 'pause' : 'resume')}>
            {view.enabled ? (en ? 'Pause learning' : '暂停学习') : (en ? 'Resume learning' : '恢复学习')}
          </CompactButton>
        </div>
        <p className="learning-note">{view.enabled ? (en
          ? 'Skips pure mode, excluded chats, archived Clab chats, groups and background jobs. Pausing stops collection and use of inferences.'
          : '跳过纯净模式、已排除或归档的 Clab 会话、群聊和后台任务。暂停后不再收集线索，也不使用已有判断。')
          : (en ? 'Paused. Resume to collect and use inferences again.' : '学习已暂停。恢复后助理才能继续学习和参考已有判断。')}</p>
      </section>
      <ReviewControls learning={learning} />
      <div className="learning-row">
        <Popconfirm placement="top-left" theme="danger" confirmBtn={en ? 'Confirm reset' : '确认清空'} cancelBtn={en ? 'Cancel' : '取消'}
          content={en ? 'Clear learning history and ignored items? Chats and saved preferences will remain.' : '清空学习记录和忽略项？原对话和已保存的偏好会保留。'}
          onConfirm={() => void change('clear')}>
          <CompactButton variant="text" theme="danger" disabled={busy}>{en ? 'Reset learning' : '清空学习记录'}</CompactButton>
        </Popconfirm>
      </div>
    </> : <>
      {view.unavailable && <p role="status" className="learning-note">{en ? 'Unable to verify chat access.' : '暂时无法核实可用会话，已跳过学习。'}</p>}
      {!view.enabled && <div className="learning-row">
        <span className="mr-auto text-body">{en ? 'Learning is paused.' : '主动学习已暂停，助理不会参考已有判断。'}</span>
        <CompactButton variant="outline" disabled={busy} onClick={() => void change('resume')}>{en ? 'Resume learning' : '恢复学习'}</CompactButton>
      </div>}
      {offer && <section className="tc-card tc-card--lg learning-card learning-offer" data-learning-offer>
        <h3><Lightbulb size={16} aria-hidden="true" />{en ? 'Suggested next step' : '助理建议'}</h3>
        <p className="learning-text">{offer.label}</p>
        <p className="learning-note">{en ? 'Discuss the plan first, or draft the task. You can edit both before sending.' : '不确定怎么做，可以先和助理商量。想直接交办就加入草稿，发送后才会执行。'}</p>
        <div className="learning-row">
          {basis && discuss(basis, offer.label)}
          <CompactButton disabled={busy} theme="primary" onClick={() => void change('topicDraft', offer.id)}>
            {en ? 'Draft in a new chat' : '另开对话起草'}
          </CompactButton>
          <CompactButton disabled={busy} variant="outline" onClick={() => void change('draft', offer.id)}>
            {en ? 'Add to draft' : '加入草稿'}
          </CompactButton>
          <CompactButton disabled={busy} variant="outline" onClick={() => onLater(offer.id)}
            title={en ? 'Keep this suggestion here without another alert' : '保留在「主动学习」里，不再主动提醒这条建议'}>
            {en ? 'Later' : '稍后再看'}
          </CompactButton>
          {dismiss(offer.id)}
        </div>
        <SettingDisclosure label={en ? 'Preview draft' : '预览草稿'} key={offer.id}>
          <p className="learning-text whitespace-pre-wrap">{offer.draft}</p>
        </SettingDisclosure>
      </section>}
      {view.enabled && !view.unavailable && <div>
        <h3>{en ? 'Assistant inferences' : '助理的判断'} <span className="learning-count">{view.patterns.length}</span></h3>
        <p className="learning-note mt-1">{view.patterns.length ? (en
          ? 'Choose an inference to discuss. Edit the question in chat before sending it.'
          : '选一条和助理聊聊。问题会放进输入框，你可以补充情况，发送后再一起判断。')
          : (en ? 'No patterns yet.' : '还在了解你。明确纠正或跨会话、跨天重复的做法会出现在这里。')}</p>
      </div>}
      {view.patterns.map(item => {
        const editing = edit?.id === item.id;
        const showing = expanded.has(item.id);
        const count = item.count + (item.origin ? (en ? ' turns' : ' 轮对话') : (en ? ' times' : ' 次'));
        return <article key={item.id} className="tc-card tc-card--lg learning-card" data-learning-item={item.id}>
          <div className="learning-meta">
            <strong>{names[item.kind]}</strong>
            <span>{item.origin ? (en ? 'Daily review' : '每日复盘') : (en ? 'Local analysis' : '本机整理')}</span>
            <span>{count}</span>
            {item.localOnly && <span>{en ? 'Local only, excluded from chat context' : '仅本机，不自动带入对话'}</span>}
          </div>
          <p className="learning-text">{item.label}</p>
          <div className="learning-row">
            {!!item.sources.length && <CompactButton theme="default" variant="text" className="learning-sources"
              aria-expanded={showing} onClick={() => setExpanded(prev => {
                const next = new Set(prev);
                if (showing) next.delete(item.id); else next.add(item.id);
                return next;
              })}>
              {showing ? (en ? 'Hide sources' : '收起来源') : (en ? 'View sources' : '查看来源')}
              <ChevronDown size={14} aria-hidden="true" className={showing ? 'rotate-180' : undefined} />
            </CompactButton>}
            <div className="learning-row ml-auto">
              {discuss(item)}
              <CompactButton variant="text" theme="default" aria-expanded={manual === item.id}
                disabled={busy} onClick={() => { setManual(manual === item.id ? undefined : item.id); setEdit(undefined); }}>
                {manual === item.id ? (en ? 'Close' : '收起') : (en ? 'Manage' : '自己处理')}
                <ChevronDown size={14} aria-hidden="true" className={manual === item.id ? 'rotate-180' : undefined} />
              </CompactButton>
            </div>
          </div>
          {manual === item.id && !editing && <div className="learning-row border-t border-[var(--tc-edge)] pt-2">
              <p className="learning-note w-full">{en ? 'Correct to save a private preference. Ignore temporarily or forget an outdated inference.'
                : '更正会保存为私有偏好。暂时不想用可以忽略，过时的判断可以忘记。'}</p>
              <CompactButton variant="outline" disabled={busy} icon={<PencilLine size={14} aria-hidden="true" />}
                onClick={() => setEdit({ id: item.id, value: '' })}>{en ? 'Correct' : '更正'}</CompactButton>
              {dismiss(item.id)}
              <Popconfirm placement="top-right" theme="danger" confirmBtn={en ? 'Forget' : '确认忘记'} cancelBtn={en ? 'Cancel' : '取消'}
                content={en ? 'Forget this inference? Chats and saved preferences stay. New messages can teach it again.' : '忘记这条判断？保留原对话和已保存的偏好，今后只从新消息重新学习。'}
                onConfirm={() => void change('forget', item.id)}>
                <CompactButton variant="outline" theme="default" disabled={busy}>{en ? 'Forget' : '忘记'}</CompactButton>
              </Popconfirm>
          </div>}
          {showing && <div className="learning-evidence" data-learning-sources>
            {item.sources.map(source => <button type="button" key={source.sessionId + ':' + source.messageId} title={source.title}
              onClick={() => source.libraryKey ? onLibrary(source.libraryKey) : onOpen(source.sessionId, source.messageId)}>
              <span className="min-w-0 truncate">{source.agentId}　{source.title}</span>
              {!!source.at && <time>{new Date(source.at).toLocaleString(en ? 'en' : 'zh-CN', {
                month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
              })}</time>}
              <ChevronRight size={14} aria-hidden="true" />
            </button>)}
          </div>}
          {editing && <form className="learning-row" onSubmit={async event => {
            event.preventDefault();
            if (edit.value.trim() && await change('correct', item.id, edit.value.trim(), item.label)) setEdit(undefined);
          }}>
            <label className="w-full text-secondary">
              {en ? 'What should the assistant remember instead?' : '你希望助理以后怎么做？保存后，私有偏好会替代这条判断。'}
              <input autoFocus className="tc-input mt-2 w-full px-2" maxLength={120} value={edit.value} disabled={busy}
                onChange={event => setEdit({ ...edit, value: event.currentTarget.value })} />
            </label>
            <CompactButton variant="outline" className="ml-auto" disabled={busy} onClick={() => setEdit(undefined)}>{en ? 'Cancel' : '取消'}</CompactButton>
            <CompactButton type="submit" theme="primary" disabled={busy || !edit.value.trim()}>
              {en ? 'Save private preference' : '保存为私有偏好'}
            </CompactButton>
          </form>}
        </article>;
      })}
    </>}
  </section>;
}
