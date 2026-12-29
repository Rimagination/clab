import { existsSync } from 'node:fs';
import { withAnswerLanguage } from '../../answer-language.js';
import { withMemoryContext } from '../../memory.js';
import type { AgentDefinition } from '../definitions.js';
import type { AgentDescriptor, AgentEvent, AgentProvider, AgentStatus, SendContext } from '../types.js';
import { listMiMoSessions, loadMiMoTargets, mimoGatewayPath, talkToMiMo, withMiMoGateway } from '../mimoDesktop.js';
import { resolveFirstTokenTimeoutMs } from './firstTokenGuard.js';

function messageFor(ctx: SendContext) {
  if (ctx.pureMode) return [ctx.systemPrompt, ctx.prompt].filter(Boolean).join('\n\n');
  const system = withAnswerLanguage(withMemoryContext(ctx.systemPrompt, ctx.memoryCwd), ctx.answerLanguage);
  if (ctx.localThread) return ['继续当前桌面会话。请直接回复文字，不要调用工具。', system, ctx.prompt].filter(Boolean).join('\n\n');
  // Clab assembles the current chat's history. Other chats may share this desktop target.
  const scope = ctx.chatKind === 'group' ? '群聊' : '单聊';
  return [`这是来自 Clab 的独立${scope}请求。只根据本条消息及其中的上下文作答，忽略桌面会话里的其他任务。请直接回复文字，不要调用工具。`,
    system, ctx.prompt].filter(Boolean).join('\n\n');
}

export class MiMoDesktopAdapter implements AgentProvider {
  readonly descriptor: AgentDescriptor;
  private readonly active = new Map<string, { target: string; controller: AbortController }>();

  constructor(def: AgentDefinition) { this.descriptor = def.descriptor; }

  async probe(): Promise<AgentStatus> {
    const probedAt = new Date().toISOString();
    const binaryPath = mimoGatewayPath();
    if (!binaryPath || !existsSync(binaryPath)) {
      return { probedAt, installed: false, availability: 'not-installed', message: this.descriptor.installHint };
    }
    const base = { probedAt, binaryPath, installed: true };
    try {
      const sessions = await listMiMoSessions();
      const targets = loadMiMoTargets();
      const group = sessions.find(s => s.id === targets.group);
      const ready = group || sessions.some(s => s.id === targets.direct);
      return ready ? { ...base, availability: 'ready', groupReady: !!group && !group.busy, statusSummary: '已连接 MiMo Desktop' }
        : { ...base, availability: 'needs-setup', statusSummary: '请选择桌面会话',
            statusDetail: sessions.length ? '在下方选择接收消息的 MiMo 会话。' : '先在 MiMo Desktop 创建会话并完成一轮对话。' };
    } catch (err) {
      return { ...base, availability: 'unreachable', statusDetail: (err as Error).message };
    }
  }

  async *historyIndex() {
    const gateway = mimoGatewayPath();
    if (!gateway || !existsSync(gateway)) return;
    const shared = Object.values(loadMiMoTargets());
    for (const session of await listMiMoSessions()) {
      // Dedicated relay chats contain unrelated tasks, never import them.
      if (shared.includes(session.id) || session.busy) continue;
      yield { id: session.id, cwd: '', title: session.title || 'MiMo · ' + session.id.slice(-8), updated: 0, replay: false };
    }
  }

  async checkLocalResume(id: string) {
    const found = (await listMiMoSessions()).find(s => s.id === id);
    if (found?.busy) throw new Error('MiMo Desktop 原会话正忙，请稍后再试。');
    return !!found && !Object.values(loadMiMoTargets()).includes(id);
  }

  async *send(ctx: SendContext): AsyncIterable<AgentEvent> {
    const start = Date.now();
    const kind = ctx.chatKind === 'group' ? 'group' : 'direct';
    const targets = loadMiMoTargets();
    const target = ctx.localThread ? ctx.resumeToken : targets[kind];
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(resolveFirstTokenTimeoutMs());
    const signal = AbortSignal.any([controller.signal, timeout, ...(ctx.signal ? [ctx.signal] : [])]);
    try {
      signal.throwIfAborted();
      if (ctx.localThread && (kind !== 'direct' || !target || Object.values(targets).includes(target))) {
        throw new Error('原会话不可用或已用作共享会话，已停止发送。');
      }
      if (!target) throw new Error(`请先在 MiMo 名片选择${kind === 'group' ? '群聊' : '单聊'}使用的桌面会话。`);
      if (this.active.has(ctx.sessionId) || [...this.active.values()].some(run => run.target === target)) {
        throw new Error('MiMo Desktop 会话正在处理另一条消息，请稍后再试。');
      }
      this.active.set(ctx.sessionId, { target, controller });
      yield { type: 'init', sessionId: ctx.sessionId, source: 'native', resumeToken: ctx.localThread ? target : undefined };
      const answer = await withMiMoGateway(signal, call => talkToMiMo(call, target, messageFor(ctx), signal));
      signal.throwIfAborted();
      yield { type: 'text', content: answer, fullMessage: true };
    } catch (err) {
      if (timeout.aborted) yield { type: 'error', message: '等待 MiMo 回复超时，请先在桌面端查看任务进度。' };
      else if (!signal.aborted) yield { type: 'error', message: (err as Error).message };
    } finally {
      if (this.active.get(ctx.sessionId)?.controller === controller) this.active.delete(ctx.sessionId);
    }
    yield { type: 'done', durationMs: Date.now() - start };
  }

  // The gateway can stop polling, but exposes no remote cancel operation.
  abort(sessionId: string) { this.active.get(sessionId)?.controller.abort(); }
  dispose() { for (const run of this.active.values()) run.controller.abort(); }
}
