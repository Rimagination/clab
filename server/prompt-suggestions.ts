import type { Express } from 'express';
import { splitChatAttachments } from '../shared/pasted-image.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getLatestSessionRun, getLatestUserMessageId, getMessage, getSession, type DbSession } from './db.js';
import { activeModels } from '../shared/shared-providers.js';
import { automaticPredictors, type Candidate } from './prediction-model.js';
import { loadPrefs } from './preferences.js';
import { boundProvider, fallbackProvider, sharedProviderById, type SharedProviderWithSecret } from './shared-providers.js';
import { startTurnUsage, finishTurnUsage } from './turn-records.js';
import { cleanSuggestion, cleanRecoverySuggestion, groundedSuggestion, localSuggestion, sampleHttp, sharedEndpoint, type Discussion, type Speech, type TurnIssue, type PredictionHttp, type SampleResult } from './agents/prompt-sample.js';
import { failureEvidence, modelRejected } from '../shared/failed-turn.js';
import { textOfBlocks, errorTextOfBlocks, type Block } from '../shared/blocks.js';
import type { TurnPhase } from './orchestrator.js';
import type { TurnProviderReceipt } from '../shared/turn-provider-receipt.js';

type Sampler = (signal: AbortSignal, user: string, answer: string, discussion?: Discussion) => Promise<SampleResult>;

