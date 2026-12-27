import type { Writable } from 'node:stream';
import type { ActiveSteering } from '../types.js';

/** One Pi process per Clab turn. The RPC stream also emits the regular
 * message/tool events, which continue through the existing Pi mapper. */
export class PiRpcTurn {
  private closed = false;
  private sequence = 0;
  private receipt?: { id: string; finish(result?: Error | 'unavailable'): void };

  constructor(private input: Writable, private steering: ActiveSteering, private endInput: () => void) {}

  private write(command: object) {
    if (this.closed || !this.input.writable) throw Error('Pi 已结束本轮');
    this.input.write(JSON.stringify(command) + '\n');
  }

  start(message: string) {
    this.write({ type: 'get_state', id: 'state' });
    this.write({ type: 'prompt', id: 'prompt', message });
  }

  private submit = (message: string) => new Promise<void | 'unavailable'>((resolve, reject) => {
    if (this.receipt || !this.input.writable || this.steering.submit !== this.submit) return resolve('unavailable');
    const id = 'steer-' + ++this.sequence;
    this.write({ type: 'steer', id, message });
    const timer = setTimeout(() => this.receipt?.finish(Error('Pi 引导回执超时')), 10000);
    timer.unref?.();
    this.receipt = { id, finish: result => {
      clearTimeout(timer);
      this.receipt = undefined;
      if (result instanceof Error) reject(result);
      else resolve(result);
    } };
  });

  receive(value: unknown): string | undefined {
    if (this.closed || !value || typeof value !== 'object') return;
    const frame = value as { type?: string; id?: string; method?: string; command?: string;
      success?: boolean; data?: { disposition?: string }; error?: string };
    if (frame.type === 'agent_start') this.steering.submit = this.submit;
    if (frame.type === 'agent_end') this.steering.submit = undefined;
    // agent_end can be followed by more work, including a steering message.
    if (frame.type === 'agent_settled') this.close(true);
    if (this.input.writable && frame.type === 'extension_ui_request' && ['confirm','select','input','editor'].includes(frame.method ?? '')) {
      // Preserve non-interactive execution. Never grant an extension permission.
      this.write({ type: 'extension_ui_response', id: frame.id, cancelled: true });
    }
    if (frame.type !== 'response') return;
    if (frame.command === 'steer' && this.receipt && frame.id === this.receipt.id) {
      if (frame.success === false) this.receipt.finish('unavailable');
      else this.receipt.finish(frame.success && frame.data?.disposition === 'queued' ? undefined : Error('Pi 未确认引导'));
    }
    if (frame.command === 'prompt' && (!frame.success || frame.data?.disposition === 'handled')) {
      this.close();
      return frame.error || 'Pi 未启动本轮任务';
    }
  }

  close(settled = false) {
    if (this.closed) return;
    this.closed = true;
    this.steering.submit = undefined;
    this.receipt?.finish(Error('Pi 已结束本轮'));
    // Older Windows Node builds can assert in libuv when stdin closes in
    // the same tick as Pi's final event (earendil-works/pi#9507).
    if (settled && process.platform === 'win32') setTimeout(this.endInput, 150).unref();
    else this.endInput();
  }
}
