// Characters per token. The old 4-per-token estimate, padded by 10%, undercounted code by 15-25%: code tokenizes at about
// three characters per token, prose at nearer four.
const CODE_CHARS_PER_TOKEN = 3;
const PROSE_CHARS_PER_TOKEN = 3.8;
// Share of non-letter, non-digit, non-space characters above which text reads as code (punctuation-heavy).
const CODE_DENSITY = 0.12;
const SAMPLE_CHARS = 4000;

/**
 * Estimated tokens for `text`. Code-like text (punctuation-dense) is counted at about three characters per token, prose at
 * about 3.8, so budgets hold for what agents actually receive. Density is judged on a leading sample to keep this O(1) for
 * large chunks.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const sample = text.length > SAMPLE_CHARS ? text.slice(0, SAMPLE_CHARS) : text;
  const symbols = countSymbols(sample);
  const codeLike = symbols / sample.length >= CODE_DENSITY;
  return Math.ceil(text.length / (codeLike ? CODE_CHARS_PER_TOKEN : PROSE_CHARS_PER_TOKEN));
}

/** Characters that are not letters, digits or whitespace. Indexing calls this often, and source is nearly all ASCII. */
function countSymbols(sample: string): number {
  let count = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    // Only the Unicode classes know a non-ASCII letter from a symbol.
    if (code > 0x7f) return sample.replace(/[\p{L}\p{N}\s]/gu, '').length;
    const letter = (code | 0x20) >= 0x61 && (code | 0x20) <= 0x7a, digit = code >= 0x30 && code <= 0x39, space = code === 0x20 || (code >= 0x09 && code <= 0x0d);
    if (!letter && !digit && !space) count++;
  }
  return count;
}
