# Changelog

## Unreleased

- **Security:** `secretScanner` now matches hyphenated `sk-ant-`/`sk-proj-`, `npm_`, `ya29.`, and `SG.` tokens without redacting ordinary code expressions (`const token = getToken()`), fixes quadratic connection-string scanning, redacts object keys and preserves `Date` values in `redactDeep`, and excludes `.npmrc`, `.yarnrc.yml`, `.netrc`, `.pypirc`, `.git-credentials`, `.pgpass`, `.htpasswd`, `*.tfvars`, `*.tfstate`, `secrets.*`, `credentials.json`, `.aws/credentials`, `.docker/config.json`, and `.config/gcloud/**`.
- **Indexing & Search:** skipped binary/oversize/unreadable files are cached so they no longer block incremental `patchSmall` updates; transient stat/read errors preserve rows; shared 2 MB size cap and bounded concurrency apply to both walk and patch; wrapped multiline signatures, TS `enum`, Rust `const`/`static`, Python module vars, C `#define`, C# rules, and `.mjs`/`.cjs`/`.mts`/`.cts` files are supported; case-insensitive definition lookup with deterministic ordering; bounded packer with per-file window cap, strict budget enforcement on item 0, and calibrated code token estimation; lockfiles/CSVs/notebooks/large generated JSON excluded by default; atomic index/background lock cleanup; template `${...}`, multi-line imports, Python `from ... import`, CJS `require`, and `export * as ns` reference detection; locality-ranked reference edges; non-ASCII exact search and streaming regex timeout guard; stopwords/all-terms baseline in `bench/retrieval.ts`.
- **Hooks, Storage & Reliability:** unified `getUserPaths` resolver (adding macOS layout and `WEFT_STATE_DIR` parity for CLI and hooks); short hook busy timeout + early exit before DB open on non-sweep commands; bounded `hooks.log` with error/timeout logging; `workspaceHint` passes `spawnIndex: false` and bounds walks; home-subdirectory repos auto-onboard while protecting `$HOME` itself; race-safe first-run migrations and non-fatal checksum warnings on already-applied migrations; UTF-8 BOM tolerance and corrupt-config backup protection; daily throttled `runMaintenance` pruning wired into `clean`; `stats` `observability` metadata + indexed session joins; missing-repo protection in `portfolio`; fixed `doctor` hook advice.
- **Optimize:** linear-time streaming readers for Claude and Codex rollouts; uniform redaction across all OpenCode fields; per-session v1/v2 schema detection in mixed DBs; JSON1-projected large-output queries and temp snapshot cleanup on exit/startup; accurate ranged-read version tracking, shell-search counting (`rg`/`grep`/`Select-String`), and image result sizing; provider-reported usage totals in reports; shared project matching in `sessions` and `audit`; opt-in `--with-cairn-telemetry` for Claude Code audits.
- **Verify & DevPulse Migration:** Windows verbatim `cmd` quoting and before/after `changedFiles` union in `verification/runner.ts`; expanded test-file suggestions and extensionless fix in `suggest.ts`; `cairn context verify` routing and quoted argv handling; table-aware TOML parser, same-run name deduplication, redacted `saveCheckpoint` imports, and 16 KB truncation tracking in `devpulse/migrator.ts`.
- `search` accepts `--refs` in both forms: `cairn context search --refs <symbol>` (the documented form) and `cairn context search "<symbol>" --refs`, the form already in many installed CLAUDE.md and AGENTS.md files. The managed instruction text now documents `--refs <symbol>`; run `cairn context instructions sync` to refresh an installed copy.
- The tracked-file limit (`maxTrackedFiles`) applies to every search path before indexing. An over-limit repository fails at once with the reason and the config file to raise, instead of starting a background index and waiting ten seconds.
- `onboard --harness` is parsed and honoured: `claude-code` writes CLAUDE.md, `codex` and `opencode` write AGENTS.md, and only the selected files are touched. Without the flag both files are written, as before.
- `repos register` and `onboard` suffix a clashing folder name (`api-2`), matching auto-onboarding. An explicit `--name` that is taken still fails.
- Repository names match exactly first; a case-only match is used only when it is the sole candidate. A trailing word that names a repository is part of the query when run inside a registered checkout, and otherwise selects that repository with a one-line note.
- `search --regex` refuses patterns that repeat a quantified group, such as `(a+)+`, before scanning, and reports invalid patterns before any indexing.
- `--version` reads the version from package.json at runtime instead of a constant.
- `instructions sync` exits 0 when it writes files; `check` and `sync --dry-run` still exit 4 while files differ.
- The Windows dist swap (`postbuild`) retries locked renames, keeps the previous build if the swap cannot finish, and reports what to do; it lives in `tools/swap-dist.mjs`.
- Removed an unused `waymark-compat` shim and stale comments about a blocking sweep gate that no longer exists.
- Regex search (`search --regex`), `--exact`, `--kind`, and `--path` narrowing for lookups; identifier search matches words inside camelCase names and word stems.
- Feedback loop: `feedback` files a verified miss, bad output, or error against a lookup this session ran; `feedback list`, `replay`, and `resolve` review it.
- Hook timeout fixes, and repository name clash handling for folders that share a name.

## 0.2.0

