// Standard USD per million text tokens (input / cache read / output).
// https://developers.openai.com/api/docs/pricing/ and individual model pages.
// Only direct OpenAI HTTP calls. No inferred subscription spend, tool fees or gateway tariffs.
const standard = new Map<string, [number, number, number, number?, number?]>([
  ['gpt-6.3-astra', [8, .4, 40, 1050000, 272000]],
  ['gpt-6.2-sol', [2, .1, 10, undefined, 272000]],
  ['gpt-6.1-terra', [1, .05, 5, 1050000, 272000]],
  ['gpt-6-luna', [.1, .01, .5, undefined, 272000]],
  ['gpt-5.5', [5, .5, 30, 1050000, 272000]],
  ['gpt-5.4', [2.5, .25, 15, 1050000, 272000]],
  ['gpt-5.4-mini', [.75, .075, 4.5, 400000]],
  ['gpt-4.1-mini', [.4, .1, 1.6, 1047576]],
]);

export function openAiTextPrice(url: string, model: string, input: number, cached: number | null,
  output: number | null, tier?: string) {
  if (!url.startsWith('https://api.openai.com/')) return;
  const rates = standard.get(model.replace(/-\d{4}-\d{2}-\d{2}$/, ''));
  if (!rates) return;
  const [read, hit, write, size, threshold] = rates;
  if ((tier && tier !== 'default') || cached == null || output == null || cached > input ||
    ![input, output, cached].every(n => Number.isSafeInteger(n) && n >= 0)) return { size };
  const long = threshold !== undefined && input > threshold;
  return { size, estimateUsd: (((input - cached) * read + cached * hit) * (long ? 2 : 1)
    + output * write * (long ? 1.5 : 1)) / 1e6 };
}
