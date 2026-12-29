import { spawn } from 'node:child_process';
import { resolveAnyLaunchTarget, isUnresolvedShim } from './probe.js';
import { PREDICT_PROMPT, predictionPrompt, type Discussion, type SampleResult } from './prompt-sample.js';
import { JsonRpcStdio } from './adapters/acp.js';

export const codexClient = { clientInfo: { name: 'clab', version: '1' }, capabilities: { experimentalApi: true } };

// Use the same connection as the completed turn for direct chats and persistent group members.
// This RPC does not start a turn, write messages or run tools.
export async function sampleLoadedCodex(rpc: JsonRpcStdio, threadId: string, expectedTurnId: string,
  signal: AbortSignal, user: string, answer: string, discussion?: Discussion): Promise<SampleResult> {
  // thread/sample rejects the entire request above 4,000 bytes, including instructions.
  const prompt = discussion ? predictionPrompt(user, answer, discussion, 4000) : PREDICT_PROMPT;
  const result = await rpc.requestCancellable('thread/sample', {
    threadId, expectedTurnId, turnTrigger: 'automation', prompt, effort: 'low', disableMcp: true,
  }, 30_000, signal, 'thread/sample/cancel') as {
    sourceTurnId: string; text?: string | null; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number;
  };
  if (result.sourceTurnId !== expectedTurnId) throw new Error('Codex sample belongs to a different turn');
  const { inputTokens: input, outputTokens: generated, cachedInputTokens: cachedInput } = result;
  return { text: result.text, usage: { tokens: typeof input === 'number' && typeof generated === 'number' ? input + generated : undefined,
    outputTokens: generated, tokenBreakdown: { input, generated, cachedInput } } };
}

// SDK exec has no live connection. Only resume its own persisted thread.
export async function sampleCodex(binary: string, cwd: string, threadId: string, expectedTurnId: string,
  signal: AbortSignal, user: string, answer: string, discussion?: Discussion): Promise<SampleResult> {
  const target = resolveAnyLaunchTarget(binary);
  signal.throwIfAborted();
  if (isUnresolvedShim(target, binary)) throw new Error('Codex unavailable');
  const child = spawn(target.command, [...target.prefixArgs, '-c', 'mcp_servers={}', '--disable', 'hooks',
    '--disable', 'apps', '--disable', 'plugins', 'app-server'], {
    cwd, env: { ...process.env, ...target.env }, windowsHide: true,
  });
  child.stderr.resume();
  child.once('error', () => {}); // The RPC rejects pending requests on close.
  const rpc = new JsonRpcStdio(child);
  rpc.onRequest = msg => rpc.respondError(msg.id, -32601, 'Unsupported client request');
  const close = () => { child.stdin.end(); child.kill(); };
  signal.addEventListener('abort', close, { once: true });
  try {
    await rpc.request('initialize', codexClient, 10_000);
    rpc.notify('initialized', {});
    const resumed = await rpc.request('thread/resume', { threadId, excludeTurns: true }, 10_000) as { thread: { id: string } };
    if (resumed.thread.id !== threadId) throw new Error('Codex thread changed');
    try {
      return await sampleLoadedCodex(rpc, threadId, expectedTurnId, signal, user, answer, discussion);
    } finally {
      if (!signal.aborted) await rpc.request('thread/unsubscribe', { threadId }, 3000).catch(() => {});
    }
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
