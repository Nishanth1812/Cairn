// Unit tests for src/cairn/indexer/symbols.ts and src/cairn/core/referenceSites.ts: declarations, where they end, and what counts as a reference.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadSource } from './sourceModule.mjs';

const { extractSymbols, detectLanguage } = await loadSource('indexer/symbols.ts');
const { referenceSites } = await loadSource('core/referenceSites.ts');

/** `name:kind:start-end` for every symbol. */
const found = (path, source) => extractSymbols(source, path).map(({ name, kind, startLine, endLine }) => `${name}:${kind}:${startLine}-${endLine}`);
const refs = (path, source, name) => {
  const symbols = extractSymbols(source, path);
  return referenceSites([{ startLine: 1, safeText: source }], symbols, detectLanguage(path), new Set([name])).map(({ line, referenceKind }) => `${line}:${referenceKind}`);
};
const code = (...lines) => lines.join('\n');

const declarations = [
  ['TypeScript class members', 'a.ts', code(
    'export default class Store<T> extends Base {', '  constructor(private readonly db: Db) {', '    super();', '  }', '  public async load(id: string): Promise<T | undefined> {', '    return id;', '  }',
    '  private static get size(): number { return 1; }', '  #hidden<K extends string>(key: K): { a: string } {', '    return { a: key };', '  }', '  private onClick = async (event: Event): Promise<void> => {', '    event;', '  };', '  abstract later(): void;', '}',
  ), ['Store:class:1-16', 'constructor:method:2-4', 'load:method:5-7', 'size:method:8-8', 'hidden:method:9-11', 'onClick:method:12-14']],
  ['TypeScript functions', 'a.tsx', code(
    'export const pick = <T,>(items: T[], at = (() => 0)()): T | undefined => {', '  return items[at];', '};', 'export const Card = ({', '  title,', '}: Props) => (', '  <p>{title}</p>', ');', 'export default async function main(): Promise<void> {', '}',
    'const handler: (a: string) => void = (a) => { a; };', 'const names = (list).map((item) => item.name);', 'export function* walk() {', '}',
  ), ['pick:function:1-3', 'Card:function:4-8', 'main:function:9-10', 'handler:function:11-11', 'names:variable:12-12', 'walk:function:13-14']],
  ['calls are not methods', 'a.test.js', code("describe('x', function () {", "  it('y', () => {", '    if (a(b)) {', '    }', '  });', '});'), []],
  ['declarations inside comments and templates are not symbols', 'a.js', code('/*', 'function old() {}', '*/', 'const text = `', 'function fake() {}', '`;', 'function real() {}'), ['text:variable:4-6', 'real:function:7-7']],
  ['braces in strings, comments, URLs and regexes do not end a body', 'a.js', code(
    'function one() {', "  const url = 'http://x/{'; // }", '  const re = /[}`"]/;', '  return `}${ { a: 1 }.a }}`; /* } */', '}', 'function two() {', '}',
  ), ['one:function:1-5', 'two:function:6-7']],
  ['semicolon-free constants end at their own line', 'a.js', code("const first = 'a'", 'const list = [', '  1,', ']', 'function next() {', '}'), ['first:variable:1-1', 'list:variable:2-4', 'next:function:5-6']],
  ['Vue script', 'a.vue', code('<template><p>It\'s {{ total }}</p></template>', '<script setup lang="ts">', 'function addUp(a: number): number {', '  return a;', '}', '</script>'), ['addUp:function:3-5']],
  ['Python', 'a.py', code('def wrapped(', '    a,', '):', '    """', 'text at column 0', '    """', '    return a // 2  # note', '', 'class Box:', '    def open(self): pass', 'LIMIT = 3'), ['wrapped:function:1-7', 'Box:class:9-10', 'open:function:10-10', 'LIMIT:variable:11-11']],
  ['Go', 'a.go', code('type ID string', 'type Handler func(w Writer)', 'type Store struct {', '\tname string', '}', 'func (s *Store) Get(id ID) interface{} {', '\treturn s.name', '}', 'var limit = 5', 'func main() {', '}'),
    ['ID:type:1-1', 'Handler:type:2-2', 'Store:type:3-5', 'Get:function:6-8', 'limit:variable:9-9', 'main:function:10-11']],
  ['Rust', 'a.rs', code("pub(crate) unsafe fn raw<'a>(text: &'a str) -> char {", "    let brace = '{';", '    brace', '}', 'pub const fn size() -> usize { 1 }', 'pub(super) struct Row {', '    id: u8,', '}', 'extern "C" fn hook() {}', 'macro_rules! say {', '    () => {};', '}'),
    ['raw:function:1-4', 'size:function:5-5', 'Row:class:6-8', 'hook:function:9-9', 'say:function:10-12']],
  ['Java', 'A.java', code('public record Point(int x, int y) {', '}', 'public enum Color {', '  RED;', '}', 'public sealed interface Shape permits Point {', '  default int area(int a)', '      throws IOException {', '    return a;', '  }', '}'),
    ['Point:class:1-2', 'Color:type:3-5', 'Shape:interface:6-11', 'area:method:7-10']],
  ['C and C++', 'a.cpp', code('#define MAX(a, b) \\', '  ((a) > (b))', '', 'char *name(int a) {', '  return 0;', '}', 'Box::Box(int a) : size_(a) {', '}', 'int Box::size() const {', '  return size_;', '}', 'enum class Mode { On };'),
    ['MAX:function:1-2', 'name:function:4-6', 'Box:function:7-8', 'size:function:9-11', 'Mode:type:12-12']],
  ['C#', 'A.cs', code('public class Service {', '  public string Run(string url = "http://x")', '  {', '    return url;', '  }', '}'), ['Service:class:1-6', 'Run:method:2-5']],
  ['Ruby', 'a.rb', code('module Billing', '  class Invoice < Base', '    TAX = 2', '    def self.total(items)', '      items.each do |item|', '      end', '    end', '', '    private def paid?; true; end', '  end', 'end'),
    ['Billing:type:1-11', 'Invoice:class:2-10', 'TAX:variable:3-3', 'total:function:4-7', 'paid:function:9-9']],
  ['PHP', 'a.php', code('<?php', '#[Route("/")]', 'final class Cart {', '  private const int LIMIT = 3;', '  public static function add(string $id): void', '  {', "    # it's }", '  }', '}', 'trait Logs {', '}', 'enum Suit: string {', '}', 'function helper() {', '}'),
    ['Cart:class:3-9', 'LIMIT:variable:4-4', 'add:function:5-8', 'Logs:interface:10-11', 'Suit:type:12-13', 'helper:function:14-15']],
  ['Kotlin', 'A.kt', code('data class User(val id: Int)', 'interface Repo {', '  suspend fun find(id: Int): User?', '}', 'fun <T> List<T>.second(): T = this[1]', '@Test fun works() {', '}', 'object Clock', 'const val LIMIT = 3', 'typealias Id = Int'),
    ['User:class:1-1', 'Repo:interface:2-4', 'find:function:3-3', 'second:function:5-5', 'works:function:6-7', 'Clock:class:8-8', 'LIMIT:variable:9-9', 'Id:type:10-10']],
  ['Swift', 'a.swift', code('public final class Player {', '  override func play(at time: Int) -> [String: Int] {', '    return [:]', '  }', '  class func make() {}', '}', 'protocol Playable {', '}', 'enum State { case on }', 'let limit = 3'),
    ['Player:class:1-6', 'play:function:2-4', 'make:function:5-5', 'Playable:interface:7-8', 'State:type:9-9', 'limit:variable:10-10']],
  ['shell', 'a.sh', code('#!/bin/bash', 'TARGET=prod', 'deploy() {', '  echo "${1#v}" # }', '}', 'function clean-up {', '  :', '}'), ['TARGET:variable:2-2', 'deploy:function:3-5', 'clean-up:function:6-8']],
];
for (const [label, path, source, expected] of declarations) test(`declarations: ${label}`, () => { assert.deepEqual(found(path, source), expected); });

