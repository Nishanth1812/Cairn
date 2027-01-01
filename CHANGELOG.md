# Changelog

## 0.4.0 (2027-01-01)

The first run after upgrading migrates the state database (schema v17) and indexes each repository once more.

### Performance
- A patch after an edit recomputes only the files the change can reach, instead of every file that mentions any name in a changed file. On a 2,407-file repository, the lookup after one edited file went from 20.9 s of CPU time to 0.9 s, and after five from 12.0 s to 1.0 s. The gain depends on the files: an edit to one that few others mention was already fast and gains little.
- `cairn context index` without `--force` patches a small change (up to 200 files) in place, as lookups already did, instead of rebuilding the generation. On the same repository, `index` after one edited file went from 42 s of CPU time to 1.1 s.
- Indexing ranks reference targets with keys computed once per candidate, in the same order. With the next two entries, a forced index of 604 files used 8-21% less CPU time.
- Token estimates for ASCII text are counted in a loop instead of a Unicode regex replace, with the same result.
- Building search text skips identifiers without a capital letter, which never split.
- Lookups check indexed files and folders for edits with synchronous calls, which cost less than routing each through promises. On a slow file system such as a network share this is slower: with 1 ms added to each call, `search --exact` over 2,407 files took 4 s instead of 1.6 s.
- `search --exact` narrows chunks with `LIKE` instead of lowering a copy of every chunk, and returns the same lines. On 2,407 files a search for one identifier went from 530 ms to 380 ms, including the faster file checks above.
- `search --regex` skips chunks that lack a literal every match must contain, when one can be proven. The same search as a pattern went from 520 ms to 250 ms.
- `context stats` counts fallbacks in one pass over the telemetry rows instead of a query that scanned sweeps for every lookup. At 100,000 rows `stats` went from 780 ms to 470 ms.

