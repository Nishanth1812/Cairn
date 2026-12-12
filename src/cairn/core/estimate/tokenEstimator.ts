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
  const symbols = sample.replace(/[\p{L}\p{N}\s]/gu, '').length;
  const codeLike = symbols / sample.length >= CODE_DENSITY;
  return Math.ceil(text.length / (codeLike ? CODE_CHARS_PER_TOKEN : PROSE_CHARS_PER_TOKEN));
}