- Optimize (`cairn optimize`): a read-only, consent-gated audit of assistant session data for Claude Code, Codex, and OpenCode, with `--host` selection, session discovery and exact session targeting, per-project rollups, live OpenCode snapshots read consistently, and `compare` for two audit reports.
- Windows: repository lookup canonicalizes short-path working directories (for example `RUNNER~1`), so registered repos are found from any cwd spelling.
- Search and indexing overhaul: incremental updates, ignore-aware walking, and query parsing; the command is `cairn context` (formerly the Waymark command).
- The Optimize guide ships with the CLI (`docs/optimize.md`).
- Agent instruction text and the Claude Code and Codex managed blocks were revised.
- Dependency bumps: eslint 10.14, @types/better-sqlite3 9.6.


## 0.1.0

- Uninstall preserves user instruction text surrounding Cairn's managed blocks.
- Indexed `search --refs` sites; 15-run warm median/p95 ms on pinned clones (8975eb9→current): Playwright 7,348/8,653→254/328, Django 1,541/1,829→350/410. 40 interleaved Playwright `context` runs (31fd5bb→current): 332/473→337/435. All 16 compared reference output hashes matched.
- Warm lookup benchmark (15 runs, median/p95 ms; base 31fd5bb → current): Playwright search 433/893→409/613, context 369/503→421/627, --refs 5,275/5,913→3,823/4,853; Django search 505/841→404/431, context 560/991→375/455, --refs 2,286/2,683→1,908/3,260. Reference results were identical; retrieval hit@1/3/5 remained 70.15/89.55/95.52.
- The default context budget is 1,000 tokens; hit@1/3/5 stayed at 70.15/89.55/95.52 on the clean retrieval corpus. Context combines adjacent excerpts from the same file, and text search skips comment-only matches and blank rows. Hooks skip prompts without a named code entity, and SessionStart leaves indexing to lookups.
- Claude Code setup now installs only the managed instruction block by default; `--hooks` opts into lifecycle hooks, and `--tool-hints` also installs the PreToolUse hint. Re-running setup without either flag removes Cairn hooks and preserves other tools' hooks. Stats mark unobserved native sweeps as unavailable.
- Context now leads with a matching symbol definition and caller locations before supporting snippets; JSON exposes the same answer fields.
- Claude Code PreToolUse hooks are advisory-only: they never deny tool calls, and at most two optional hints are shown per session for broad searches in indexed repos. Feedback is optional and unlocks nothing.
- Concurrent first-use registration and index refreshes now share one writer; SQLite constraint errors are no longer reported as disk-full failures.
- Lookups refresh file changes before answering, wait a bounded time for an active index writer, and label last-generation results if that wait expires.
- FTS search no longer stores per-chunk copies of search text and symbol names; indexing estimates free space, reports storage failures clearly, and rolls back failed generations.
- `search --refs <symbol>` lists individual import, re-export, call, and module-level sites grouped by file and enclosing symbol; capped lookup modes report omitted result counts. Reference matching uses identifier spelling, so same-name collisions can add results.

- FTS gives file paths and symbol names their own weighted fields; migration v9 rebuilds the index while preserving existing chunks. Oversized symbol chunks split at blank lines or statement boundaries, and reference edges back `search --refs <symbol>` plus a small ranking boost for popular definitions.
- Retrieval benchmark reports hit@1/3/5, packed-token mean/max, index time and DB size for 67 Cairn tuning queries and 10 held-out public `p-limit` queries, excluding its own golden file from retrieval. Cairn improved from 64.2%/85.1%/91.0% to 71.6%/89.6%/95.5%; mean/max packed tokens fell from 604/1,513 to 527/1,194. The public suite moved from 30%/100%/100% to 40%/100%/100%; mean/max tokens fell from 386/918 to 363/538. Forced indexing median rose from 622 ms to 1,146 ms; fresh single-repo DB size fell from 2.92 MB to 209 KB.
- Structural class and function definition queries now return matching symbols, and exact-match excerpts keep the match visible on long lines.
- Search finds words inside camelCase names (`invoice` finds `computeInvoiceTotal`) and matches word stems (`indexing` finds `index`). Existing repos re-index once, automatically. Benchmark 17 to 19 of 25.
- `search --json` returns the matched line instead of the whole chunk (about 6x smaller: on 40 real queries, the same build comparison went from 8,881 to 1,424 tokens on average; the printed text form stayed at about 620-640), and stats count the tokens a caller really received, including under `--json`.
- Result labels name the symbol the query is about, not the first symbol the chunk mentions. A search where no hit holds every word now says so and points at `--exact` and `--kind`.
- `context` shows a window around the match when a hit is bigger than the budget (one long function used to be dropped, so the answer could come back empty). A rebuild no longer leaves `dist` missing while hooks run.
- Every lookup mode (`search`, `--exact`, `--kind`, `context`) stops at `--budget` tokens (default 1500) and says how many results were left out, so a broad query can no longer return tens of thousands of tokens.
- README rewritten for first-time users; added CONTRIBUTING and SECURITY.
- Package renamed to `@nishanth1812/cairn` (the unscoped `cairn` name is taken on npm); the command is still `cairn`.

- Waymark: local code index, ranked `search`/`context`, exact and by-kind lookups, task checkpoints, hooks for Claude Code, instructions for Codex and OpenCode, `stats`, `feedback`, `doctor`, retrieval benchmark.
