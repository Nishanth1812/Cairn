export interface ReferenceSite {
  identifier: string;
  line: number;
  groupName: string;
  symbolKind: string;
  referenceKind: 'call' | 'import' | 're-export' | 'module-level';
  specifier?: string;
}

/** What a line leaves open for the next one. */
export interface ReferenceMaskState {
  blockComment: boolean;
  stringDelimiter: string;
  templateBraces?: number[];
}

function classifyReferenceLine(
  sourceLine: string,
  code: string,
  hasOwner: boolean,
  inImport: boolean,
): { referenceKind: ReferenceSite['referenceKind']; nextInImport: boolean } {
  // `import(...)` with an argument and `import.meta` are expressions; Go's `import (` opens a block.
  const startsImport = /^\s*import\b(?!\s*\.)(?!\s*\(\s*\S)/.test(sourceLine) || /^\s*from\s+[\w.]+\s+import\b/.test(sourceLine);
  const cjsImport = /^\s*(?:const|let|var)\s+[^=]*=\s*require\s*\(/.test(code);
  if (inImport || startsImport || cjsImport) {
    // An import spans lines only while its bracket is open, in every supported language and with or without semicolons.
    const balance = (code.match(/[{(]/g)?.length ?? 0) - (code.match(/[})]/g)?.length ?? 0);
    return { referenceKind: 'import', nextInImport: inImport ? balance >= 0 : startsImport && balance > 0 };
  }
  if (/^\s*export\s+(?:type\s+)?(?:\{|\*)/.test(sourceLine)) return { referenceKind: 're-export', nextInImport: false };
  return { referenceKind: hasOwner ? 'call' : 'module-level', nextInImport: false };
}

function wildcardReexportSpecifier(sourceLine: string): string | undefined {
  return sourceLine.match(/^\s*export\s+(?:type\s+)?\*(?:\s+as\s+[\w$]+)?\s+from\s+['"]([^'"]+)['"]/)?.[1];
}

/**
 * A whole word of code. A patch finds the files that mention a name through the full-text index, so every word boundary here
 * must be one there too. SQLite's Unicode tables are old and glue newer emoji and symbols to the word beside them, so only
 * ASCII and long-established punctuation end a word; every other character is part of it.
 */
export const WORD = /[^\x00-\x23\x25-\x2f\x3a-\x40\x5b-\x5e\x60\x7b-\x7f\u00a0-\u00a9\u00ab-\u00b1\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u2000-\u2064\u2190-\u22ff\u2500-\u257f\u3000-\u3003\u3008-\u3011]+/gu;

export function referenceSites(
  chunks: Array<{ startLine: number; safeText: string }>,
  symbols: Array<{ name: string; kind: string; startLine: number; endLine: number }>,
  language: string,
  targetNames: ReadonlySet<string>,
): ReferenceSite[] {
  const hits = new Map<string, ReferenceSite>();
  let lastLine = 0, blockComment = false, stringDelimiter = '', templateBraces: number[] = [], inImport = false;
  const active: Array<(typeof symbols)[number] & { seen?: boolean }> = [];
  let nextOwner = 0;
  for (const chunk of chunks) {
    const lines = chunk.safeText.split('\n');
    for (let offset = 0; offset < lines.length; offset++) {
      const line = chunk.startLine + offset;
      if (line <= lastLine) continue;
      if (lastLine && line !== lastLine + 1) { blockComment = false; stringDelimiter = ''; templateBraces = []; inImport = false; }
      lastLine = line;
      while (nextOwner < symbols.length && symbols[nextOwner]!.startLine <= line) active.push({ ...symbols[nextOwner++]! });
      for (let i = active.length - 1; i >= 0; i--) if (active[i]!.endLine < line) active.splice(i, 1);
      const owner = active.reduce<(typeof active)[number] | undefined>((best, symbol) => !best || symbol.endLine - symbol.startLine < best.endLine - best.startLine ? symbol : best, undefined);
      const sourceLine = lines[offset]!;
      const code = maskCommentsAndStrings(sourceLine, { blockComment, stringDelimiter, templateBraces }, (state) => {
        blockComment = state.blockComment;
        stringDelimiter = state.stringDelimiter;
        templateBraces = state.templateBraces ?? [];
      }, language);
      const { referenceKind, nextInImport } = classifyReferenceLine(sourceLine, code, Boolean(owner), inImport);
      inImport = nextInImport;
      const groupName = owner?.name ?? 'module level';
      const symbolKind = owner?.kind ?? 'module';
      for (const match of code.matchAll(WORD)) {
        const identifier = match[0]!;
        if (!targetNames.has(identifier)) continue;
// A declaration's own name is its first occurrence at or after its start line, whatever the language's keyword is.
        const declared = active.find((symbol) => !symbol.seen && symbol.name === identifier);
        if (declared) { declared.seen = true; continue; }
        const site = { identifier, line, groupName, symbolKind, referenceKind };
        hits.set(`${line}:${identifier}:${referenceKind}`, site);
      }
      const wildcard = wildcardReexportSpecifier(sourceLine);
      if (wildcard) hits.set(`${line}:*`, { identifier: '', line, groupName: 'module level', symbolKind: 'module', referenceKind: 're-export', specifier: wildcard });
    }
  }
  return [...hits.values()];
}

const HASH_COMMENTS = new Set(['python', 'ruby', 'shell', 'php']);
const NO_SLASH_COMMENTS = new Set(['python', 'ruby', 'shell']);
const TRIPLE_QUOTES = new Set(['python', 'kotlin', 'swift', 'java', 'csharp']);
const SCRIPT = new Set(['typescript', 'javascript', 'vue']);
const REGEX_LITERAL = /\/(?:[^/\\[]|\\.|\[(?:[^\]\\]|\\.)*\])+\/[a-z]*/y;

/** The line with comments and string contents replaced by spaces, so columns stay the same. State carries over to the next line. */
export function maskCommentsAndStrings(
  line: string,
  initial: ReferenceMaskState,
  save: (state: ReferenceMaskState) => void,
  language: string,
): string {
  let output = '', quote = initial.stringDelimiter;
  let blockComment = initial.blockComment;
  const templateBraces = [...(initial.templateBraces ?? [])];
  if (!quote && !blockComment && !templateBraces.length && !/["'`/#]/.test(line)) return line;
  const script = SCRIPT.has(language), slashComments = !NO_SLASH_COMMENTS.has(language), hashComments = HASH_COMMENTS.has(language);
  let openedHere = false; // whether the current string began on this line
  let last = ''; // last character that is not a space, to tell a regex literal from a division
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!, next = line[i + 1];
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; output += ' '; i++; } output += ' '; continue; }
    if (quote) {
      if (script && quote === '`' && char === '$' && next === '{') {
        templateBraces.push(1);
        quote = '';
        output += '  ';
        i++;
        continue;
      }
      // A closing quote stays visible, so that a line ending in a string does not look unfinished.
      if (line.startsWith(quote, i)) { output += (openedHere ? '"' : ' ').padEnd(quote.length); i += quote.length - 1; quote = ''; last = '"'; continue; }
      if (char === '\\') { output += '  '; i++; continue; }
      output += ' ';
      continue;
    }
    if (templateBraces.length) {
      if (char === '{') templateBraces[templateBraces.length - 1]!++;
      else if (char === '}') {
        templateBraces[templateBraces.length - 1]!--;
        if (templateBraces[templateBraces.length - 1] === 0) {
          templateBraces.pop();
          quote = '`';
          output += ' ';
          continue;
        }
      }
    }
    if (slashComments && char === '/' && next === '/') break;
    if (slashComments && char === '/' && next === '*') { blockComment = true; output += '  '; i++; continue; }
    // `$#` and `${x#y}` in shell and `#[Attribute]` in PHP are not comments.
    if (hashComments && char === '#' && (language !== 'shell' || !i || /\s/.test(line[i - 1]!)) && (language !== 'php' || next !== '[')) break;
    if (script && char === '/' && (!last || '(,=:[!&|?{;+*%~^'.includes(last) || /\b(?:return|typeof|case|throw)\s*$/.test(output.slice(-10)))) {
      REGEX_LITERAL.lastIndex = i;
      const literal = REGEX_LITERAL.exec(line)?.[0];
      if (literal) { output += ' '.repeat(literal.length); i += literal.length - 1; last = '"'; continue; }
    }
    if (TRIPLE_QUOTES.has(language) && (line.startsWith('"""', i) || (language === 'python' && line.startsWith("'''", i)))) { quote = line.slice(i, i + 3); openedHere = true; output += '   '; i += 2; continue; }
    // In Rust an apostrophe also starts a lifetime (`&'a str`), and shell double quotes hold calls (`"$(name)"`), so neither opens a string there.
    const opensString = char === '"' ? language !== 'shell' : char === '`' ? language !== 'shell' : char === "'" && (language !== 'rust' || /^'(?:\\.[^']*|[^\\'])'/.test(line.slice(i, i + 14)));
    if (opensString) { quote = char; openedHere = true; output += ' '; continue; }
    output += char;
    if (char !== ' ' && char !== '\t') last = char;
  }
  const spansLines = quote.length === 3 || (quote === '`' && (script || language === 'go'));
  save({ blockComment, stringDelimiter: spansLines ? quote : '', templateBraces });
  return output;
}