### Fixes
- A patched index now holds the same reference links and `--refs` sites as a full build. Patches used to drop links from unchanged files to common or short names such as `get`, and could keep stale rows.
- Reference links are found in whole words, as `--refs` sites are, so `10px` no longer links to a symbol named `px`.
- Task checkpoints (`checkpoint`, `task checkpoint`, Stop/PreCompact hooks) now preserve prior objective, findings, decisions, verification, and next action instead of blanking them.
- Repository walking now honours Git's full exclude stack (`.gitignore`, `.git/info/exclude`, `core.excludesFile`), skips symlinked repo ignore files, and skips `node_modules/`, `/dist/`, and `/build/` by default while respecting `.gitignore` negations.
- `onboard` and `instructions sync` refuse to write through symlinked `CLAUDE.md`/`AGENTS.md` files or symlinks leaving the repository.
- `--refs` and prompt-hook symbol lookups now match case-insensitively (matching ranked search), and prompt-hook `LIKE` queries escape `%`, `_`, and `\`.
- `task start` no longer steals a trailing repo name when run inside a Git checkout, and matches canonical paths on Windows.
- `maxTrackedFiles` now counts untracked non-ignored files as well as tracked files and applies on subsequent rebuilds.
- `verify` stores the unescaped original command text on Windows instead of `cmd.exe` caret-escaped text.
- `cairn doctor` runs a single bounded `quick_check(1)` with `busy_timeout`, prints progress for large databases, displays Node version, DB size, repo count, PATH, and `hooks.log` in human output, exits non-zero when required setup is missing, and requires `--yes` with `--repair`.
- CLI commands are split and lazy-loaded so `cairn context` / `search` avoid loading setup, doctor, health, bench, and migration modules; session-start hooks reuse one SQLite connection and share one remaining budget; hook stdin is capped at 1 MiB.
- Migration v17 adds repo-scoped FTS5 filtering, chunk-level delete/update FTS triggers, case-insensitive reference-site indexing, incremental `auto_vacuum` on new databases, set-based unchanged-file copy during rebuilds, and clean-tree fast-path refresh for large repos.
- Windows state, config, and temporary SQLite snapshot directories are created with owner-only ACLs (`icacls`), and `doctor` flags overly broad state directory ACLs.
- `cairn optimize` ignores symlinked Claude transcripts and isolates explicit `--home` runs from `CODEX_HOME`, `XDG_DATA_HOME`, and `OPENCODE_DB`.
- `bin/cairn.mjs` fails fast on Node older than 24, `cairn <command> --help` prints per-command help, migration warnings appear in `--json` `warnings`, and `CHANGELOG.md` + `SECURITY.md` ship in release tarballs.

## 0.3.1 (2026-12-25)

The first run after upgrading migrates the state database and indexes each repository once more.

### Security
- A `git.exe` inside a repository is no longer run on Windows.
- More secrets are redacted: hex private and encryption keys, names such as `SECRET_KEY`, `DB_PASS` and `passphrase`, and AWS session, Stripe test, webhook, Hugging Face, PyPI, Docker, Slack app, GitLab runner and age keys. More secret files are never indexed, such as `.envrc`, `.dev.vars`, `*.ppk`, `*.jks`, `*.kdbx`, `kubeconfig` and `appsettings.<name>.json`.
- Package versions, SSH remotes and paths are no longer masked as emails, and redaction keeps line numbers right.
- A slow `--regex` pattern is stopped after five seconds. An indexed file replaced by a symlink is dropped, not followed.
- Repository names, branches and paths are cleaned and shortened before they reach the agent's context. New state and config folders are private to the user.

### Search and indexing
- Switching branches or committing patches the index instead of rebuilding it, and a rebuild rewrites only its own repository's text.
- Definitions and references for Ruby, PHP, Kotlin, Swift, Vue and shell, and many forms missed before: typed and private methods, `export default class`, typed arrow functions, `pub(crate)`, Java records and enums, C++ methods.
- `--refs` no longer lists a definition as a use of itself, no longer labels calls after an import without a semicolon as imports, and finds callers of short names as soon as they are defined.
- `.gitignore` rules select the same files as git.
- `--exact` lists every match unless `--budget` is given; `--limit` no longer changes the ranking; an empty result says so.
- Words after `--` are text, not options. Inside a git checkout, a query word is never taken for a repository name.
- `clean --scope all` keeps lookups for the configured retention.

### Commands
- `verify` passes arguments with special characters unchanged, prints the output of a failing command, and accepts `--timeout <seconds>`.
- `feedback --session` accepts the session id with or without an agent suffix.
- Registered repositories in a folder are searched when automatic registration is off, and refusals say what to do.
- `cairn doctor` accepts `--json`, `--repair` and `--help`.
- Removed the options `--suite`, `--tasks`, `--repeat`, `--keep-data` and `--interactive`, which did nothing.
- A clean `npm ci` works without a compiler.

### Setup and hooks
- Symlinked `CLAUDE.md`, `AGENTS.md`, `settings.json` and `config.json` stay symlinks, and saved files keep their permissions.
- Damaged managed-block markers are refused with an explanation before anything changes; no text is deleted.
- The fix that `doctor` suggests for instructions no longer removes hooks. A `settings.json` with a byte-order mark works, and a broken one is reported.
- Installing and removing hooks leaves other entries alone, and hook commands work when Cairn's path contains `$`, a backtick or a quote.
- Hooks no longer lose their input on a busy machine, and a fresh checkpoint is not called stale after a file is staged and edited again.

### Stats and Optimize
- `stats` shows `n/a (needs --tool-hints)` instead of 0% when reads were not recorded.
- `optimize compare` uses full totals and shows unrecorded reasoning tokens as unavailable.
- `optimize audit --home` reads only the database under that home, and `coverage` honours `XDG_DATA_HOME` and `OPENCODE_DB`.
- Placeholder sessions, very long Codex lines, duplicate warnings and `.MD` notes are handled correctly.

## 0.3.0 (2026-12-12)

### Search, Indexing & Ranking
- **Symbol extraction & references:** multiline declaration scanning so wrapped signatures preserve full `endLine`; added TS `enum`, Rust `const`/`static`, Python module variables, C `#define`, C# rules (with `--refs` support), and `.mjs`/`.cjs`/`.mts`/`.cts` language mapping; template `${...}` interpolation, multi-line `import`, Python `from ... import`, CommonJS `require(...)`, and `export * as ns` re-export detection via a shared classifier.
- **Indexing reliability & hygiene:** cached skipped binary, >2 MB, and invalid-UTF-8 files so they no longer disable incremental `patchSmall` updates; preserved rows on transient `stat`/read errors; enforced a shared 2 MB cap and bounded concurrency in both walk and patch; excluded lockfiles, CSV/TSV dumps, notebooks, minified bundles/maps, and >256 KB generated JSON by default; atomic `wx` index/background lock creation and cleanup; locality-ranked reference edges and bounded common-name fan-out.
- **Lookup, packing & benchmark:** case-insensitive deterministic definition lookup; per-file window cap (2), calibrated code token estimation, and strict budget clipping even on item 0; non-ASCII case-insensitive `--exact` search and streaming `.iterate()` regex timeout guard; stopword-stripped all-terms baseline and CLI-aligned chunk packing in `cairn context bench retrieval`; `search` accepts both `--refs <symbol>` and `"<symbol>" --refs`.
- **Feedback & pre-0.3.0 search additions:** regex search (`search --regex`), `--exact`, `--kind`, `--path`, camelCase/stem matching, and the `feedback` / `feedback list|replay|resolve` review loop.

