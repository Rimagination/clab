import { classifyErrorMessage, isNativeSessionMissingError } from '../../shared/diagnostics';
import { classifyProviderFailure } from '../../shared/turn-provider-receipt';
import { failureEvidence, isOpenCodeUsage, openCodeFailure, type OpenCodeFailure } from '../../shared/failed-turn';
import type { Translate } from '../i18n';
import type { Block, Message } from '../types';

type ChatFailure = { message: string; kind: string; reason: string; native?: OpenCodeFailure };

export function nativeFailureText(native: OpenCodeFailure, t: Translate) {
  if (native.kind === 'free-limit') return t('chat.error.openCodeFreeLimit');
  if (native.kind === 'region') return t('chat.error.modelRegion');
  return native.reason;
}

export function chatFailureOf(message: Message, blocks = message.blocks ?? []): ChatFailure | undefined {
  const saved = blocks.reduce<Extract<Block, { type: 'error' }> | undefined>(
    (previous, block) => block.type === 'error' ? block : previous, undefined,
  );
  const text = message.error || saved?.message;
  if (!text) return;
  const evidence = failureEvidence(text);
  // Old runs stored the help page as an answer, and sometimes classified
  // the generic recovery advice as a quota failure.
  if (/^OpenCode 返回了命令帮助/i.test(evidence)) return { message: text, kind: 'cli-usage', reason: evidence };
  const legacy = /^OpenCode 退出码/i.test(evidence);
  if (legacy) {
    const output = blocks.flatMap(b => b.type === 'text' ? [b.text] : []).join('') || message.content || '';
    if (isOpenCodeUsage(output)) return { message: evidence + '\n' + output, kind: 'cli-usage', reason: evidence };
  }
  const native = message.agentId === 'opencode' || legacy
    ? openCodeFailure(text, saved?.providerCode ?? message.providerReceipt?.failure?.providerCode) : undefined;
  const reason = native?.reason ?? evidence;
  if (native?.kind === 'free-limit' || native?.kind === 'region') {
    return { message: text, kind: native.kind, reason, native };
  }
  const diagnostic = classifyErrorMessage(reason);
  const balance = message.providerReceipt?.failure?.kind === 'balance' || classifyProviderFailure(reason).kind === 'balance';
  const recorded = message.errorKind ?? saved?.errorKind;
  const staleHint = reason !== text.trim() && diagnostic === 'unknown' &&
    (recorded === 'quota' || recorded === 'auth') && !message.providerReceipt?.failure?.httpStatus;
  const kind = isNativeSessionMissingError(reason)
    ? 'session-missing'
    : balance ? 'balance' : (staleHint ? undefined : recorded) ??
      (diagnostic === 'auth_expired' ? 'auth' : diagnostic === 'not_installed' ? 'not-installed' : diagnostic);
  return { message: text, kind, reason, native: kind === 'auth' || kind === 'session-missing' ? undefined : native };
}

export function withoutFailureEcho(blocks: Block[], failure: ChatFailure): Block[] {
  const usage = failure.kind === 'cli-usage' && isOpenCodeUsage(blocks.flatMap(b => b.type === 'text' ? [b.text] : []).join(''));
  const normalize = (text: string) => text.trim().replace(/^(?:请求失败[：:]\s*|error:\s*)/i, '')
    .replace(/^(?:HTTP\s+)?(?:401|403)\s*[:：-]?\s+/i, '').replace(/\s+/g, ' ').replace(/[.!。]$/, '');
  const reason = normalize(failure.reason);
  const isEcho = (text: string) => !!reason && (normalize(text) === reason || !!failure.native && text.trim() === failure.message.trim());
  return blocks.flatMap<Block>(block => {
    if (block.type === 'error') return [];
    if (block.type !== 'text') return [block];
    if (usage) return [];
    if (isEcho(block.text)) return [];
    const trimmed = block.text.trimEnd();
    const tailStart = trimmed.lastIndexOf('\n');
    if (tailStart >= 0 && isEcho(trimmed.slice(tailStart + 1))) {
      return [{ ...block, text: trimmed.slice(0, tailStart).trimEnd() }];
    }
    return [block];
  });
}

export function hasContentOutsideFailure(blocks: Block[]) {
  return blocks.some(block => block.type === 'text' ? block.text.trim().length > 0 : block.type !== 'raw');
}
