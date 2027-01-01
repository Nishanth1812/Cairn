<p align="center">
  <img src="docs/brand/banner.png" width="100%" alt="Cairn: ask where it is, get the lines, not the files.">
</p>

# Cairn

[Website](https://nishanth1812.github.io/Cairn/) &middot; [Brand guide](docs/brand/README.md)

Cairn is a toolbox for working with AI coding agents. Its first tool, **Cairn Context**, is a local code index
that answers "where is X handled?" in a few hundred tokens, so the agent stops grepping and reading whole files.

- **Ranked lookups.** `cairn context "where is auth handled"` returns ranked, line-ranged snippets and definitions, not a pile of files, packed to a token budget (typically a few hundred to ~1k tokens).
- **Measured, not promised.** In controlled A/Bs with a small model on Playwright and Django, agents using Cairn were not faster (about +2 to +7 s per task) and not clearly cheaper. See [docs/context/ab-results.md](docs/context/ab-results.md). Try it on your own repo and check `cairn context stats`.
- **Local only.** Everything runs on your machine in a SQLite database. Nothing is uploaded, and the code makes no network calls. Cairn excludes common sensitive paths and redacts recognised secrets, but detection is not exhaustive; avoid indexing repositories containing secrets you cannot safely store locally.
- **Honest numbers.** `cairn context stats` reports only what it observed (adoption, follow-through, fallbacks), not estimated savings. See [docs/context/evaluating.md](docs/context/evaluating.md).

## Install

Needs Node 24 or newer.

```sh
git clone https://github.com/Nishanth1812/Cairn.git
cd Cairn && npm ci && npm run build && npm link   # puts `cairn` on your PATH
cairn context init                                # create config and state directories
cairn context setup                               # managed instructions for Claude Code, Codex, OpenCode
                                                  #   (--dry-run to preview, --harness claude-code,codex to pick)
                                                  #   pass --hooks to opt into Claude Code lifecycle hooks
cairn doctor                                      # verify Node, DB integrity/size, PATH, setup, and hook log
```

`cairn doctor` prints Node version, SQLite integrity and database size, registered repository count, PATH check, per-harness integration status, and any recent `hooks.log` entries. It exits non-zero if the database is damaged (exit 6) or required setup instructions are missing or conflicted (exit 4). Run `cairn <command> --help` for command-specific options.

Release tarballs are attached to each [GitHub release](https://github.com/Nishanth1812/Cairn/releases) (`npm i -g <tarball>`).

After upgrading, run `cairn context setup` to refresh managed instructions. If you previously enabled hooks, pass the same `--hooks` or `--tool-hints` option again to update them.

## Use

Run these from any git repo. The first lookup indexes it; later lookups refresh only what changed.
Normal lookups search the local index instead of rereading every file. To detect edits, each lookup still checks indexed file and directory metadata, so refresh time grows with repository size. Up to 200 changed files, for example after a branch switch, update the active index; more rebuild it. `cairn context index` follows the same rule; `--force` rebuilds from scratch. Automatic onboarding defaults to a limit of 20,000 tracked files.

```sh
cairn context "where is auth handled"      # ranked snippets packed to a token budget
cairn context search "retryRequest"                # ranked hits
cairn context search --exact "TODO(auth)"          # case-insensitive literal matches, file:line (not regex)
cairn context search --regex "retry|backoff" --path src # the same for a pattern, narrowed by path
cairn context search --kind function "*"           # definitions by kind
cairn context search --refs retryRequest           # functions and methods that use a symbol
cairn context search "billing" --repo myrepo       # target a registered repository
cairn context search "class definitions in backend" # matching class symbols in the backend path
cairn context verify -- npm test                   # run a check and record it (--timeout <seconds>, default 120)
cairn context task start "migrate billing"         # name a long task; checkpoints are saved automatically
cairn context health                               # stale branches, dirty files
cairn context stats --since 7d                     # is it helping?
```

Add `--json` for machine output. `cairn context --help` lists every command.
For a query that is also a command name, use `cairn context -- "doctor"`. To search for text that starts with a dash, put it after `--`: `cairn context search --exact -- --primary-color`.

All text files are searchable. Definitions, `--kind` and `--refs` work for TypeScript, JavaScript, Vue, Python, Go, Rust, Java, C, C++, C#, Ruby, PHP, Kotlin, Swift and shell. They are found by pattern, not by a compiler, so unusual formatting can be missed.

### Audit assistant sessions

`cairn optimize coverage` shows which local session fields Claude Code, Codex, and OpenCode expose. To read a host's session history, choose it explicitly and pass `--consent`, for example `cairn optimize audit --host codex --consent`. The audit is read-only and reports observed local usage; it does not infer subscription quota, cost, or task success. See the [Cairn Optimize privacy and coverage guide](docs/optimize.md) before auditing.

## How it works

1. **Index.** Files are chunked along symbol boundaries and split above 60 lines or about 600 tokens (a single line over 600 tokens stays intact). SQLite FTS5 scopes queries per repository and weights file paths and symbol names above body mentions. Ignored files (`.gitignore`, `.git/info/exclude`, `core.excludesFile`), default vendor/build dirs (`node_modules/`, `/dist/`, `/build/`), binaries, and sensitive paths (`.env*`, keys) are skipped.
2. **Rank.** BM25 plus boosts for exact symbol definitions, path matches, referenced definitions and intent notes; tests, docs and import-only chunks are demoted unless the query asks for them. Architecture, design and workflow queries can surface structured Markdown, including OKF documents, as ordinary searchable text; Context does not yet interpret OKF links or check their freshness. Class or function definition queries return matching symbols; route and page queries use file paths.
3. **Hooks.** Claude Code setup installs the managed instruction block only. Pass `--hooks` to `cairn context setup --harness claude-code --hooks` to install SessionStart, UserPromptSubmit, Stop and PreCompact hooks for session guidance, matched-location injection and checkpoints. Add `--tool-hints` to also install the per-tool PreToolUse hint; it implies `--hooks`. Hooks are advisory-only; tools stay available and feedback remains optional. Re-running setup without these flags removes Cairn hooks and preserves other tools' hooks.
4. **Verify.** `cairn context verify -- <command>` runs the command you supply with your user environment and attaches the redacted output tail to your active task checkpoint.

**State, backups, cleanup, and uninstall:** For backward compatibility with earlier releases, on-disk folders and database names keep the `weft` naming (`%LOCALAPPDATA%\weft\state\weft.db` on Windows, `$XDG_STATE_HOME/weft/weft.db` on Linux, `~/Library/Application Support/weft/state/weft.db` on macOS, overridable via `WEFT_STATE_DIR`). To back up Cairn state, copy that state directory while no index is running. Run `cairn context clean --scope all --yes` to prune stale index generations and old telemetry (recommended if `cairn doctor` reports a large database). `cairn context setup --uninstall` removes hooks and managed instruction blocks and turns automatic registration off (`autoOnboard: false`), while leaving the state directory intact.

## Develop

```sh
npm ci
npm run check    # lint, typecheck, build, tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities per [SECURITY.md](SECURITY.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Licence

GPL-3.0-only.
