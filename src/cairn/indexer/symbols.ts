import { maskCommentsAndStrings, type ReferenceMaskState } from '../core/referenceSites.js';

export interface CodeSymbol { name: string; kind: string; startLine: number; endLine: number }

type Rule = { regex: RegExp; kind: string; /** Match against the declaration header (lines up to its body or `;`), so wrapped signatures register. */ multiline?: boolean };

// Balanced parentheses, three levels deep: a parameter list with defaults such as `(cb = () => {})`, but not `(a).map((b) => c)`.
const ARGS = String.raw`\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)`;
const TS_TYPE = String.raw`(?::(?:[^=]|=>)*?)?`;
const ARROW = String.raw`(?:async\s*)?(?:function\b|(?:<[^>]*>\s*)?${ARGS}\s*(?::[^=]*(?:=>[^=]*)?)?=>|[\w$]+\s*=>)`;
const TS_MEMBER = String.raw`(?:public|private|protected|static|override|readonly|abstract|accessor|async|get|set)\s+`;
const PHP_MODIFIERS = String.raw`(?:(?:public|protected|private|static|final|abstract|readonly)\s+)*`;
const KOTLIN_MODIFIERS = String.raw`(?:(?:@[\w.:]+(?:\([^)]*\))?|public|private|protected|internal|open|abstract|final|sealed|data|enum|inner|value|annotation|companion|suspend|inline|override|operator|infix|tailrec|external|expect|actual|const|lateinit)\s+)*`;
const SWIFT_MODIFIERS = String.raw`(?:(?:@\w+(?:\([^)]*\))?|public|private|fileprivate|internal|open|final|static|class|override|mutating|nonisolated|indirect|convenience|required)\s+)*`;
const RUST_VISIBILITY = String.raw`(?:pub(?:\s*\([^)]*\))?\s+)?`;

