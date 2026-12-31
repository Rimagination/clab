/** Per-invocation evidence. A provider configuration name identifies the local route, not a verified billing plan. */
export interface TurnProviderReceipt {
  groupContext?: 'new' | 'resumed' | 'recovered' | 'transcript';
  /** The host rejected this turn before invoking the adapter. */
  notCalled?: true;
  source?: 'shared' | 'profile' | 'agent';
  providerName?: string;
  /** Plan identifier explicitly reported by the account or service for this invocation. */
  planName?: string;
  providerHost?: string;
  requestedModel?: string;
  /** Only an explicit model identifier from the upstream response or engine output. */
  reportedModel?: string;
  failure?: ProviderFailure;
}

export interface ProviderFailure {
  kind: 'balance' | 'payment' | 'quota' | 'permission' | 'authentication' | 'rate-limit' | 'unknown';
  httpStatus?: number;
  providerCode?: string;
}

export function classifyProviderFailure(message: string, httpStatus?: number, providerCode?: string): ProviderFailure {
  // Match an upstream HTTP response or symbolic code, never a model suffix, port, or recovery suggestion.
  const original = message.split(/(?:怎么恢复\s*[：:]|请检查|请前往)/u)[0];
  const statusMatch = original.match(/(?:\bHTTP(?:\/\d(?:\.\d)?)?|\b(?:unexpected\s+)?status(?:Code|\s+code)?|\bAPI error|\bresponse code)["'\s:=：]+([45]\d\d)\b|(?:^|\s)([45]\d\d)\s+(?:forbidden|unauthorized|payment required|too many requests|\{)/i);
  const status = Number.isInteger(httpStatus) && httpStatus! >= 400 && httpStatus! <= 599 ? httpStatus
    : statusMatch ? Number(statusMatch[1] ?? statusMatch[2]) : undefined;
  const rawCode = providerCode ?? original.match(/["']code["']\s*:\s*["']([\w.-]+)["']/i)?.[1]
    ?? original.match(/["']type["']\s*:\s*["']([\w.-]*(?:_error|_denied))["']/i)?.[1];
  const code = rawCode && /^[\w.:-]{1,80}$/.test(rawCode) && rawCode !== 'error' ? rawCode : undefined;
  const text = (code ?? '') + ' ' + original;
  let kind: ProviderFailure['kind'] = 'unknown';
  if (/insufficient[\s_-]*(?:account[\s_-]*)?(?:balance|credits?|funds)|(?:credit|account) balance (?:is )?too low|余额不足|欠费/i.test(text)) kind = 'balance';
  else if (code === 'provider.free-limit' || code === 'provider.quota' ||
    /insufficient[_ -]quota|quota[_ -](?:exceeded|exhausted)|usage_limit_exceeded|hit your usage limit|free usage limit reached|额度(?:不足|用尽|已耗尽|已用完)/i.test(text)) kind = 'quota';
  else if (status === 402) kind = 'payment';
  else if (status === 403 || /permission_denied|permission_error|access_denied|无(?:权|权限)(?:调用|访问)(?:模型|接口)|没有(?:模型|调用)权限|(?:model|provider|api).{0,60}(?:permission denied|access denied|not permitted)/i.test(text)) kind = 'permission';
  else if (status === 401 || /invalid[_ -]api[_ -]key|authentication[_ -](?:failed|error)|invalid[_ -]token|密钥无效/i.test(text)) kind = 'authentication';
  else if (status === 429 || /rate[_ -]limit|too many requests|请求过于频繁/i.test(text)) kind = 'rate-limit';
  return { kind, ...(status ? { httpStatus: status } : {}), ...(code ? { providerCode: code } : {}) };
}

/** A CLI can emit an upstream rejection and then a generic exit error. Keep the more specific evidence. */
export function retainProviderFailure(current: ProviderFailure | undefined, next: ProviderFailure): ProviderFailure {
  if (current?.kind === 'balance' && next.kind === 'payment' && !current.httpStatus) {
    return { ...next, ...current };
  }
  const rank = (f: ProviderFailure) => (f.kind === 'unknown' ? 0 : f.kind === 'balance' || f.kind === 'quota' ? 8 : 4)
    + Number(f.httpStatus !== undefined) * 2 + Number(f.providerCode !== undefined);
  return current && rank(current) > rank(next) ? current : next;
}

/** Whitelist adapter fields; neither a key, a full address nor a raw service response belongs in a receipt. */
export function mergeProviderReceipt(previous: TurnProviderReceipt, update: Partial<TurnProviderReceipt>): TurnProviderReceipt {
  const next = { ...previous };
  if (update.source === 'agent' || update.source === 'profile' || update.source === 'shared') next.source = update.source;
  for (const key of ['providerName', 'planName', 'requestedModel', 'reportedModel'] as const) {
    const value = update[key];
    if (typeof value === 'string' && value.trim() && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)) next[key] = value.trim();
  }
  if (typeof update.providerHost === 'string' && /^[a-z\d.[\]:-]{1,255}$/i.test(update.providerHost)) next.providerHost = update.providerHost;
  return next;
}
