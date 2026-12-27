import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { formatBallTps, formatTps, totalTps } from '../../shared/output-speed';
import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleCheck, CirclePause, ListChecks, Pin, PinOff, X } from 'lucide-react';
import { BALL_WINDOW_SIZE, RECENT_MINUTES, type MonitorMode, type MonitorState, type MonitorTask } from '../../shared/desktop-monitor';
import mascot from '../assets/monitor-crab.svg';
import idea from '../assets/monitor-idea.svg';
import { ActivityAvatar } from '../components/ActivityAvatar';
import { AgentAvatar } from '../components/AgentAvatar';
import { useOverflowY } from '../hooks/useOverflowY';
import { ASSISTANT_SESSION_ID } from '../../shared/assistant-session';
import { monitorBridge } from './bridge';
import './monitor.css';

const bridge = monitorBridge!;
const labels = {
  zh: {
    reveal: '显示悬浮球', speed: '实时输出估算，每秒生成的正文 Token 数',
    title: '任务监控', running: '运行中', pending: '待处理', finished: '已完成', approval: '待审批',
    decision: '待决定', failed: '失败', interrupted: '已中断', idle: '暂无任务', offline: '正在重新连接',
    open: '打开 Clab', expand: '展开任务监控，拖动可移动', pin: '保持展开', unpin: '取消固定',
    close: '隐藏桌面监控，可从托盘恢复', collapse: '收起', recent: '最近 ' + RECENT_MINUTES + ' 分钟', group: '群聊', untitled: '未命名会话',
  },
  en: {
    reveal: 'Show floating ball', speed: 'Estimated answer tokens per second',
    title: 'Task monitor', running: 'Running', pending: 'Pending', finished: 'Done', approval: 'Approval',
    decision: 'Decision', failed: 'Failed', interrupted: 'Interrupted', idle: 'No active tasks', offline: 'Reconnecting',
    open: 'Open Clab', expand: 'Expand task monitor or drag to move', pin: 'Keep open', unpin: 'Unpin',
    close: 'Hide monitor. Restore from the tray', collapse: 'Collapse', recent: 'Last ' + RECENT_MINUTES + ' min', group: 'Group', untitled: 'Untitled chat',
  },
};

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  return (hours ? hours + ':' : '') + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
}

function TaskList({ tasks, t, open }: { tasks: MonitorTask[]; t: typeof labels.zh; open: (id: string) => void }) {
  const [now, setNow] = useState(Date.now);
  const { ref, overflowing } = useOverflowY<HTMLDivElement>();
  useEffect(() => {
    if (!tasks.some(task => !task.finishedAt)) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [tasks]);
  return <div className="monitor-list tc-scroll-fade" ref={ref} data-fade={overflowing ? '1' : undefined}>
    {tasks.map(task => {
      const name = task.agentName || t.group;
      const title = task.title || t.untitled;
      return <button key={task.sessionId} className="monitor-task" data-status={task.status}
        onClick={() => open(task.sessionId)} title={title}>
        <ActivityAvatar phase={task.activity || task.status}>
          <AgentAvatar id={task.agentId} name={name} showTooltip={false} tileSize={28} />
        </ActivityAvatar>
        <span className="monitor-detail">
          <span className="monitor-title">{title}</span>
          <span className="monitor-meta"><span>{task.external ? (t === labels.zh ? '外部会话' : 'External') : name}</span><span className="monitor-status">{t[task.status]}</span></span>
        </span>
        <span className="monitor-time">
          {(task.liveTps || task.tokensPerSecond) ? <strong title={task.liveTps ? t.speed : undefined}>
            {formatTps(task.liveTps ?? task.tokensPerSecond)}
          </strong> : null}
          {task.external && task.finishedAt
          ? new Date(task.finishedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
          : duration((task.finishedAt ?? now) - task.since)}</span>
      </button>;
    })}
  </div>;
}

type Metric = { key: string; value: string; unit: string };

function BallLine({ items }: { items: Metric[] }) {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (items.length < 2) return;
    const timer = setInterval(() => setIndex(i => (i + 1) % items.length), 3200);
    return () => clearInterval(timer);
  }, [items.length]);
  const item = items[index];
  const line = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = line.current;
    if (!el) return;
    // At y=48..63 in the 80px orb, the safe chord is 52px wide. Measure
    // unscaled text so font fallback, zoom and wide glyphs cannot clip the unit.
    const fit = () => { el.style.scale = String(Math.min(1, 52 / el.offsetWidth)); };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [item.key]);
  return <strong ref={line} className="monitor-ball-speed" key={item.key} data-metric={item.key}>
    {item.value} <span>{item.unit}</span>
  </strong>;
}

