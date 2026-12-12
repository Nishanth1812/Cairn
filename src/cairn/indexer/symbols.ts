export interface CodeSymbol { name: string; kind: string; startLine: number; endLine: number }

type Rule = { regex: RegExp; kind: string; /** Match against the declaration header (lines up to its `{` or `;`), so wrapped signatures register. */ multiline?: boolean };
const rules: Record<string, Rule[]> = {
  ts: [
    { regex: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([\w$]+)/, kind: 'function' },
    { regex: /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([\w$]+)/, kind: 'class' },
    { regex: /^\s*(?:export\s+)?interface\s+([\w$]+)/, kind: 'interface' },
    { regex: /^\s*(?:export\s+)?type\s+([\w$]+)/, kind: 'type' },
    { regex: /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([\w$]+)/, kind: 'type' },
    { regex: /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/, kind: 'function' },
    // Top-level constants only (column 0): a template, config object or message that a query names by identifier.
    { regex: /^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=/, kind: 'variable' },
    { regex: /^\s*(?:async\s+)?(?:static\s+)?([\w$]+)\s*\([^;]*\)\s*\{/, kind: 'method', multiline: true },
  ],
  py: [
    { regex: /^\s*(?:async\s+)?def\s+([\w]+)/, kind: 'function' },
    { regex: /^\s*class\s+([\w]+)/, kind: 'class' },
    // Module-level assignments only (column 0): constants and configuration that other modules import by name.
    { regex: /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/, kind: 'variable' },
  ],
  go: [ { regex: /^(?:const|var)\s+([\w]+)\s*(?:[\w.*[\]]+\s*)?=/, kind: 'variable' }, { regex: /^\s*func\s+(?:\([^)]*\)\s*)?([\w]+)/, kind: 'function' }, { regex: /^\s*type\s+([\w]+)\s+(?:struct|interface)\b/, kind: 'type' } ],
  rs: [
    { regex: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([\w]+)/, kind: 'function' },
    { regex: /^\s*(?:pub\s+)?struct\s+([\w]+)/, kind: 'class' },
    { regex: /^\s*(?:pub\s+)?enum\s+([\w]+)/, kind: 'type' },
    { regex: /^\s*(?:pub\s+)?trait\s+([\w]+)/, kind: 'interface' },
    { regex: /^\s*(?:pub\s+)?type\s+([\w]+)/, kind: 'type' },
    { regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?([A-Za-z_]\w*)\s*:/, kind: 'variable' },
  ],
  java: [
    { regex: /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized)\s+)*class\s+([\w]+)/, kind: 'class' },
    { regex: /^\s*(?:(?:public|protected|private|static|final|abstract)\s+)*interface\s+([\w]+)/, kind: 'interface' },
    { regex: /^\s*(?:(?:public|protected|private|static|final|synchronized|abstract|native|default)\s+)*[\w<>\[\], ?.]+\s+([\w]+)\s*\([^;]*\)\s*(?:throws[^{;]*)?\{/, kind: 'method', multiline: true },
  ],
  c: [
    { regex: /^\s*#\s*define\s+([A-Za-z_]\w*)\(/, kind: 'function' },
    { regex: /^\s*#\s*define\s+([A-Za-z_]\w*)/, kind: 'variable' },
    { regex: /^\s*(?:typedef\s+)?(?:struct|enum)\s+([\w]+)/, kind: 'type' },
    { regex: /^\s*(?:[\w*]+\s+)+([\w]+)\s*\([^;]*\)\s*\{/, kind: 'function', multiline: true },
  ],
  cpp: [
    { regex: /^\s*#\s*define\s+([A-Za-z_]\w*)\(/, kind: 'function' },
    { regex: /^\s*#\s*define\s+([A-Za-z_]\w*)/, kind: 'variable' },
    { regex: /^\s*(?:class|struct)\s+([\w]+)/, kind: 'class' },
    { regex: /^\s*(?:[\w:*&<>]+\s+)+([\w~]+)\s*\([^;]*\)\s*(?:const\s*)?\{/, kind: 'function', multiline: true },
  ],
  // C#: .cs was mapped to a language but produced no symbols, so methods and types were invisible to lookups.
  cs: [
    { regex: /^\s*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|unsafe|new|file)\s+)*(?:class|record)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { regex: /^\s*(?:(?:public|private|protected|internal|partial|new|unsafe|file)\s+)*interface\s+([A-Za-z_]\w*)/, kind: 'interface' },
    { regex: /^\s*(?:(?:public|private|protected|internal|partial|readonly|new|unsafe|ref|file)\s+)*(?:struct|enum)\s+([A-Za-z_]\w*)/, kind: 'type' },
    { regex: /^\s*(?:(?:public|private|protected|internal|static|virtual|override|abstract|async|sealed|extern|unsafe|new|partial)\s+)*[A-Za-z_][\w<>\[\],.?]*\s+([A-Za-z_]\w*)\s*(?:<[^>()]*>)?\s*\([^;]*\)\s*(?:where[^{=;]*)?(?:\{|=>)/, kind: 'method', multiline: true },
  ],
};

// Extensions that share another language's rules (JS module variants read as JS/TS; .h as C; .hpp and .cc as C++).
const RULE_SET: Record<string, string> = { tsx: 'ts', js: 'ts', jsx: 'ts', mjs: 'ts', cjs: 'ts', mts: 'ts', cts: 'ts', h: 'c', hpp: 'cpp', cc: 'cpp' };

// Strings and line comments carry braces and parentheses that are not syntax; blanking them keeps the scans honest.
function blankStringsAndComments(line: string): string {
  return line.replace(/\/\/.*$/, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, (text) => ' '.repeat(text.length));
}

const HEADER_MAX_LINES = 8;
/** The declaration starting at `index`, joined across lines until its `{` or `;`, so a wrapped signature matches as one. */
function headerAt(lines: string[], index: number): string {
  let header = '';
  for (let i = index; i < Math.min(lines.length, index + HEADER_MAX_LINES); i++) {
    header += (i === index ? '' : ' ') + lines[i]!.trim();
    if (/[{;]/.test(blankStringsAndComments(lines[i]!))) break;
  }
  return header;
}

/**
 * Where the body of the declaration at `start` opens: the first `{` at parenthesis depth zero, reached before any `;`.
 * Parameter defaults and type annotations sit inside parentheses, so a wrapped signature's body is still found.
 */
function bodyOpenAt(lines: string[], start: number): { line: number; column: number } | undefined {
  let depth = 0;
  for (let i = start - 1; i < Math.min(lines.length, start - 1 + 30); i++) {
    const code = blankStringsAndComments(lines[i]!);
    for (let column = 0; column < code.length; column++) {
      const char = code[column];
      if (char === '(') depth++;
      else if (char === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0 && char === '{') return { line: i, column };
      else if (depth === 0 && char === ';') return undefined;
    }
  }
  return undefined;
}

function endLine(lines: string[], start: number, language: string): number {
  const first = lines[start - 1] ?? '';
  if (language === 'python') {
    const indent = first.match(/^\s*/)?.[0].length ?? 0;
    let end = start;
    for (let i = start; i < lines.length; i++) {
      if (lines[i]!.trim() && (lines[i]!.match(/^\s*/)?.[0].length ?? 0) <= indent) break;
      end = i + 1;
    }
    return end;
  }
  const open = bodyOpenAt(lines, start);
  let depth = 0;
  let opened = false;
  for (let i = open?.line ?? start - 1; i < lines.length; i++) {
    // The scan begins at the body's brace, so braces in a parameter default on the same line are not counted.
    const text = i === open?.line ? lines[i]!.slice(open.column) : lines[i]!;
    for (const char of text) {
      if (char === '{') { depth++; opened = true; }
      else if (char === '}' && opened && --depth === 0) return i + 1;
    }
    if (!opened && i > start - 1) break;
  }
  return start;
}

export function languageOf(path: string): string | undefined {
  const extension = path.split('.').at(-1)?.toLowerCase();
  return extension && Object.hasOwn(LANGUAGE_BY_EXTENSION, extension) ? LANGUAGE_BY_EXTENSION[extension] : undefined;
}

/** One language table for the walker, the symbol rules and reference queries. Module variants (.mjs, .cts) read as JS/TS. */
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  py: 'python', go: 'go', rs: 'rust', java: 'java', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp',
  json: 'json', md: 'markdown', sql: 'sql',
};

export function detectLanguage(path: string): string | undefined {
  return languageOf(path);
}

const KEYWORDS = new Set(['if', 'else', 'catch', 'for', 'while', 'switch', 'case', 'do', 'try', 'return', 'throw', 'new', 'delete', 'typeof', 'instanceof', 'in', 'of', 'await', 'yield', 'with', 'super', 'function']);

export function extractSymbols(source: string, pathOrLanguage: string): CodeSymbol[] {
  const extension = pathOrLanguage.includes('.') ? pathOrLanguage.split('.').at(-1)!.toLowerCase() : pathOrLanguage.toLowerCase();
  const language = RULE_SET[extension] ?? extension;
  const patterns = rules[language];
  if (!patterns) return [];
  const lines = source.split(/\r?\n/);
  const found: CodeSymbol[] = [];
  for (let index = 0; index < lines.length; index++) {
    for (const rule of patterns) {
      const text = rule.multiline ? headerAt(lines, index) : lines[index]!;
      const match = text.match(rule.regex);
      if (match?.[1] && !KEYWORDS.has(match[1])) { found.push({ name: match[1], kind: rule.kind, startLine: index + 1, endLine: endLine(lines, index + 1, language === 'py' ? 'python' : language) }); break; }
    }
  }
  return found;
}