### Security
- Matched hyphenated `sk-ant-`/`sk-proj-`, `npm_`, `ya29.`, and `SG.` tokens without redacting ordinary code expressions (`const token = getToken()`), eliminated quadratic connection-string scanning, and updated `redactDeep` to redact object keys and preserve `Date` values.
- Excluded `.npmrc`, `.yarnrc.yml`, `.netrc`/`_netrc`, `.pypirc`, `.git-credentials`, `.pgpass`, `.htpasswd`, `*.tfvars`, `*.tfstate`, `secrets.*`, `credentials.json`, `.aws/credentials`, `.docker/config.json`, and `.config/gcloud/**` while matching filename rules by basename only.

### Hooks, Storage, Telemetry & Health
- Unified `getUserPaths` resolver (adding macOS paths and `WEFT_STATE_DIR` parity for CLI and hooks), set `PRAGMA busy_timeout` before `PRAGMA journal_mode = WAL` to prevent first-open races, made migrations transaction-rechecked with non-fatal checksum warnings for already-applied migrations, and added UTF-8 BOM tolerance plus corrupt-config `.bad` backups.
- Bounded 250 ms hook busy timeouts, early return before opening SQLite on non-lookup commands, bounded `hooks.log` error/timeout logging, tightened prompt entity triggers, and priority-ordered session-start trimming.
- Added throttled daily `runMaintenance` (pruning old telemetry, capping checkpoint `changedFiles` at 200, removing excess `.corrupt-*` backups, stale `*.background.lock` files, orphan `sweep-gate/` files, and unregistered repo stamps), wired into `cairn context clean --scope all --yes`.
- Fixed auto-onboarding for repositories inside `$HOME` subdirectories (while protecting `$HOME` itself), stopped `SessionStart` workspace hints from spawning background indexers, guarded `portfolio` against missing repository paths, fixed `doctor` hook advice (`--hooks` / `--tool-hints`), and added `observability` metadata + subagent-aware session attribution in `stats`.

### Optimize
- Linear-time streaming readers for Claude Code transcripts and Codex rollouts, uniform redaction across all OpenCode fields, per-session v1/v2 schema selection in mixed databases, JSON1-projected large-output queries, and exit/SIGINT/SIGTERM temp snapshot cleanup with >1 h orphan sweeping.
- Accurate ranged-read version tracking, shell-search (`rg`/`grep`/`Select-String`) detection, image result sizing, provider-reported usage totals in reports, shared project selection across `sessions` and `audit`, and opt-in `--with-cairn-telemetry` for Claude Code audits.

### CLI, Verify, DevPulse Migration & Packaging
- Enforced `maxTrackedFiles` before indexing on all search paths, fixed and honoured `onboard --harness`, aligned `-2`/`-3` repo-name suffixing and exact-case-first matching, read `--version` from `package.json`, fixed `instructions sync` exit code, added `cairn context verify` routing and quoted argv handling, and moved Windows-safe `dist` swapping into `tools/swap-dist.mjs`.
- Fixed Windows verbatim `cmd` quoting, before/after `changedFiles` union, extensionless suggestions, `jest` flags, and multi-layout test discovery in `verification`; fixed table-aware TOML parsing, same-run name deduplication, redacted `saveCheckpoint` note imports, post-commit intent writes, and 16 KB truncation reporting in `migrate devpulse`.
- Removed unused `waymark-compat.mjs`, updated managed instruction blocks (`CLAUDE.md` / `AGENTS.md`), and updated dependencies (`better-sqlite3` 13.2.0, `eslint` 10.17.0, `rolldown` 1.5.0, `typescript-eslint` 8.75.0, `@types/node` 24.19.5) with 0 audit vulnerabilities.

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
