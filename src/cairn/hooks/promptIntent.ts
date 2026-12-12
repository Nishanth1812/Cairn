// Shapes of a name a prompt can look up exactly: camelCase (getUser), PascalCase (UserService), an acronym followed by a word
// (HTMLParser), snake_case (load_config), a path with a slash (src/a.ts) and a file name with a real base (index.ts).
// Ordinary capitals do not count: "API", "OK", "iOS" and "e.g." are not names the index can answer.
const IDENTIFIER_SHAPES: RegExp[] = [
  /\b(?=[a-z][A-Za-z0-9]*[A-Z])[a-z][A-Za-z0-9]{3,}\b/,
  /\b(?=[A-Z][a-z0-9]+[A-Z])[A-Z][A-Za-z0-9]{3,}\b/,
  /\b[A-Z]{2,}[a-z][A-Za-z0-9]{2,}\b/,
  /\b[A-Za-z][A-Za-z0-9]+_[A-Za-z0-9_]+\b/,
  /\b[\w.-]+(?:\/[\w.-]+)+\.[A-Za-z][A-Za-z0-9]{0,4}\b/,
  /\b[\w-]{2,}\.[A-Za-z][A-Za-z0-9]{0,4}\b/,
];

export function hasPromptSearchIntent(prompt: string): boolean {
  return IDENTIFIER_SHAPES.some((shape) => shape.test(prompt));
}