function ballMetrics(tasks: MonitorTask[], speed: string, t: typeof labels.zh): Metric[] {
  const items: Metric[] = [];
  const count = (key: MonitorTask['status'], english: string) => {
    const n = tasks.filter(task => task.status === key).length;
    if (n) items.push({ key, value: n > 99 ? '99+' : String(n), unit: t === labels.zh ? t[key] : english });
  };
  count('approval', 'review');
  count('decision', 'waiting');
  count('failed', 'failed');
  count('interrupted', 'paused');
  const urgent = items.length > 0;
  count('running', 'active');
  count('finished', 'done');
  if (!speed) return items;
  const rate = { key: 'speed', value: speed, unit: 'TPS' };
  // Keep TPS in every other slot even with a long list of distinct statuses.
  return items.length ? items.flatMap(item => urgent ? [item, rate] : [rate, item]) : [rate];
}

function Monitor() {
  const [state, setState] = useState<MonitorState>();
  const [expanded, setExpanded] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [preview, setPreview] = useState(false);
  const [dock, setDock] = useState<'free' | 'drag' | 'settle' | 'tab'>('free');
  const [hovered, setHovered] = useState(false);
  const [animate, setAnimate] = useState(() => matchMedia('(prefers-reduced-motion: no-preference)').matches);
  const surface = useRef<HTMLDivElement>(null);
  const hover = useRef<number>();
  const pointer = useRef<{ x: number; y: number }>();
  const moved = useRef(false);
  const tasks = state?.tasks ?? [];
  const running = tasks.filter(task => task.status === 'running').length;
  const finished = tasks.filter(task => task.status === 'finished').length;
  const pending = tasks.length - running - finished;
  const needsInput = !!(pending || state?.assistantWaiting);
  const quiet = state?.online && !running && !needsInput;
  const live = totalTps(tasks);
  const speed = formatTps(live);
  const ballSpeed = formatBallTps(live);
  const compact = preview ? 'bar' : 'icon';
  const canTuck = compact === 'icon' && state?.edge && state.edgeHide && !expanded && !needsInput && state.online && !live;
  const mode: MonitorMode = expanded ? 'panel' : dock === 'tab' && canTuck ? 'tab' : compact;
  const snapping = mode === 'icon' && state?.edge && (dock === 'drag' || dock === 'settle');
  const taskbar = (mode === 'icon' || mode === 'bar') && dock === 'drag' && state?.overTaskbar;
  const folding = snapping && canTuck && !taskbar;
  const crab = useRef<HTMLImageElement>(null);
  const previous = useRef<MonitorState>();
  const coordinating = running > 1 && new Set(tasks.filter(task => task.delegated && task.status === 'running')
    .map(task => task.agentId)).size > 1;
  const [sleepy, setSleepy] = useState(false);
  const canRest = quiet && !hovered && !expanded && dock === 'free' && animate;
  useEffect(() => {
    if (!canRest) { setSleepy(false); return; }
    const timer = window.setTimeout(() => setSleepy(true), 120_000);
    return () => window.clearTimeout(timer);
  }, [canRest]);
  const pose = !state?.online ? 'offline' : needsInput ? 'wave' : coordinating ? 'coordinating'
    : running ? 'working' : dock === 'drag' ? 'drag' : sleepy && canRest ? 'sleep'
    : hovered && animate && dock === 'free' ? 'look' : 'idle';
  const priorPose = useRef(pose);
  useLayoutEffect(() => {
    const last = priorPose.current;
    priorPose.current = pose;
    if ((last !== 'sleep' && last !== 'drag') || !animate || folding || taskbar || pose === 'offline') return;
    crab.current?.animate([
      { scale: '1.04 .95', translate: '0 1px' },
      { scale: '.98 1.04', translate: '0 -2px' },
      { scale: '1', translate: '0 0' },
    ], { duration: 330, easing: 'ease-out' });
  }, [animate, pose, folding, taskbar]);

  function glance(event: PointerEvent<HTMLDivElement>) {
    if (!quiet || !animate || !crab.current || pointer.current) return;
    const rect = crab.current.getBoundingClientRect();
    const x = event.clientX - rect.left - rect.width * .52;
    const y = event.clientY - rect.top - rect.height * .64;
    const distance = Math.max(rect.width * .55, Math.hypot(x, y), 1);
    event.currentTarget.style.setProperty('--gaze-x', (x * 4 / distance) + '%');
    event.currentTarget.style.setProperty('--gaze-y', (y * 3 / distance) + '%');
  }

  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = state;
    if (!last || !state?.online || !animate || !crab.current || dock !== 'free') return;
    const active = last.tasks.filter(t => t.status === 'running');
    // A stop, a stale result or a disconnected monitor is not a completion.
    const done = last.online && !needsInput && !running && active.length > 0 && active.every(t =>
      tasks.some(next => next.sessionId === t.sessionId && next.status === 'finished' &&
        next.finishedAt && next.finishedAt >= t.since));
    if (!last.online || done) {
      crab.current.animate(done
        ? [{ translate: '0 0' }, { translate: '0 1px', offset: .2 }, { translate: '0 var(--monitor-jump, -4px)', offset: .5 }, { translate: '0 0' }]
        : [{ rotate: '6deg', translate: '0 2px' }, { rotate: '-3deg', translate: '0 -1px' }, { rotate: '0deg', translate: '0 0' }],
        { duration: 520, easing: 'ease-in-out' });
    }
  }, [state, animate, dock, needsInput, running, tasks]);
  const t = state?.english ? labels.en : labels.zh;

  useEffect(() => bridge.subscribe(setState), []);
  useEffect(() => {
    // SVG image documents can have a different media context than the host.
    const preference = matchMedia('(prefers-reduced-motion: no-preference)');
    const sync = () => setAnimate(preference.matches);
    preference.addEventListener('change', sync);
    return () => preference.removeEventListener('change', sync);
  }, []);
  useEffect(() => {
    collapse();
    setDock('free');
  }, [state?.revision]);
  useEffect(() => {
    // Morph the captured button in place. Replacing it mid-drag would end pointer
    // capture and prevent the user from pulling the crab back out in one gesture.
    if (dock === 'drag') return;
    if (dock === 'settle') {
      const timer = window.setTimeout(() => setDock(canTuck ? 'tab' : 'free'), animate ? 170 : 0);
      return () => window.clearTimeout(timer);
    }
    if (!canTuck) { setDock('free'); return; }
    if (hovered || dock === 'tab') return;
    const timer = window.setTimeout(() => { if (!pointer.current) setDock('settle'); }, 4000);
    return () => window.clearTimeout(timer);
  }, [canTuck, dock, hovered, animate, state?.revision]);
  useLayoutEffect(() => {
    if (!state || !surface.current) return;
    const root = document.documentElement;
    root.lang = state.english ? 'en' : 'zh-CN';
    root.classList.toggle('dark', state.dark);
    root.dataset.accentPreset = state.accent;
    // Keep the native drag target stable while the visible surface contracts.
    // Keep the pointer inside the same vertical bounds while hovering near an edge.
    const height = mode === 'icon' || mode === 'bar' ? BALL_WINDOW_SIZE : surface.current.offsetHeight + (mode === 'tab' ? 0 : 16);
    bridge.layout(mode, height);
  }, [state, mode]);

  function collapse() {
    clearTimeout(hover.current);
    setPreview(false);
    setExpanded(false);
    setPinned(false);
  }

  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') collapse(); };
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', key);
      clearTimeout(hover.current);
    };
  }, []);

  function enter() {
    setHovered(true);
    clearTimeout(hover.current);
    if (pointer.current) return;
    setDock('free');
    if (!expanded && !preview) hover.current = window.setTimeout(() => setPreview(true), mode === 'tab' ? 450 : 250);
  }

  function leave() {
    setHovered(false);
    clearTimeout(hover.current);
    if (!pinned && !pointer.current) hover.current = window.setTimeout(collapse, 380);
  }

  function endDrag() {
    if (!pointer.current) return;
    pointer.current = undefined;
    bridge.dragEnd();
    if (moved.current && mode === 'icon') setDock('settle');
    if (moved.current && mode === 'bar') setDock('free');
    if (!surface.current?.matches(':hover')) leave();
  }

  const drag = {
    onPointerDown(event: PointerEvent) {
      if (event.button !== 0) return;
      clearTimeout(hover.current);
      moved.current = false;
      pointer.current = { x: event.screenX, y: event.screenY };
      event.currentTarget.setPointerCapture(event.pointerId);
      bridge.dragStart();
    },
    onPointerMove(event: PointerEvent) {
      const start = pointer.current;
      if (!start) return;
      if (!moved.current && Math.hypot(event.screenX - start.x, event.screenY - start.y) >= 4) {
        moved.current = true;
        if (mode === 'icon' || mode === 'bar') setDock('drag');
      }
      if (moved.current) bridge.dragMove();
    },
    onLostPointerCapture: endDrag,
  };

  if (!state) return null;
  const metrics = mode === 'icon' ? ballMetrics(tasks, ballSpeed, t) : [];
  if (mode === 'icon' && !state.online) metrics.push({ key: 'offline', value: '', unit: state.english ? 'Offline' : '重连中' });
  const logo = <span className="monitor-portrait" data-looking={pose === 'look' || undefined}>
    <img ref={crab} className="monitor-mascot" alt="" data-pose={pose}
      src={animate && !folding && !taskbar ? mascot + '#' + pose : mascot} draggable={false} />
  </span>;
  const summary = <span className="monitor-summary">
    <span title={t.running} data-active={running > 0}>
      <span className="monitor-wave" aria-hidden="true"><i/><i/><i/><i/><i/></span>
      <b>{running}</b>{expanded && t.running}
    </span>
    <span title={t.pending} data-active={pending > 0}>
      <CirclePause size={16} strokeWidth={1.75}/><b>{pending}</b>{expanded && t.pending}
    </span>
    <span title={t.finished + ' (' + t.recent + ')'} data-active={finished > 0}>
      <CircleCheck size={16} strokeWidth={1.75}/><b>{finished}</b>{expanded && t.finished}
    </span>
  </span>;
  const message = !state.online ? t.offline : state.assistantWaiting ? (state.english ? 'Needs you' : '需要你处理')
    : state.assistantSuggestion ? (state.english ? 'New suggestion' : '助理有新建议') : t.idle;
  const counts = [running + ' ' + t.running, pending + ' ' + t.pending, finished + ' ' + t.finished].join(', ');
  const recent = state.english ? finished + ' done in the last ' + RECENT_MINUTES + ' min'
    : '近 ' + RECENT_MINUTES + ' 分钟完成 ' + finished + ' 项';
  const detail = speed || (pending ? pending + ' ' + t.pending : running ? running + ' ' + t.running : finished ? recent : message);
  const open = (id?: string) => { collapse(); bridge.open(id); };
  const assistantLabel = state.assistantSuggestion ? (state.english ? 'Open assistant suggestion' : '查看助理建议')
    : (state.english ? 'Open assistant follow-ups' : '查看助理待处理事项');
  const assistantButton = state.online && (state.assistantSuggestion || state.assistantWaiting) &&
    <button className="monitor-assistant" title={assistantLabel} aria-label={assistantLabel}
      onMouseEnter={() => clearTimeout(hover.current)} onClick={() => open(ASSISTANT_SESSION_ID)}>
      {state.assistantSuggestion ? <img className="monitor-idea" src={idea} alt="" draggable={false} /> : <ListChecks size={15} />}
    </button>;
  const Peek = ({ left: ChevronRight, right: ChevronLeft, top: ChevronDown, bottom: ChevronUp })[state.edge ?? 'left'];
  return <div className="monitor-window" data-edge={state.edge} data-view={mode}
    data-dock={taskbar ? 'taskbar' : folding ? 'fold' : snapping ? 'snap' : undefined} onMouseEnter={enter} onMouseLeave={leave} onPointerMove={glance}>
    <div ref={surface} className="monitor-surface" data-mode={mode} data-alert={needsInput} data-online={state.online}>
      {!expanded && mode !== 'tab' && !folding && !taskbar && assistantButton}
      {mode === 'tab' ? <button className="monitor-tab" title={t.reveal} aria-label={t.reveal} onClick={() => setDock('free')}>
        <img src={mascot} alt="" draggable={false} /><Peek size={14} strokeWidth={1.75} />
      </button> : !expanded ? <button className="monitor-compact" data-alert={pending > 0} data-live={!!live}
        aria-label={'Clab ' + (tasks.length ? counts : message) + ' ' + speed + '. ' + t.expand} {...drag} onClick={event => {
        if (!event.detail || !moved.current) { clearTimeout(hover.current); setPinned(true); setExpanded(true); }
      }}>
        {taskbar ? <>{logo}<span className="monitor-drop">{state.english ? 'To taskbar' : '松开至任务栏'}</span></> : mode === 'icon' ? <>
          {logo}
          {folding ? <Peek className="monitor-peek" size={14} strokeWidth={1.75} /> :
            metrics.length > 0 && <BallLine key={metrics.map(item => item.key).join()} items={metrics} />}
        </> : <>
          <span className="monitor-mark">{logo}</span>
          <span className="monitor-rate" title={speed ? t.speed : undefined}>{speed || 'Clab'}</span>
          {tasks.length ? summary : <span className="monitor-idle">{message}</span>}
          <ChevronDown className="monitor-chevron" size={16} strokeWidth={1.75}/>
        </>}
      </button> : <div className="monitor-panel">
        <header>
          <div className="monitor-handle" {...drag}>
            <span className="monitor-mark">{logo}</span>
            <div className="monitor-brand">
              <strong>Clab</strong>
              <span className="monitor-idle" title={speed ? t.speed : undefined}>{detail}</span>
            </div>
          </div>
          {assistantButton}
          <button className="tc-icon-btn h-8 w-8" aria-label={pinned ? t.unpin : t.pin} title={pinned ? t.unpin : t.pin}
            aria-pressed={pinned} onClick={() => setPinned(!pinned)}>
            {pinned ? <PinOff size={16} strokeWidth={1.75}/> : <Pin size={16} strokeWidth={1.75}/>}
          </button>
          <button className="tc-icon-btn h-8 w-8" aria-label={t.close} title={t.close} onClick={() => bridge.disable()}>
            <X size={16} strokeWidth={1.75}/>
          </button>
        </header>
        {tasks.length ? <>
          {summary}
          <TaskList tasks={tasks} t={t} open={open}/>
        </> : null}
        <footer>
          <button className="monitor-collapse" onClick={collapse}><ChevronUp size={15} strokeWidth={1.75}/>{t.collapse}</button>
          <button className="monitor-open" onClick={() => open()}>{t.open}<ArrowUpRight size={15} strokeWidth={1.75}/></button>
        </footer>
      </div>}
    </div>
  </div>;
}

if (bridge) createRoot(document.getElementById('root')!).render(<Monitor />);