const rules: Record<string, Rule[]> = {
  ts: [
    { regex: /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function(?:\s*\*\s*|\s+)([\w$]+)/, kind: 'function' },
    { regex: /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([\w$]+)/, kind: 'class' },
    { regex: /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?interface\s+([\w$]+)/, kind: 'interface' },
    { regex: /^\s*(?:export\s+)?(?:declare\s+)?type\s+([\w$]+)/, kind: 'type' },
    { regex: /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([\w$]+)/, kind: 'type' },
    { regex: new RegExp(String.raw`^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*${TS_TYPE}=\s*${ARROW}`), kind: 'function', multiline: true },
    // Top-level constants only (column 0): a template, config object or message that a query names by identifier.
    { regex: new RegExp(String.raw`^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([\w$]+)\s*${TS_TYPE}=(?!>)`), kind: 'variable' },
    { regex: new RegExp(String.raw`^\s*(?:${TS_MEMBER})*(?:\*\s*)?#?([\w$]+)\s*(?:<[^()]*>)?\s*${ARGS}\s*(?::[^;]*?)?\{`), kind: 'method', multiline: true },
    { regex: new RegExp(String.raw`^\s*(?:${TS_MEMBER})+#?([\w$]+)\s*${TS_TYPE}=\s*${ARROW}`), kind: 'method', multiline: true },
  ],
  py: [
    { regex: /^\s*(?:async\s+)?def\s+([\w]+)/, kind: 'function' },
    { regex: /^\s*class\s+([\w]+)/, kind: 'class' },
    // Module-level assignments only (column 0): constants and configuration that other modules import by name.
    { regex: /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/, kind: 'variable' },
  ],
  go: [ { regex: /^(?:const|var)\s+([\w]+)\s*(?:[\w.*[\]]+\s*)?=/, kind: 'variable' }, { regex: /^\s*func\s+(?:\([^)]*\)\s*)?([\w]+)/, kind: 'function' }, { regex: /^type\s+([\w]+)|^\s*type\s+([\w]+)\s+(?:struct|interface)\b/, kind: 'type' } ],
  rs: [
    { regex: new RegExp(String.raw`^\s*${RUST_VISIBILITY}(?:(?:default|const|async|unsafe|extern(?:\s+"[^"]*")?)\s+)*fn\s+([\w]+)`), kind: 'function' },
    { regex: new RegExp(String.raw`^\s*${RUST_VISIBILITY}(?:struct|union)\s+([\w]+)`), kind: 'class' },
    { regex: new RegExp(String.raw`^\s*${RUST_VISIBILITY}enum\s+([\w]+)`), kind: 'type' },
    { regex: new RegExp(String.raw`^\s*${RUST_VISIBILITY}(?:unsafe\s+)?trait\s+([\w]+)`), kind: 'interface' },
    { regex: new RegExp(String.raw`^\s*${RUST_VISIBILITY}type\s+([\w]+)`), kind: 'type' },
    { regex: new RegExp(String.raw`^\s*${RUST_VISIBILITY}(?:const|static)\s+(?:mut\s+)?([A-Za-z_]\w*)\s*:`), kind: 'variable' },
    { regex: /^\s*macro_rules!\s*([\w]+)/, kind: 'function' },
  ],
  java: [
    { regex: /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|sealed|non-sealed|strictfp)\s+)*(?:class|record)\s+([\w]+)/, kind: 'class' },
    { regex: /^\s*(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed|strictfp)\s+)*@?interface\s+([\w]+)/, kind: 'interface' },
    { regex: /^\s*(?:(?:public|protected|private|static|final|strictfp)\s+)*enum\s+([\w]+)/, kind: 'type' },
    { regex: /^\s*(?:(?:public|protected|private|static|final|synchronized|abstract|native|default)\s+)*[\w<>[\], ?.]+\s+([\w]+)\s*\([^;]*\)\s*(?:throws[^{;]*)?\{/, kind: 'method', multiline: true },
  ],
  c: [
    { regex: /^\s*#\s*define\s+([A-Za-z_]\w*)\(/, kind: 'function' },
    { regex: /^\s*#\s*define\s+([A-Za-z_]\w*)/, kind: 'variable' },
    { regex: /^\s*(?:typedef\s+)?(?:struct|enum)\s+([\w]+)/, kind: 'type' },
    { regex: /^\s*(?:[\w*]+\s+)+\**([\w]+)\s*\([^;]*\)\s*\{/, kind: 'function', multiline: true },
  ],
  cpp: [
    { regex: /^\s*#\s*define\s+([A-Za-z_]\w*)\(/, kind: 'function' },
    { regex: /^\s*#\s*define\s+([A-Za-z_]\w*)/, kind: 'variable' },
    { regex: /^\s*enum(?:\s+(?:class|struct))?\s+([\w]+)/, kind: 'type' },
    { regex: /^\s*(?:class|struct)\s+([\w]+)/, kind: 'class' },
    { regex: /^\s*(?:(?:[\w:*&<>]+\s+)+[*&]*|(?=[\w<>]+::))(?:[\w<>]+::)*(~?[\w]+)\s*\([^;]*\)\s*(?:(?:const|noexcept|override|final)\s*)*(?::[^{;]*)?\{/, kind: 'function', multiline: true },
  ],
  // C#: .cs was mapped to a language but produced no symbols, so methods and types were invisible to lookups.
  cs: [
    { regex: /^\s*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|unsafe|new|file)\s+)*(?:class|record)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { regex: /^\s*(?:(?:public|private|protected|internal|partial|new|unsafe|file)\s+)*interface\s+([A-Za-z_]\w*)/, kind: 'interface' },
    { regex: /^\s*(?:(?:public|private|protected|internal|partial|readonly|new|unsafe|ref|file)\s+)*(?:struct|enum)\s+([A-Za-z_]\w*)/, kind: 'type' },
    { regex: /^\s*(?:(?:public|private|protected|internal|static|virtual|override|abstract|async|sealed|extern|unsafe|new|partial)\s+)*[A-Za-z_][\w<>\[\],.?]*\s+([A-Za-z_]\w*)\s*(?:<[^>()]*>)?\s*\([^;]*\)\s*(?:where[^{=;]*)?(?:\{|=>)/, kind: 'method', multiline: true },
  ],
  rb: [
    { regex: /^\s*(?:(?:private|protected|public|module_function)\s+)?def\s+(?:self\.)?([A-Za-z_]\w*)/, kind: 'function' },
    { regex: /^\s*class\s+(?:\w+::)*([A-Z]\w*)/, kind: 'class' },
    { regex: /^\s*module\s+(?:\w+::)*([A-Z]\w*)/, kind: 'type' },
    { regex: /^\s*([A-Z][A-Z0-9_]*)\s*=(?![=~>])/, kind: 'variable' },
  ],
  php: [
    { regex: new RegExp(String.raw`^\s*${PHP_MODIFIERS}function\s+&?([\w]+)`), kind: 'function' },
    { regex: new RegExp(String.raw`^\s*${PHP_MODIFIERS}class\s+([\w]+)`), kind: 'class' },
    { regex: /^\s*(?:interface|trait)\s+([\w]+)/, kind: 'interface' },
    { regex: /^\s*enum\s+([\w]+)/, kind: 'type' },
    { regex: new RegExp(String.raw`^\s*${PHP_MODIFIERS}const\s+(?:[\w?|]+\s+)?([\w]+)\s*=`), kind: 'variable' },
  ],
  kt: [
    { regex: new RegExp(String.raw`^\s*${KOTLIN_MODIFIERS}fun\s+(?:<[^>]*>\s*)?(?:[\w<>?,. ]+\.)?([\w]+)\s*\(`), kind: 'function' },
    { regex: new RegExp(String.raw`^\s*${KOTLIN_MODIFIERS}(?:class|object)\s+([\w]+)`), kind: 'class' },
    { regex: new RegExp(String.raw`^\s*${KOTLIN_MODIFIERS}(?:fun\s+)?interface\s+([\w]+)`), kind: 'interface' },
    { regex: new RegExp(String.raw`^\s*${KOTLIN_MODIFIERS}typealias\s+([\w]+)`), kind: 'type' },
    { regex: new RegExp(String.raw`^(?=\S)${KOTLIN_MODIFIERS}va[lr]\s+([\w]+)`), kind: 'variable' },
  ],
  swift: [
    { regex: new RegExp(String.raw`^\s*${SWIFT_MODIFIERS}func\s+([\w]+)`), kind: 'function' },
    { regex: new RegExp(String.raw`^\s*${SWIFT_MODIFIERS}(?:class|struct|actor)\s+([\w]+)`), kind: 'class' },
    { regex: new RegExp(String.raw`^\s*${SWIFT_MODIFIERS}protocol\s+([\w]+)`), kind: 'interface' },
    { regex: new RegExp(String.raw`^\s*${SWIFT_MODIFIERS}(?:enum|typealias)\s+([\w]+)`), kind: 'type' },
    { regex: new RegExp(String.raw`^(?=\S)${SWIFT_MODIFIERS}(?:let|var)\s+([\w]+)`), kind: 'variable' },
  ],
  sh: [
    { regex: /^\s*function\s+([\w:.-]+)/, kind: 'function' },
    { regex: /^\s*([\w:.-]+)\s*\(\s*\)/, kind: 'function' },
    { regex: /^(?:(?:export|readonly)\s+)?([A-Za-z_]\w*)=/, kind: 'variable' },
  ],
};

// Extensions that share another language's rules (JS module variants and Vue scripts read as JS/TS; .h as C; .hpp and .cc as C++).
const RULE_SET: Record<string, string> = { tsx: 'ts', js: 'ts', jsx: 'ts', mjs: 'ts', cjs: 'ts', mts: 'ts', cts: 'ts', vue: 'ts', h: 'c', hpp: 'cpp', cc: 'cpp', kts: 'kt', bash: 'sh', zsh: 'sh' };

const HEADER_MAX_LINES = 20;
// In these languages a line break can end a declaration; in the others only its body or a `;` does.
const LINE_BREAK_ENDS = new Set(['typescript', 'javascript', 'vue', 'go', 'kotlin', 'swift', 'shell']);

function continuesOnNextLine(code: string[], index: number): boolean {
  if (!code[index]!.trim() || /(?:[,=(:|&<+.-]|=>|\b(?:extends|implements|where|throws))\s*$/.test(code[index]!)) return true;
  let next = index + 1;
  while (next < code.length && next < index + HEADER_MAX_LINES && !code[next]!.trim()) next++;
  return /^\s*(?:[{:=|&?.,+]|->|(?:extends|implements|where|throws|with)\b)/.test(code[next] ?? '');
}

/**
 * Where the declaration that starts at line index `start` ends its header: at the `{` that opens its body (`open`), or without a body.
 * Braces inside parentheses, and braces of a type annotation (`): { a: string } {`), do not open a body.
 */
function headerEnd(code: string[], start: number, language: string, maxLines: number): { line: number; column: number; open: boolean } | undefined {
  const last = Math.min(code.length, start + maxLines), goFunction = language === 'go' && /^\s*func\b/.test(code[start]!);
  let depth = 0, previous = '';
  for (let line = start; line < last; line++) {
    const text = code[line]!;
    for (let column = 0; column < text.length; column++) {
      const char = text[column]!;
      if (char === '(' || char === '[') depth++;
      else if (char === '{') {
        if (!depth && !':|&<'.includes(previous || '{') && !(goFunction && /\b(?:interface|struct)\s*$/.test(text.slice(0, column)))) return { line, column, open: true };
        depth++;
      } else if (char === ')' || char === ']' || char === '}') {
        if (!depth) return { line: Math.max(start, line - 1), column, open: false }; // closes the block around the declaration
        depth--;
      } else if (char === ';' && !depth) return { line, column, open: false };
      if (char.trim()) previous = char;
    }
    if (!depth && LINE_BREAK_ENDS.has(language) && !continuesOnNextLine(code, line)) return { line, column: text.length, open: false };
  }
  return undefined;
}

const indentOf = (line: string): number => /^\s*/.exec(line)![0].length;

/**
 * The last line (1-based) of the declaration at line index `start`. `code` is `lines` with strings and comments blanked.
 * `budget` is shared by the whole file: unbalanced brackets send every scan to the end of the file, which would be quadratic.
 */
function endLine(lines: string[], code: string[], start: number, language: string, budget: { lines: number }): number {
  const indent = indentOf(lines[start]!);
  if (language === 'python') {
    let end = start, depth = 0;
    for (let i = start; i < lines.length && budget.lines-- > 0; i++) {
      const insideString = !code[i]!.trim() && !lines[i]!.trim().startsWith('#');
      if (i > start && !depth && lines[i]!.trim() && !insideString && indentOf(lines[i]!) <= indent) break;
      for (const char of code[i]!) { if ('([{'.includes(char)) depth++; else if (depth && ')]}'.includes(char)) depth--; }
      if (lines[i]!.trim()) end = i;
    }
    return end + 1;
  }
  if (language === 'ruby') {
    if (!/^\s*(?:(?:private|protected|public|module_function)\s+)?(?:def|class|module)\b/.test(code[start]!) || /\bend\s*$/.test(code[start]!)) return start + 1;
    for (let i = start + 1; i < code.length && budget.lines-- > 0; i++) {
      if (code[i]!.trim() && indentOf(code[i]!) <= indent) return /^\s*end\b/.test(code[i]!) ? i + 1 : start + 1;
    }
    return start + 1;
  }
  if ((language === 'c' || language === 'cpp') && /^\s*#/.test(lines[start]!)) { // a C macro runs until a line without a trailing backslash
    let end = start;
    while (end < lines.length - 1 && /\\\s*$/.test(lines[end]!)) end++;
    return end + 1;
  }
  const header = headerEnd(code, start, language, Math.max(0, budget.lines));
  budget.lines -= (header?.line ?? lines.length) - start;
  if (!header) return start + 1;
  if (!header.open) return header.line + 1;
  let depth = 0;
  for (let i = header.line; i < code.length && budget.lines-- > 0; i++) {
    for (const char of i === header.line ? code[i]!.slice(header.column) : code[i]!) {
      if (char === '{') depth++;
      else if (char === '}' && --depth === 0) return i + 1;
    }
  }
  return start + 1;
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
  rb: 'ruby', php: 'php', kt: 'kotlin', kts: 'kotlin', swift: 'swift', vue: 'vue', sh: 'shell', bash: 'shell', zsh: 'shell',
  json: 'json', md: 'markdown', sql: 'sql',
};

/** Languages with symbol rules, and so with reference sites. */
export const CODE_LANGUAGES = [...new Set(Object.values(LANGUAGE_BY_EXTENSION))].filter((language) => !['json', 'markdown', 'sql'].includes(language));

export function detectLanguage(path: string): string | undefined {
  return languageOf(path);
}

const KEYWORDS = new Set(['if', 'else', 'catch', 'for', 'while', 'switch', 'case', 'do', 'try', 'return', 'throw', 'new', 'delete', 'typeof', 'instanceof', 'in', 'of', 'await', 'yield', 'with', 'super', 'function', 'extends', 'implements']);

export function extractSymbols(source: string, pathOrLanguage: string): CodeSymbol[] {
  const extension = pathOrLanguage.includes('.') ? pathOrLanguage.split('.').at(-1)!.toLowerCase() : pathOrLanguage.toLowerCase();
  const patterns = rules[RULE_SET[extension] ?? extension];
  if (!patterns) return [];
  const language = LANGUAGE_BY_EXTENSION[extension] ?? extension;
  const lines = source.split(/\r?\n/);
  let state: ReferenceMaskState = { blockComment: false, stringDelimiter: '' };
  const code = lines.map((line) => maskCommentsAndStrings(line, state, (next) => { state = next; }, language));
  const found: CodeSymbol[] = [], budget = { lines: 20 * lines.length + 1000 };
  for (let index = 0; index < lines.length; index++) {
    if (!code[index]!.trim()) continue; // blank, or wholly inside a comment or string
    let header: string | undefined;
    for (const rule of patterns) {
      const text = rule.multiline ? header ??= lines.slice(index, (headerEnd(code, index, language, HEADER_MAX_LINES)?.line ?? index + HEADER_MAX_LINES - 1) + 1).map((line) => line.trim()).join(' ') : lines[index]!;
      const match = text.match(rule.regex), name = match?.[1] ?? match?.[2];
      if (name && !KEYWORDS.has(name)) { found.push({ name, kind: rule.kind, startLine: index + 1, endLine: endLine(lines, code, index, language, budget) }); break; }
    }
  }
  return found;
}