// The SDK can reply before OR after run_end. This channel never holds the main response open.
export class SuggestionSource {
  constructor(readonly summarizer = false, candidates?: Candidate[], private readonly currentAllowed?: () => boolean) {
    this.candidates = !currentAllowed && this.choice === 'auto' ? candidates ?? automaticPredictors() : [];
  }
  readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  private readonly choice = loadPrefs().promptSuggestionProviderId ?? 'auto';
  private readonly candidates: Candidate[];
  private readonly blocked = new Set<string>();
  private nativeText: unknown;
  private resolveNative!: () => void;
  private readonly native = new Promise<void>(resolve => { this.resolveNative = resolve; });
  nativeMode?: 'claude' | 'acp';
  sample?: Sampler;
  recoverySample?: Sampler;
  #shared?: Candidate;
  set shared(provider: SharedProviderWithSecret) {
    const { id, baseUrl, model, protocol, authType } = provider;
    this.#shared = { id, baseUrl, model, protocol, authType };
  }
  #endpoint?: PredictionHttp;
  set http(endpoint: PredictionHttp) { this.#endpoint = endpoint; }
  publish(value: unknown) {
    // ACP can withdraw the previous list at prompt start and replace it before the UI asks.
    // Claude's final null closes the channel, often before the composer claims the result.
    if (value || this.nativeMode !== 'claude') this.nativeText = value;
    if (this.nativeMode !== 'acp' || value) this.resolveNative();
  }
  // Advertising the ACP client capability does not mean that the server produces suggestions.
  get hasSource() {
    return !!(this.nativeText || this.nativeMode === 'claude' || this.sample || this.fallback || this.#shared || this.#endpoint);
  }

  issue?: TurnIssue;
  // Never relay exception strings, tool input/output, chain of thought or credentials.
  observe(agentId: string, status: 'ok' | 'error' | 'aborted', blocks: readonly Block[], receipt: TurnProviderReceipt) {
    if (status === 'ok' && !receipt.notCalled && textOfBlocks(blocks).trim()) return;
    const error = failureEvidence(errorTextOfBlocks(blocks));
    const reason = /OpenCode 返回了命令帮助|未检测到 OpenCode 的 --auto/.test(error) ? 'cli-arguments-unsupported'
      : modelRejected(error) ? 'model-unavailable'
      : /超时|timeout|timed out/i.test(error) ? 'timeout'
      : /网络|disconnect|ECONN|ENOTFOUND|fetch failed/i.test(error) ? 'network'
      : receipt.failure?.kind;
    if (reason && reason !== 'unknown') {
      if (this.#shared) this.blocked.add(this.#shared.id);
      const host = receipt.providerHost ?? (this.#endpoint && URL.canParse(this.#endpoint.url) && new URL(this.#endpoint.url).host);
      if (host) this.blocked.add(host);
    }
    this.issue = { agent: agentLabel(agentId), reason,
      outcome: status === 'aborted' ? 'paused' : receipt.notCalled ? 'skipped'
        : status === 'ok' || error.includes('本轮没有收到可用回复') ? 'silent' : 'failed',
      toolActivity: blocks.some(block => block.type === 'tool') || undefined };
  }

  excludeFailedRoutes(others: SuggestionSource[]) {
    for (const other of others) for (const key of other.blocked) this.blocked.add(key);
  }

  private get fallback(): Candidate | string | undefined {
    if (this.currentAllowed || this.choice === 'current') return;
    if (this.choice !== 'auto') return this.blocked.has(this.choice) ? undefined : this.choice;
    return this.candidates.find(c => !this.blocked.has(c.id) && !this.blocked.has(new URL(c.baseUrl).host));
  }

  get canPredictGap() {
    if (this.signal.aborted) return false;
    const unavailable = this.issue && (this.issue.outcome === 'skipped' ||
      (this.issue.reason && this.issue.reason !== 'unknown'));
    return !!this.fallback || (!unavailable && !!(this.sample || this.recoverySample || this.#shared || this.#endpoint));
  }

  private provider(gap: boolean, agentId: string) {
    if (!gap && this.sample) return;
    const fallback = this.fallback;
    if (typeof fallback === 'string') {
      const pinned = sharedProviderById(fallback);
      if (pinned && !this.blocked.has(new URL(pinned.baseUrl).host)) {
        const model = pinned.model || automaticPredictors().find(p => p.id === pinned.id)?.model;
        if (model && activeModels(pinned).includes(model)) return { ...pinned, model };
      }
      return;
    }
    // Revalidate both the destination and the specific model before sending any excerpts.
    const selected = fallback ?? this.#shared;
    if (!selected) return;
    // The agent may use a preset path (e.g. /v1) or a different protocol from
    // the stored primary endpoint. Re-resolve the same route before comparing.
    const provider = fallback ? sharedProviderById(selected.id)
      : boundProvider(agentId) ?? (this.currentAllowed ? undefined : fallbackProvider(agentId));
    if (provider?.id !== selected.id || provider.baseUrl !== selected.baseUrl ||
        provider.protocol !== selected.protocol || provider.authType !== selected.authType ||
        this.blocked.has(selected.id) || this.blocked.has(new URL(selected.baseUrl).host)) return;
    if (!(provider.enabledModels ?? activeModels(provider)).includes(selected.model) ||
        provider.disabledModels?.includes(selected.model)) return;
    return { ...provider, model: selected.model };
  }

  async predict(turn: Offer, user: string, answer: string, discussion?: Discussion) {
    const { signal } = this;
    const { agentId, sessionId, runId } = turn;
    const gap = !!turn.issues?.length;
    const allowed = () => !signal.aborted && (!this.currentAllowed || this.currentAllowed()) && loadPrefs().promptSuggestionsEnabled !== false &&
      (loadPrefs().promptSuggestionProviderId ?? 'auto') === this.choice;
    if (!allowed()) return null;
    // A known file discrepancy needs no model call and must not go to a fallback provider.
    if (turn.fileRecovery) return turn.fileRecovery.text;
    if (gap && !this.canPredictGap) return null;
    const hasRoute = !!(this.fallback || this.#shared || this.#endpoint);
    const local = !gap && !hasRoute && !this.sample ? localSuggestion(user, answer) : null;
    // A member's native completion predates other failures and knows nothing about them.
    if (this.nativeMode && !gap) {
      // ACP has no reliable support flag on the agent side. Allow a short head start for a native update.
      const wait = hasRoute || (this.nativeMode === 'acp' && local) ? 800 : 10_000;
      await Promise.race([this.native, delay(wait, undefined, { signal })]);
      const native = groundedSuggestion(cleanSuggestion(this.nativeText), user, answer, discussion);
      if (native) return native;
    }
    if (!allowed()) return null;
    const shared = this.provider(gap, agentId);
    if (!shared && this.fallback && (gap || !this.sample)) return null;
    const primary = gap ? this.recoverySample ?? this.sample : this.sample;
    const endpoint = shared ? sharedEndpoint(shared) : primary ? undefined : this.#endpoint;
    const sample: Sampler | undefined = endpoint ? (s => sampleHttp(endpoint, user, answer, s, discussion)) : primary;
    if (!sample) return groundedSuggestion(local, user, answer, discussion);
    const id = randomUUID();
    const model = endpoint?.model ?? turn.model;
    const receipt: TurnProviderReceipt = endpoint ? {
      source: shared ? 'shared' : 'agent', providerName: shared ? shared.name : undefined,
      providerHost: new URL(endpoint.url).host, requestedModel: model,
    } : { source: 'agent', requestedModel: model };
    startTurnUsage({ id, sessionId, agentId, roundId: runId, phase: 'prompt-suggestion', model });
    try {
      const result = await sample(signal, user, answer, discussion);
      finishTurnUsage(id, 'ok', result.usage, receipt);
      const text = gap ? cleanRecoverySuggestion(result.text, user) : cleanSuggestion(result.text);
      return allowed() ? groundedSuggestion(text, user, answer, discussion) : null;
    } catch {
      finishTurnUsage(id, signal.aborted ? 'aborted' : 'error', undefined, receipt);
      return null;
    }
  }
}

function agentLabel(id: string) {
  return /^[a-z][a-z0-9-]{0,35}$/i.test(id) ? id : 'member';
}

function visibleReply(row: ReturnType<typeof getMessage>, gap: boolean) {
  if (!row) return '';
  if (!gap) return row.content;
  // Stored content on an error-only turn is a copy of the raw diagnostic.
  try { return row.blocks ? textOfBlocks(JSON.parse(row.blocks)) : ''; }
  catch { return ''; }
}

interface Offer {
  issues?: TurnIssue[];
  paused?: boolean;
  fileRecovery?: { taskId: string; text: string };
  sessionId: string;
  runId: string;
  messageId: string;
  userId: string;
  agentId: string;
  sessionModel: string;
  group?: { latestRunId: string | undefined; members: string | null; mode: string | null; owner: string | null;
    discussion?: { messageId: string; agentId: string }[] };
  model?: string;
  source: SuggestionSource;
}

type GroupReply = Pick<Offer, 'runId' | 'messageId' | 'agentId' | 'model' | 'source'>;

// Only the runner's visible turns can contribute. Preserve display order even if
// members finish out of order. Keep references, not a second copy of the chat.
export class GroupSuggestions {
  private readonly replies: GroupReply[] = [];
  private readonly candidates = (loadPrefs().promptSuggestionProviderId ?? 'auto') === 'auto' ? automaticPredictors() : [];

  start(runId: string, messageId: string, agentId: string, phase: TurnPhase, model?: string) {
    const source = new SuggestionSource(phase === 'summary' || phase === 'converge' || phase === 'research-report', this.candidates);
    this.replies.push({ runId, messageId, agentId, model, source });
    return source;
  }

  take(session: DbSession, userId: string, incomplete = false, requested: string[] = []): Offer | undefined {
    const latest = this.replies.at(-1);
    if (loadPrefs().promptSuggestionsEnabled === false) return;
    const issues = this.replies.flatMap(r => r.source.issue ? [r.source.issue] : []);
    for (const id of requested) {
      if (!this.replies.some(r => r.agentId === id)) issues.push({ agent: agentLabel(id), outcome: 'silent' });
    }
    if (incomplete && !issues.length) issues.push({ agent: 'group', outcome: 'incomplete' });
    if (!latest && !issues.length) return;
    const gap = issues.length > 0;
    if (gap) {
      const sources = this.replies.map(r => r.source);
      for (const source of sources) source.excludeFailedRoutes(sources);
    }
    const summary = this.replies.findLast(r => r.source.summarizer && !r.source.issue && getMessage(r.messageId)?.content.trim());
    let reply = gap ? (summary?.source.canPredictGap ? summary :
      this.replies.findLast(r => !r.source.issue && r.source.canPredictGap) ??
      this.replies.findLast(r => r.source.canPredictGap)) : (summary?.source.hasSource ? summary :
      this.replies.findLast(r => r.source.hasSource && getMessage(r.messageId)?.content.trim()) ?? summary ?? latest);
    if (!reply && gap && !latest) {
      // An orchestration error may happen before any visible member starts.
      const source = new SuggestionSource();
      if (!source.canPredictGap) return;
      reply = { source, agentId: 'group', messageId: '', runId: randomUUID() };
    }
    if (!reply) return;
    const index = this.replies.indexOf(reply);
    if (index >= 0) this.replies.splice(index, 1);
    const discussion = gap || reply === summary ? this.replies.map(({ messageId, agentId }) => ({ messageId, agentId })) : undefined;
    return { ...reply, sessionId: session.id, sessionModel: session.model, userId, issues,
      group: { latestRunId: latest?.runId ?? getLatestSessionRun(session.id)?.id, members: session.agent_ids, mode: session.orchestration,
        owner: session.group_reply_owner ?? null, discussion } };
  }

  dispose() {
    for (const { source } of this.replies) source.controller.abort();
  }
}

export function registerPromptSuggestions(app: Express) {
  const offers = new Map<string, Offer & { claimed?: boolean }>();
  function clear(sessionId: string) {
    offers.get(sessionId)?.source.controller.abort();
    offers.delete(sessionId);
  }

  // Only the live client can redeem this short-lived, single-use offer. No regeneration on history loads.
  app.get('/api/prompt-suggestions/automatic', (_req, res) => {
    const first = automaticPredictors()[0];
    res.json(first ? { id: first.id, model: first.model } : {});
  });
  app.post('/api/sessions/:sessionId/prompt-suggestion/:runId', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { sessionId, runId } = req.params;
    const offer = offers.get(sessionId);
    if (!offer || offer.runId !== runId || offer.claimed) return res.json({ text: null });
    offer.claimed = true;
    const { source, messageId, userId, group, issues } = offer;
    const gap = !!issues?.length;
    const cancel = () => source.controller.abort();
    const valid = () => {
      const run = getLatestSessionRun(sessionId);
      const session = getSession(sessionId);
      const latest = getLatestUserMessageId(sessionId);
      const samePrompt = latest === userId || (!group && latest && getMessage(latest)?.steered_run_id === runId);
      return !source.signal.aborted && loadPrefs().promptSuggestionsEnabled !== false &&
        run?.id === (group ? group.latestRunId : runId) &&
        (run?.status === 'finished' || (gap && (!run || run.status === 'failed' || run.status === 'stopped'))) &&
        session && !session.archived_at && samePrompt &&
        session.model === offer.sessionModel && (offer.fileRecovery ? session.paused_message_id === offer.fileRecovery.taskId
          : offer.paused ? session.paused_message_id === userId : !session.paused_message_id) &&
        (group ? session.kind === 'group' && session.agent_ids === group.members && session.orchestration === group.mode &&
          session.group_reply_owner === group.owner
          : session.kind === 'direct' && session.agent_id === offer.agentId);
    };
    const timer = setTimeout(cancel, 15_000);
    res.once('close', cancel);
    try {
      const user = getMessage(userId);
      const reply = getMessage(messageId);
      if (!valid() || user?.session_id !== sessionId || user.role !== 'user' ||
          (messageId ? reply?.session_id !== sessionId || reply.role !== 'assistant' || (!gap && !reply.content.trim()) ||
            (group && reply.author_agent_id !== offer.agentId) : !gap)) return res.json({ text: null });
      const prompt = splitChatAttachments(user.content)?.text ?? user.content;
      const speakers = new Map([[offer.agentId, 0]]);
      const discussion: Speech[] | undefined = group?.discussion?.flatMap(({ messageId, agentId }) => {
        const message = getMessage(messageId);
        if (message?.session_id !== sessionId || message.role !== 'assistant' ||
            message.author_agent_id !== agentId || !message.content.trim()) return [];
        if (!speakers.has(agentId)) speakers.set(agentId, speakers.size);
        const text = visibleReply(message, gap);
        return text ? [{ speaker: speakers.get(agentId)!, text }] : [];
      });
      const context = gap ? { issues, contributions: discussion ?? [] } : discussion;
      const text = await source.predict(offer, prompt, visibleReply(reply, gap), context);
      if (!res.destroyed) {
        const ready = text && valid() && (!messageId || getMessage(messageId)) && text !== prompt.trim();
        res.json(ready ? { text, resumePausedMessageId: offer.fileRecovery?.taskId } : { text: null });
      }
    } catch {
      if (!res.destroyed) res.json({ text: null });
    } finally {
      clearTimeout(timer);
      if (offers.get(sessionId) === offer) offers.delete(sessionId);
      cancel();
    }
  });

  return {
    clear,
    offer(turn: Offer) {
      clear(turn.sessionId);
      offers.set(turn.sessionId, turn);
      const expiry = setTimeout(() => {
        if (offers.get(turn.sessionId) === turn) clear(turn.sessionId);
      }, 20_000);
      expiry.unref();
      turn.source.signal.addEventListener('abort', () => clearTimeout(expiry), { once: true });
    },
  };
}
