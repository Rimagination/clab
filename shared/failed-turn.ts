/** Both ends must agree on the exact turn being replaced, even after navigation. */
export interface TurnEdit {
  userId: string;
  tailId: string;
  unansweredContent?: string;
  confirmed?: boolean;
}

export function lastTurn<T extends { id: string; role: string }>(rows: readonly T[]) {
  let index = rows.length - 1;
  while (index >= 0 && rows[index].role !== 'user') index--;
  if (index < 0) return;
  const replies = rows.slice(index + 1);
  if (replies.some(row => row.role !== 'assistant')) return;
  return { index, prompt: rows[index], replies, tailId: rows[rows.length - 1].id };
}

// A previous client may have appended several errors to a single question.
// Only replace the trailing failures, never an earlier successful reply.
export function retryStart<T>(replies: readonly T[], failed: (reply: T) => boolean) {
  let start = replies.length - 1;
  while (start > 0 && failed(replies[start - 1])) start--;
  return Math.max(0, start);
}

const regionUnavailable = /\b(?:this |the )?model is (?:not available|unavailable) in your (?:country|region)\b/i;

export function modelRejected(message: string): boolean {
  return regionUnavailable.test(message) ||
    /\b(?:model_not_found|unsupported_model|invalid_model|unknown model)\b|\bmodel\b.{0,100}(?:not found|not supported|does not exist|not available (?:for|to))|模型.{0,50}(?:不支持|不可用|不存在)|(?:未找到|找不到|无权访问|不支持).{0,20}模型/i.test(message);
}

// Advice may mention unrelated causes (login, quota, model selection).
// It must never become evidence when an error passes through another layer.
export function failureEvidence(message: string) {
  return message.split(/\s*。?怎么恢复\s*[：:]/u, 1)[0].trim();
}

export interface OpenCodeFailure {
  kind: 'free-limit' | 'region' | 'provider';
  reason: string;
}

/** A provider can embed a JSON envelope in the message itself. Only show its explanation. */
export function openCodeErrorText(message: string): string {
  const text = message.trim().replace(/^Error:\s*/i, '');
  if (!text.startsWith('{')) return text;
  try {
    const data = JSON.parse(text);
    const reason = [data?.error?.message, data?.message, data?.error, data?.error?.code, data?.error?.type]
      .find(value => typeof value === 'string' && value.trim());
    if (reason) return reason.trim();
  } catch { /* A legacy diagnostic may have truncated the response. */ }
  return 'OpenCode 未提供具体的错误信息。';
}

/** OpenCode 2.x reports a provider type. Older Clab replies wrapped the native
 * message in CLI diagnostics, including guesses that aren't provider evidence. */
export function openCodeFailure(message: string, providerCode?: string): OpenCodeFailure | undefined {
  const evidence = failureEvidence(message);
  const legacy = /^OpenCode 退出码[^\n]*\nCLI 未在 stderr 输出原因，最后一次结构化错误[：:]\s*([^\r\n]+)/i.exec(evidence);
  const reason = legacy ? openCodeErrorText(legacy[1]) : evidence;
  if (providerCode === 'provider.free-limit' || /^(?:FreeUsageLimitError\b|Free usage limit reached\b)/i.test(reason) ||
      /^OpenCode 上游返回 429，当前模型的免费额度已用完/.test(reason)) {
    return { kind: 'free-limit', reason };
  }
  if (regionUnavailable.test(reason)) return { kind: 'region', reason };
  if (legacy || (typeof providerCode === 'string' && providerCode.startsWith('provider.')) || providerCode === 'APIError') {
    return { kind: 'provider', reason };
  }
}

/** Only a single error block proves the provider declined without partial work.
 * Never infer this from the preview text, which can also be a user's message. */
export function openCodeRefusalOnly(blocks: unknown): OpenCodeFailure | undefined {
  if (typeof blocks === 'string') {
    try { blocks = JSON.parse(blocks); } catch { return; }
  }
  if (!Array.isArray(blocks) || blocks.length !== 1) return;
  const [block] = blocks;
  if (block?.type !== 'error' || typeof block.message !== 'string') return;
  const failure = openCodeFailure(block.message, block.providerCode);
  if (failure?.kind === 'free-limit' || failure?.kind === 'region') return failure;
}

export function openCodeUsageStart(line: string) {
  return /^(?:usage:\s*)?opencode\s+run\s+\[/i.test(line.trim());
}

export function isOpenCodeUsage(text: string) {
  return openCodeUsageStart(text) && /--format\b/i.test(text) && /--model\b/i.test(text);
}

/** Local assistant policy checks happen before dispatch. Include legacy reserve errors. */
export function assistantPolicyRejection(message: string) {
  return /^(?:本轮未发送。[^\r\n]{1,180}。|(?:[^\r\n]{1,60} )?额度已达保留线[。，])请在「用量与授权」中检查设置。$/.test(message);
}

/** A missing answer alone cannot tell us whether an agent ran a command. */
export function retryNeedsReview(blocks: unknown, toolCalls?: unknown): boolean {
  if (typeof toolCalls === 'string') {
    try { toolCalls = JSON.parse(toolCalls); } catch { return true; }
  }
  if (toolCalls && (!Array.isArray(toolCalls) || toolCalls.length)) return true;
  if (typeof blocks === 'string') {
    try { blocks = JSON.parse(blocks); } catch { return true; }
  }
  if (!Array.isArray(blocks) || !blocks.some(b => b?.type === 'error')) return true;
  return blocks.some(block => {
    if (block?.type === 'error') {
      const message = String(block.message ?? '');
      if (/timed?\s*out|connection reset|ECONNRESET|disconnect|stream.*(?:closed|interrupt)|aborted|超时|中断|断开|取消|未确认/i.test(message)) return true;
      // Unknown failures may be a lost response. Only clear startup failures
      // and explicit rejections qualify for the one-click action.
      return !assistantPolicyRejection(message) && !modelRejected(message) &&
        !/\b(?:401|403|429|ENOENT|EAGAIN|EBUSY|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|unauthorized|invalid_api_key|insufficient_quota)\b|session.{0,40}(?:not found|does not exist)|未登录|登录已失效|启动失败|未安装|未配置.*密钥|余额不足/i.test(message);
    }
    if (block?.type === 'text') return !!String(block.text ?? '').trim();
    return true;
  });
}