const references = [
  ['a semicolon-free import does not turn later calls into imports', 'a.js', "import { go } from './go'\nimport './side'\ngo()\nfunction x() {\n  go()\n}", ['1:import', '3:module-level', '5:call']],
  ['a wrapped import stays an import until its bracket closes', 'a.ts', "import {\n  a,\n  go,\n} from './go'\ngo()", ['3:import', '5:module-level']],
  ['Python imports end at the line or the bracket', 'a.py', 'from lib import (\n    go,\n)\nimport os\ngo()', ['2:import', '5:module-level']],
  ['a Go import block ends at its bracket', 'a.go', 'import (\n\t"fmt"\n)\nfunc main() {\n\tgo2()\n}\nfunc go2() {\n}', ['5:call'], 'go2'],
  ['a dynamic import is a call', 'a.js', "function x() {\n  import('./a').then(go)\n}", ['2:call']],
  ['Python integer division is not a comment', 'a.py', 'print(total // go())', ['1:module-level']],
  ['a Rust lifetime does not hide the rest of the line', 'a.rs', "fn x(a: &'a str) { go(a) }", ['1:call']],
  ['a call in a shell substitution counts', 'a.sh', 'go() {\n  :\n}\necho "$(go)"', ['4:module-level']],
  ['recursion counts, the definition does not', 'a.py', 'def go():\n    go()', ['2:call']],
];
for (const [label, path, source, expected, name = 'go'] of references) test(`references: ${label}`, () => { assert.deepEqual(refs(path, source, name), expected); });

test('a declaration line is not a reference to itself in any language', () => {
  for (const [path, source] of [
    ['a.py', 'async def target(): pass'], ['a.go', 'func (s *S) target() {\n}'], ['a.go', 'type target struct {\n}'], ['a.rs', 'pub fn target() {}'], ['a.rs', 'struct target;'], ['a.rs', 'enum target {}'], ['a.rs', 'trait target {}'],
    ['A.java', 'class A {\n  public int target(int a) {\n  }\n}'], ['a.c', 'static int\ntarget(void)\n{\n}'], ['a.cs', 'class A {\n  void target() { }\n}'], ['a.ts', 'class A {\n  private target(): void {\n  }\n}'],
    ['a.rb', 'def target\nend'], ['a.php', 'function target() {}'], ['a.kt', 'fun target() {}'], ['a.swift', 'func target() {}'], ['a.sh', 'target() {\n}'], ['a.js', 'export const target = 1;'],
  ]) {
    assert.ok(extractSymbols(source, path).some((symbol) => symbol.name === 'target'), `${path}: ${source}`);
    assert.deepEqual(refs(path, source, 'target'), [], `${path}: ${source}`);
  }
});

test('files without symbol rules give no symbols', () => {
  assert.deepEqual(extractSymbols('function x() {}', 'notes.md'), []);
  assert.deepEqual(extractSymbols('', 'a.ts'), []);
});

test('a long file of unbalanced brackets is scanned in reasonable time', () => {
  const start = process.cpuUsage();
  extractSymbols('const a = foo(\n'.repeat(20_000), 'a.js');
  assert.ok(process.cpuUsage(start).user < 10_000_000);
});
