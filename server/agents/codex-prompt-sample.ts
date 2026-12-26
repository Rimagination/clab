import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolveAnyLaunchTarget, isUnresolvedShim } from './probe.js';
import { PREDICT_PROMPT, type SampleResult } from './prompt-sample.js';

// Clab runs Codex via exec, so load the completed thread into a short-lived app-server.
// Never issue turn/start. An incompatible CLI or a changed turn yields no prediction.
export async function sampleCodex(binary: string, cwd: string, threadId: string, expectedTurnId: string,
  signal: AbortSignal): Promise<SampleResult> {
  const target = resolveAnyLaunchTarget(binary);
  signal.throwIfAborted();
  if (isUnresolvedShim(target, binary)) throw new Error('Codex unavailable');
  return new Promise((resolve, reject) => {
    const child = spawn(target.command, [...target.prefixArgs, '-c', 'mcp_servers={}', '--disable', 'hooks',
      '--disable', 'apps', '--disable', 'plugins', 'app-server'], {
      cwd, env: { ...process.env, ...target.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    let stage = 1;
    function finish(result?: SampleResult) {
      if (!stage) return;
      stage = 0;
      signal.removeEventListener('abort', cancel);
      lines.close();
      child.stdin.end();
      child.kill();
      if (result) resolve(result);
      else reject(new Error('Codex sampling unavailable'));
    }
    const cancel = () => finish();
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
    signal.addEventListener('abort', cancel, { once: true });
    child.once('close', cancel);
    child.once('error', cancel);
    child.stdin.on('error', cancel);
    lines.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!stage || msg?.id !== stage || msg.method) return;
      if (msg.error || !msg.result) return finish();
      if (stage === 1) {
        send({ method: 'initialized' });
        send({ id: ++stage, method: 'thread/resume', params: { threadId, excludeTurns: true } });
      } else if (stage === 2) {
        if (msg.result.thread?.id !== threadId) return finish();
        send({ id: ++stage, method: 'thread/sample', params: { threadId, expectedTurnId, prompt: PREDICT_PROMPT,
          effort: 'low', disableMcp: true, threadSource: 'composer_predictions' } });
      } else {
        const { sourceTurnId, text, inputTokens: input, outputTokens: generated, cachedInputTokens: cachedInput } = msg.result;
        if (sourceTurnId !== expectedTurnId) return finish();
        finish({ text, usage: { tokens: Number.isFinite(input) && Number.isFinite(generated) ? input + generated : undefined,
          outputTokens: generated, tokenBreakdown: { input, generated, cachedInput } } });
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'clab', version: '1' },
      capabilities: { experimentalApi: true } } });
  });
}
