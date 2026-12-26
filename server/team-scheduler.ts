import { freemem } from 'node:os';

interface Admission {
  session: string;
  agent: string;
  maxConcurrent: number;
  reduceConcurrency?: () => boolean;
  signal: AbortSignal;
  deadline?: number;
}

type Permit = { release(): void } | { error: string };
interface Job extends Admission {
  resolve(result: Permit): void;
  timer?: NodeJS.Timeout;
}

function change(counts: Map<string, number>, key: string, delta: number) {
  const n = (counts.get(key) ?? 0) + delta;
  if (n) counts.set(key, n);
  else counts.delete(key);
}

/** One queue for the host. Rotate groups after each grant and bypass a blocked
 * member within a group without ever admitting two calls for that member/group. */
export class TeamScheduler {
  private queues = new Map<string, Job[]>();
  private signals = new Map<AbortSignal, { jobs: Set<Job>; abort: () => void }>();
  private groups = new Map<string, number>();
  private agents = new Map<string, number>();
  private running = new Set<string>();
  private pending = 0;
  private scheduled = false;

  constructor(readonly capacity: number, readonly perAgent: number, readonly maxPending: number,
    private memory: () => number = freemem) {}

  private available() {
    const bytes = this.memory();
    return bytes < 512 * 1024 ** 2 ? 1 : bytes < 1024 ** 3 ? Math.min(this.capacity, 2) : this.capacity;
  }

  status(session: string) {
    return { capacity: this.capacity, effective: this.available(), perAgent: this.perAgent,
      active: this.running.size, waiting: this.pending, sessionActive: this.groups.get(session) ?? 0,
      sessionWaiting: this.queues.get(session)?.length ?? 0 };
  }

  acquire(input: Admission): Promise<Permit> {
    if (input.signal.aborted) return Promise.resolve({ error: '排队已取消' });
    if (this.pending >= this.maxPending) return Promise.resolve({ error: '主机协作队列已满，稍后重试' });
    const delay = (input.deadline ?? Infinity) - Date.now();
    if (delay <= 0) return Promise.resolve({ error: '本轮时长预算已用完' });
    return new Promise(resolve => {
      const job = { ...input, resolve } as Job;
      const queue = this.queues.get(job.session) ?? [];
      this.queues.set(job.session, queue);
      queue.push(job);
      this.pending++;
      let group = this.signals.get(job.signal);
      if (!group) {
        const jobs = new Set<Job>();
        const abort = () => { for (const j of jobs) this.cancel(j, '排队已取消'); };
        group = { jobs, abort };
        this.signals.set(job.signal, group);
        job.signal.addEventListener('abort', abort, { once: true });
      }
      group.jobs.add(job);
      if (Number.isFinite(delay)) job.timer = setTimeout(() => this.cancel(job, '等候执行超时，本次未调用成员'), Math.min(delay, 2_147_483_647));
      this.schedule();
    });
  }

  private remove(job: Job) {
    const queue = this.queues.get(job.session)!;
    queue.splice(queue.indexOf(job), 1);
    if (!queue.length) this.queues.delete(job.session);
    this.pending--;
    clearTimeout(job.timer);
    const group = this.signals.get(job.signal)!;
    group.jobs.delete(job);
    if (!group.jobs.size) {
      job.signal.removeEventListener('abort', group.abort);
      this.signals.delete(job.signal);
    }
  }

  private cancel(job: Job, error: string) {
    this.remove(job);
    job.resolve({ error });
    this.schedule();
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.drain();
    });
  }

  private drain() {
    const limit = this.available();
    while (this.running.size < limit && this.pending) {
      let chosen: Job | undefined;
      for (const [session, queue] of this.queues) {
        chosen = queue.find(job => (this.groups.get(session) ?? 0) < (job.reduceConcurrency?.() ? 1 : job.maxConcurrent) &&
          (this.agents.get(job.agent) ?? 0) < this.perAgent && !this.running.has(JSON.stringify([session, job.agent])));
        if (chosen) break;
      }
      if (!chosen) break;
      const job = chosen;
      if (job.signal.aborted || (job.deadline ?? Infinity) <= Date.now()) {
        this.cancel(job, job.signal.aborted ? '排队已取消' : '本轮时长预算已用完');
        continue;
      }
      this.remove(job);
      const rest = this.queues.get(job.session);
      if (rest) {
        this.queues.delete(job.session);
        this.queues.set(job.session, rest);
      }
      const key = JSON.stringify([job.session, job.agent]);
      this.running.add(key);
      change(this.agents, job.agent, 1);
      change(this.groups, job.session, 1);
      let released = false;
      job.resolve({ release: () => {
        if (released) return;
        released = true;
        this.running.delete(key);
        change(this.agents, job.agent, -1);
        change(this.groups, job.session, -1);
        this.schedule();
      } });
      // Let the admitted turn reserve its budget before we decide whether
      // another pending turn from the same group may run concurrently.
      if (this.pending) this.schedule();
      return;
    }
  }
}

function limit(key: string, fallback: number, max: number) {
  const value = Number(process.env[key]);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback;
}

export const teamScheduler = new TeamScheduler(limit('CLAB_TEAM_CONCURRENCY', 6, 64),
  limit('CLAB_TEAM_AGENT_CONCURRENCY', 2, 32), limit('CLAB_TEAM_QUEUE_LIMIT', 512, 4096));

