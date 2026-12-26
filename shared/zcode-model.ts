/** ZCode 模型选择的稳定编码：provider 与 model 都可能含 `/` 或 `:`。 */
export const ZCODE_NATIVE_MODEL = 'zcode:native';

export function encodeZcodeModelId(providerId: string, modelId: string): string {
  return `zcode:${encodeURIComponent(providerId)}/${encodeURIComponent(modelId)}`;
}

export function parseZcodeModelId(value: unknown): { providerId: string; modelId: string } | null {
  if (typeof value !== 'string' || !value.startsWith('zcode:') || value === ZCODE_NATIVE_MODEL) return null;
  const rest = value.slice('zcode:'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  try {
    const providerId = decodeURIComponent(rest.slice(0, slash));
    const modelId = decodeURIComponent(rest.slice(slash + 1));
    if (!providerId || !modelId) return null;
    return { providerId, modelId };
  } catch {
    return null;
  }
}
