import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { killProcessTree, type LaunchTarget } from './probe.js';

// Qoder ModelInfo.priceFactor is the displayed rate. An active promotion can
// override it, including 0. Never infer a rate from a missing field.
// https://docs.qoder.com/cli/sdk/references-typescript#modelinfo
export function qoderRates(models: unknown): Map<string, string> {
  const rates = new Map<string, string>();
  if (!Array.isArray(models)) return rates;
  for (const model of models) {
    const promo = model?.promotion;
    const factor = promo?.active === true
      ? promo.discount_factor ?? model.priceFactor
      : model?.priceFactor;
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor < 0) continue;
    for (const key of [model.displayName, model.value]) {
      if (typeof key === 'string' && key.trim()) rates.set(key.trim().toLowerCase(), `${factor}x`);
    }
  }
  return rates;
}

// Qoder Agent SDK 1.0.63 daemon protocol v2. Use the installed CLI's own
// sign-in. Only query account metadata, without creating a chat or sending
// a prompt. Older CLIs may only support --list-models.
export async function readQoderRates(target: LaunchTarget): Promise<Map<string, string>> {
  const child = spawn(target.command, [...target.prefixArgs, '--sdk'], {
    env: { ...process.env, ...target.env, QODER_AGENT_SDK_DAEMON: '1' },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const stop = () => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid);
  };
  child.once('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  const timeout = setTimeout(stop, 15_000);
  const send = (id: string, request: object) => child.stdin.write(
    JSON.stringify({ type: 'control_request', request_id: id, request }) + '\n'
  );
  try {
    send('init', {
      type: 'daemon.initialize', daemon_protocol_version: 2, sdk_version: '1.0.63',
      capabilities: ['multi_session_v2', 'daemon_queries_v1'], auth: { type: 'qodercli' },
    });
    let ready = false;
    for await (const line of lines) {
      if (!line.startsWith('{')) continue;
      const message = JSON.parse(line);
      if (message.type !== 'control_response') continue;
      const reply = message.response;
      if (reply?.subtype !== 'success') break;
      if (!ready && reply.request_id === 'init') {
        if (reply.response?.daemon_protocol_version !== 2) break;
        ready = true;
        send('rates', { type: 'daemon.get_models', fetchStrategy: 'live' });
      } else if (ready && reply.request_id === 'rates') {
        return qoderRates(reply.response?.models);
      }
    }
    return new Map();
  } finally {
    clearTimeout(timeout);
    child.stdin.end();
    lines.close();
    // Normally the helper exits on EOF. Bound shutdown for incompatible CLIs.
    const shutdown = setTimeout(stop, 1500);
    shutdown.unref();
    child.once('close', () => clearTimeout(shutdown));
  }
}
