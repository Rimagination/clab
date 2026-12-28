import type { GroupProgressStep } from '../shared/group-progress.js';
import type { ActiveSteering } from './agents/types.js';
import type { AgentTurnResult, OrchestrationMode, OrchestratorDeps, TurnPhase } from './orchestrator.js';
import { rankMembers } from './team-plan.js';
import { instructionText } from '../shared/smart-group.js';
import { CHAT_ATTACHMENT_SEPARATOR, splitChatAttachmentPaths } from '../shared/pasted-image.js';

type Step = GroupProgressStep & { messageId?: string };
type Action = { action: 'stop'; taskId: string } | { action: 'steer'; text: string };
function attachmentFooter(paths: string[]) {
  return paths.length ? CHAT_ATTACHMENT_SEPARATOR + paths.map(path => '- ' + path).join('\n') : '';
}
export interface TaskControl {
  steering?: ActiveSteering;
  signal: AbortSignal;
  superseded(): boolean;
  prompt(text: string): string;
}

const active = new Map<string, GroupSchedule>();
const normalized = (s: string) => s.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ').replace(/[。.!！]+$/u, '');
const gap = /缺少(?:关键)?(?:证据|来源|原文)|证据不足|无法核实|尚未核实|需要(?:查证|补证)|待核实|未能确认|insufficient evidence|unverified/i;
const evidence = /https?:\/\/[^\s<>"'）】]+|(?:doi:\s*)?10\.\d{4,9}\/[^\s<>"']+|[\w.\-\\/]{1,300}\.(?:pdf|docx?|xlsx?|csv|md|json|ts|py)\b/giu;
export function sourceReferences(text: string) {
  return [...new Set(text.slice(0,64000).match(evidence))].filter(s => s.length <= 480).slice(0,10);
}

export function adjustGroup(session: string, round: string, input: unknown, attachments?: string[]) {
  const schedule = active.get(session);
  if (!schedule || round !== schedule.round) return '这一轮已经结束或已切换，请查看最新进度。';
  return schedule.adjust(input, attachments);
}

/** One round, including all mode-specific branches. The database already owns
 * message bodies, tool records and recovery. This index stores their IDs only. */
export class GroupSchedule {
  static readonly soloReply = 'solo-reply';
  private steps = new Map<string, Step>();
  private controllers = new Map<string, AbortController>();
  private cancelled = new Set<string>();
  private guidance: string[] = [];
  private guidanceFiles = new Set<string>();
  private live?: ActiveSteering;
  private onLiveChange?: (available: boolean) => void;
  private liveCount = 0;
  private submitting?: Promise<string | undefined>;
  private seen = new Set<string>();
  private sources = new Set<string>();
  private gaps = new Set<string>();
  private withdrawn = new Set<string>();
  canReplan = false;
  private results: Array<{task:string;agent:string;phase:TurnPhase;id?:string;status:string;fresh:boolean}> = [];
  private changes?: (action: Action) => void;
  private lastApplied = 0;
  private open = false;
  readonly question: string;
  readonly mode: OrchestrationMode;
  readonly round: string;
  constructor(mode: OrchestrationMode, goal: string, round = '', private readonly origin?: string) {
    this.mode = mode;
    this.question = instructionText(goal);
    this.round = round;
  }

  connect(session: string, onChange: (action: Action) => void, onLiveChange?: (available: boolean) => void) {
    this.open = true;
    this.changes = onChange;
    this.onLiveChange = onLiveChange;
    active.set(session, this);
  }
  close(session: string) {
    this.open = false;
    this.onLiveChange = undefined;
    if (active.get(session) === this) active.delete(session);
  }
  get version() { return this.guidance.length; }
  get acceptsGuidance() { return this.open && this.version < 6; }
  get changed() { return this.version > 0 || this.liveCount > 0 || this.cancelled.size > 0; }
  get pendingSteering() { return this.submitting; }
  get unapplied() { return this.lastApplied < this.version; }
  get direction() { return this.guidance.join('\n'); }
  cancelledTask(id: string) { return this.cancelled.has(id); }
  step(id: string) { return this.steps.get(id); }
  private editable(step: Step) {
    return this.open && (step.status === 'running' || step.status === 'waiting') &&
      !this.cancelled.has(step.taskId);
  }
  track(step: Step) {
    if (step.superseded) {
      this.steps.delete(step.taskId);
      this.withdrawn.add(step.taskId);
      return step;
    }
    const next = this.cancelled.has(step.taskId)
      ? { ...step, status:'stopped' as const, detail:'已按要求停止此项' } : step;
    this.steps.set(next.taskId,next);
    return {
      ...next,
      canCancel: this.editable(next) && (/^work-|^discussion-(?:open-|question-|answer-|extra$)/.test(next.taskId)
        || (['broadcast','relay','debate'].includes(this.mode) && next.task !== '汇总结果')),
      canSteer: this.acceptsGuidance && this.editable(next) && ['discussion','leader','supervisor','relay','debate'].includes(this.mode)
        && next.taskId !== 'discussion-summary' && next.taskId !== 'team-tests' && !next.taskId.startsWith('review-')
        && !['汇总结果','整理交付','整理结论与分歧'].includes(next.task),
    };
  }
  adjust(input: unknown, attachments?: string[]): string | undefined | Promise<string | undefined> {
    const action = input as Partial<Action> | null;
    if (action?.action === 'stop' && typeof action.taskId === 'string') {
      const id = action.taskId;
      const step = this.steps.get(id);
      if (!step || !this.track(step).canCancel) return '此项已结束或不能单独停止。';
      this.cancelled.add(id);
      this.controllers.get(id)?.abort();
      this.changes?.({action:'stop',taskId:id});
      return;
    }
    if (action?.action !== 'steer' || typeof action.text !== 'string' || !action.text.trim() || action.text.length > 1500)
      return '请提供 1 到 1500 字的调整要求。';
    if (!this.acceptsGuidance || (!this.controllers.has(GroupSchedule.soloReply) && ![...this.steps.values()].some(s => this.track(s).canSteer)))
      return '本轮已进入收尾阶段或达到调整次数上限。';
    const text = action.text.trim() + attachmentFooter(attachments ?? []);
    if (this.submitting) return '正在发送上一条引导。';
    if (this.live) {
      if (!this.live.submit) return 'queued';
      this.submitting = this.live.submit(text).then(result => {
        if (result === 'unavailable') return 'queued';
        this.liveCount++;
        this.changes?.({ action: 'steer', text });
        return undefined;
      }, () => '当前成员未确认收到引导，请核对后重试。').finally(() => { this.submitting = undefined; });
      return this.submitting;
    }
    this.guidance.push(action.text.trim());
    for (const path of attachments ?? []) this.guidanceFiles.add(path);
    this.changes?.({action:'steer',text});
  }

  start(id: string, phase: TurnPhase): TaskControl {
    const controller = new AbortController();
    const version = this.version;
    this.controllers.set(id,controller);
    if (this.cancelled.has(id)) controller.abort();
    if (id === GroupSchedule.soloReply) {
      // Only advertise steering for the lifetime of the adapter's receiver.
      let receiver: ActiveSteering['submit'];
      const notify = (available: boolean) => this.onLiveChange?.(available);
      this.live = {
        get submit() { return receiver; },
        set submit(value) {
          const changed = !!receiver !== !!value;
          receiver = value;
          if (changed) notify(!!value);
        },
      };
    }
    return { signal:controller.signal, steering: id === GroupSchedule.soloReply ? this.live : undefined,
      superseded: () => this.canReplan && phase === 'work' && version !== this.version, prompt: text => {
      if (!this.version || phase === 'team-review' || phase === 'team-consult') return text;
      if (phase !== 'route' && phase !== 'summary' && phase !== 'converge') this.lastApplied = this.version;
      // Keep a single attachment footer, just like a normal composer submission.
      // Paths stay out of the shared task description.
      const original = splitChatAttachmentPaths(text);
      const paths = new Set([...(original?.paths ?? []), ...this.guidanceFiles]);
      const footer = attachmentFooter([...paths]);
      return (original?.text ?? text) + '\n\n【用户在本轮补充的要求，后发优先】\n' + this.direction +
        '\n保留原有权限、独立验收和当前角色限制。仅处理与新要求相符的工作，已取消的事项不再执行。' + footer;
    }};
  }
  observe(id: string, agent: string, phase: TurnPhase, result: AgentTurnResult) {
    if (id === GroupSchedule.soloReply && this.live) {
      this.live.submit = undefined;
      this.live = undefined;
    }
    this.controllers.delete(id);
    const valid = result.status === 'ok' && !this.cancelled.has(id) && result.text.trim() && !result.text.trimStart().startsWith('CLAB_TEAM ');
    const key = valid ? normalized(result.text) : '';
    const fresh = !!key && !this.seen.has(key);
    if (key) this.seen.add(key);
    if (valid && result.messageId) {
      for (const ref of this.references(result.text)) this.sources.add(ref);
      if (this.needsEvidence(result.text)) this.gaps.add(result.messageId);
    }
    this.results.push({task:id,agent,phase,id:result.messageId,status:result.status,fresh});
    return fresh;
  }
  references(text: string) {
    return sourceReferences(text);
  }
  snapshot() {
    return { origin:this.origin, adjustments:this.version + this.liveCount, cancelled:[...this.cancelled], superseded:[...this.withdrawn],
      evidenceCount:this.sources.size, reportedGaps:[...this.gaps],
      tasks:[...this.steps.values()].map(s=>({id:s.taskId,agent:s.agentId,status:s.status})),
      results:this.results };
  }

  // Rank only interchangeable seats. Explicit membership, blind identities,
  // hard permissions and the order of a user-defined relay take precedence.
  rank(ids: string[], deps: Pick<OrchestratorDeps,
    'isUsable'|'canWork'|'capabilities'|'history'|'skillScore'|'economyCost'|'canSearch'>, skill?: 'search'|'code'|'write') {
    const eligible = ids.filter(id => deps.isUsable(id) && (deps.economyCost?.(id) ?? 0) >= 0);
    const ranked = rankMembers(eligible, {id:'seat',subtask:this.question,acceptance:'',writes:[],dependsOn:[],requires:[],covers:[]},deps,new Set());
    const fit = (id:string) => skill === 'search' ? deps.canSearch?.(id) : skill && deps.capabilities?.(id)?.includes(skill);
    return ranked.sort((a,b)=> Number(!!fit(b.id))-Number(!!fit(a.id))).map(r=>r.id);
  }
  needsEvidence(text: string) { return gap.test(text); }
  get allowLookup() {
    return !/不(?:要|能|用)?联网|禁止检索|仅讨论|只讨论|不查证|仅用所给|不要搜索|\b(?:offline|no (?:web|search)|do not (?:browse|search))\b/i.test(this.question+'\n'+this.direction);
  }
  repeated(a: string, b: string) { return !!a.trim() && normalized(a) === normalized(b); }
  get allRequested() { return /所有人|全员|每位|每人|各自|都说|都来|everyone|each member/i.test(this.question); }
}
