export interface ReferenceSite {
  identifier: string;
  line: number;
  groupName: string;
  symbolKind: string;
  referenceKind: 'call' | 'import' | 're-export' | 'module-level';
  specifier?: string;
}

export interface ReferenceMaskState {
  blockComment: boolean;
  stringDelimiter: string;
  templateBraces?: number[];
}

export function classifyReferenceLine(
  sourceLine: string,
  code: string,
  hasOwner: boolean,
  inImport: boolean,
): { referenceKind: ReferenceSite['referenceKind']; nextInImport: boolean } {
  const startsImport = /^\s*import\b/.test(sourceLine);
  const pythonImport = /^\s*from\s+[\w.]+\s+import\b/.test(sourceLine);
  const cjsImport = /^\s*(?:const|let|var)\s+[^=]*=\s*require\s*\(/.test(code);
  const isImport = inImport || startsImport || pythonImport || cjsImport;
  const nextInImport = (inImport || startsImport) && !/\bfrom\s+['"]|^\s*import\s+['"]|;/.test(code);
  if (isImport) return { referenceKind: 'import', nextInImport };
  if (/^\s*export\s+(?:type\s+)?(?:\{|\*)/.test(sourceLine)) return { referenceKind: 're-export', nextInImport: false };
  return { referenceKind: hasOwner ? 'call' : 'module-level', nextInImport: false };
}

export function wildcardReexportSpecifier(sourceLine: string): string | undefined {
  return sourceLine.match(/^\s*export\s+(?:type\s+)?\*(?:\s+as\s+[\w$]+)?\s+from\s+['"]([^'"]+)['"]/)?.[1];
}

export function referenceSites(
  chunks: Array<{ startLine: number; safeText: string }>,
  symbols: Array<{ name: string; kind: string; startLine: number; endLine: number }>,
  file: string,
  targetNames: ReadonlySet<string>,
): ReferenceSite[] {
  const hits = new Map<string, ReferenceSite>();
  let lastLine = 0, blockComment = false, stringDelimiter = '', templateBraces: number[] = [], inImport = false;
  const active: typeof symbols = [];
  let nextOwner = 0;
  for (const chunk of chunks) {
    const lines = chunk.safeText.split('\n');
    for (let offset = 0; offset < lines.length; offset++) {
      const line = chunk.startLine + offset;
      if (line <= lastLine) continue;
      if (lastLine && line !== lastLine + 1) { blockComment = false; stringDelimiter = ''; templateBraces = []; inImport = false; }
      lastLine = line;
      while (nextOwner < symbols.length && symbols[nextOwner]!.startLine <= line) active.push(symbols[nextOwner++]!);
      for (let i = active.length - 1; i >= 0; i--) if (active[i]!.endLine < line) active.splice(i, 1);
      const owner = active.reduce<(typeof symbols)[number] | undefined>((best, symbol) => !best || symbol.endLine - symbol.startLine < best.endLine - best.startLine ? symbol : best, undefined);
      const sourceLine = lines[offset]!;
      const code = maskCommentsAndStrings(sourceLine, { blockComment, stringDelimiter, templateBraces }, (state) => {
        blockComment = state.blockComment;
        stringDelimiter = state.stringDelimiter;
        templateBraces = state.templateBraces ?? [];
      }, /\.py$/i.test(file));
      const { referenceKind, nextInImport } = classifyReferenceLine(sourceLine, code, Boolean(owner), inImport);
      inImport = nextInImport;
      const groupName = owner?.name ?? 'module level';
      const symbolKind = owner?.kind ?? 'module';
      for (const match of code.matchAll(/[\p{L}\p{N}_$]+/gu)) {
        const identifier = match[0]!;
        if (!targetNames.has(identifier)) continue;
        if (owner?.name === identifier && owner.startLine === line && /(?:function|class|interface|type|const|let|var)\s+$/.test(code.slice(0, match.index))) continue;
        const site = { identifier, line, groupName, symbolKind, referenceKind };
        hits.set(`${line}:${identifier}:${referenceKind}`, site);
      }
      const wildcard = wildcardReexportSpecifier(sourceLine);
      if (wildcard) hits.set(`${line}:*`, { identifier: '', line, groupName: 'module level', symbolKind: 'module', referenceKind: 're-export', specifier: wildcard });
    }
  }
  return [...hits.values()];
}

export function maskCommentsAndStrings(
  line: string,
  initial: ReferenceMaskState,
  save: (state: ReferenceMaskState) => void,
  python: boolean,
): string {
  let output = '', quote = initial.stringDelimiter;
  let blockComment = initial.blockComment;
  const templateBraces = [...(initial.templateBraces ?? [])];
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!, next = line[i + 1];
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; i++; } output += ' '; continue; }
    if (quote) {
      if (quote === '`' && char === '$' && next === '{') {
        templateBraces.push(1);
        quote = '';
        output += '  ';
        i++;
        continue;
      }
      if (line.startsWith(quote, i)) { output += ' '.repeat(quote.length); i += quote.length - 1; quote = ''; continue; }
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
    if (char === '/' && next === '/') break;
    if (char === '/' && next === '*') { blockComment = true; output += '  '; i++; continue; }
    if (python && char === '#') break;
    if (python && (line.startsWith('"""', i) || line.startsWith("'''", i))) { quote = line.slice(i, i + 3); output += '   '; i += 2; continue; }
    if (char === '"' || char === "'" || char === '`') { quote = char; output += ' '; continue; }
    output += char;
  }
  save({ blockComment, stringDelimiter: quote === '`' || quote.length === 3 ? quote : '', templateBraces });
  return output;
}
