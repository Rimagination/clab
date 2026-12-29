// A local allowance, independent of the persisted KB chunking algorithm.
// Count runs of digits in groups of three, not as English prose. Charge
// separators, line breaks and CJK text separately so tables and logs cannot
// fill a window at the old one-token-per-four-characters rate.
export function estimateTokens(text: string): number {
  let quarters = 0;
  let digits = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      if (digits++ % 3 === 0) quarters += 4;
    } else {
      digits = 0;
      const letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
      quarters += letter || c === 32 ? 1 : 4;
    }
  }
  return Math.ceil(quarters / 4);
}
