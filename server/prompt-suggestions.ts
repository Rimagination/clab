import type { Express } from 'express';
import { splitChatAttachments } from '../shared/pasted-image.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getLatestSessionRun, getMessage, getSession } from './db.js';
import { loadPrefs } from './preferences.js';
import { sharedProviderById, type SharedProviderWithSecret } from './shared-providers.js';
import { startTurnUsage, finishTurnUsage } from './turn-records.js';
import { cleanSuggestion, sampleHttp, sharedEndpoint, type PredictionHttp, type SampleResult } from './agents/prompt-sample.js';
import type { TurnProviderReceipt } from '../shared/turn-provider-receipt.js';

type Sampler = (signal: AbortSignal) => Promise<SampleResult>;

// The SDK can reply before OR after run_end. This channel never holds the main response open.
export class SuggestionSource {
  readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  readonly fallbackId = loadPrefs().promptSuggestionProviderId;
  private nativeText: unknown;
  private resolveNative!: () => void;
  private readonly native = new Promise<void>(resolve => { this.resolveNative = resolve; });
  nativeMode?: 'claude' | 'acp';
  sample?: Sampler;
  #shared?: Pick<SharedProviderWithSecret, 'id' | 'baseUrl' | 'model' | 'protocol'>;
  set shared(provider: SharedProviderWithSecret) {
    const { id, baseUrl, model, protocol } = provider;
    this.#shared = { id, baseUrl, model, protocol };
  }
  #endpoint?: PredictionHttp;
  set http(endpoint: PredictionHttp) { this.#endpoint = endpoint; }
  publish(value: unknown) {
    // ACP can withdraw the previous list at prompt start and replace it before the UI asks.
    this.nativeText = value;
    if (this.nativeMode !== 'acp' || value) this.resolveNative();
  }
  get available() { return !!(this.nativeMode || this.sample || this.fallbackId || this.#shared || this.#endpoint); }

  private provider() {
    if (this.sample || this.nativeMode === 'claude') return;
    if (this.fallbackId && this.fallbackId === loadPrefs().promptSuggestionProviderId) {
      return sharedProviderById(this.fallbackId);
    }
    // An edited binding must not silently send the transcript to a new endpoint.
    if (!this.#shared) return;
    const provider = sharedProviderById(this.#shared.id);
    if (provider?.baseUrl === this.#shared.baseUrl && provider.protocol === this.#shared.protocol) {
      return { ...provider, model: this.#shared.model };
    }
  }

  async predict(turn: Offer, user: string, answer: string) {
    const { signal } = this;
    const { agentId, sessionId, runId } = turn;
    const shared = this.provider();
    const endpoint = shared ? sharedEndpoint(shared) : this.#endpoint;
    if (this.nativeMode) {
      // ACP has no reliable support flag on the agent side. Allow a short head start for a native update.
      const wait = this.nativeMode === 'acp' && endpoint ? 800 : 10_000;
      await Promise.race([this.native, delay(wait, undefined, { signal })]);
      if (this.nativeText || this.nativeMode === 'claude') return cleanSuggestion(this.nativeText);
    }
    const sample = this.sample ?? (endpoint && ((s: AbortSignal) => sampleHttp(endpoint, user, answer, s)));
    if (!sample || signal.aborted) return null;
    const id = randomUUID();
    const model = endpoint?.model ?? turn.model;
    const receipt: TurnProviderReceipt = endpoint ? {
      source: shared ? 'shared' : 'agent', providerName: shared ? shared.name : undefined,
      providerHost: new URL(endpoint.url).host, requestedModel: model,
    } : { source: 'agent', requestedModel: model };
    startTurnUsage({ id, sessionId, agentId, roundId: runId, phase: 'prompt-suggestion', model });
    try {
      const result = await sample(signal);
      finishTurnUsage(id, 'ok', result.usage, receipt);
      return cleanSuggestion(result.text);
    } catch {
      finishTurnUsage(id, signal.aborted ? 'aborted' : 'error', undefined, receipt);
      return null;
    }
  }
}

interface Offer {
  sessionId: string;
  runId: string;
  messageId: string;
  userId: string;
  agentId: string;
  sessionModel: string;
  model?: string;
  source: SuggestionSource;
}

export function registerPromptSuggestions(app: Express) {
  const offers = new Map<string, Offer & { claimed?: boolean }>();
  function clear(sessionId: string) {
    offers.get(sessionId)?.source.controller.abort();
    offers.delete(sessionId);
  }

  // Only the live client can redeem this short-lived, single-use offer. No regeneration on history loads.
  app.post('/api/sessions/:sessionId/prompt-suggestion/:runId', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { sessionId, runId } = req.params;
    const offer = offers.get(sessionId);
    if (!offer || offer.runId !== runId || offer.claimed) return res.json({ text: null });
    offer.claimed = true;
    const { source, messageId, userId } = offer;
    const cancel = () => source.controller.abort();
    const valid = () => {
      const run = getLatestSessionRun(sessionId);
      const session = getSession(sessionId);
      return !source.signal.aborted && loadPrefs().promptSuggestionsEnabled !== false &&
        run?.id === runId && run.status === 'finished' && session && !session.archived_at &&
        session.agent_id === offer.agentId && session.model === offer.sessionModel && !session.paused_message_id;
    };
    const timer = setTimeout(cancel, 15_000);
    res.once('close', cancel);
    try {
      const user = getMessage(userId);
      const reply = getMessage(messageId);
      if (!valid() || user?.session_id !== sessionId || reply?.session_id !== sessionId ||
        user.role !== 'user' || reply.role !== 'assistant') return res.json({ text: null });
      const prompt = splitChatAttachments(user.content)?.text ?? user.content;
      const text = await source.predict(offer, prompt, reply.content);
      if (!res.destroyed) res.json({ text: valid() && getMessage(messageId) && text !== prompt.trim() ? text : null });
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
