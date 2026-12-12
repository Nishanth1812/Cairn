// Loads src/cairn/core/security/*.ts for unit tests: transpiles each file with the repo's TypeScript into an isolated scratch folder.
// Import specifiers stay `./x.js`, so the transpiled siblings resolve to each other with no bundler step.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const SOURCE = resolve('src/cairn/core/security');
const FILES = ['secretScanner', 'paths', 'pii', 'redactor'];

export async function loadSecurityModules() {
  const base = resolve('.test-tmp'); // inside the checkout, next to the other black-box tests' scratch folders
  mkdirSync(base, { recursive: true });
  const out = mkdtempSync(join(base, 'security-'));
  for (const name of FILES) {
    const { outputText } = ts.transpileModule(readFileSync(join(SOURCE, `${name}.ts`), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(out, `${name}.js`), outputText);
  }
  const modules = {};
  for (const name of FILES) modules[name] = await import(pathToFileURL(join(out, `${name}.js`)).href);
  modules.cleanup = () => rmSync(out, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
  return modules;
}
