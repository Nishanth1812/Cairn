# `cairn context stats --json`

Shape returned by `getStats` (in `src/cairn/telemetry/stats.ts`), printed as JSON when `--json` is passed (and included in the `data` field of the `stats` command result). Counts come from the `tool_calls` table, written by real calls only: `search` and `context` when the CLI runs, native sweeps from the optional PreToolUse hook in an indexed repo, and `hook_prompt` when the prompt hook injects locations.

Top-level fields:

- `adoption` — `{ percent, weftCalls, nativeCalls, nativeCallsObserved }`
  - `percent` — share of observed code lookups that went through Cairn Context: `weftCalls / (weftCalls + nativeCalls)`, rounded; `null` when native sweep counts are unavailable or there were no lookups
  - `weftCalls` — `search` and `context` calls
  - `nativeCalls` — observed sweeps: `Grep`, `Glob`, shell searches (grep, rg, find, Select-String) in Bash or PowerShell, and whole-file reads of large files. These counts require the opt-in `setup --tool-hints` PreToolUse hook; without it the value is `null` and `percent` is `null` when no native sweeps were observed. Ranged `Read`s are the intended follow-up to a search and are not counted.
  - `nativeCallsObserved` — whether any native sweep events were recorded. Native sweeps are observed only when the opt-in `--tool-hints` hook is installed, so adoption can be incomplete without it.
- `toolTokens` — `{ calls, returned }` for `search` and `context`; `returned` is the estimated tokens of what the caller receives: the text the CLI prints (`formatSearch` / `formatContext`), or the JSON payload under `--json`
- `promptHook` — `{ injections, returned }` for `hook_prompt`
- `quality` — whether Cairn Context answered, from rows already written
  - `followThroughPercent` — of the lookups that returned files (in a known session), the share followed by a `Read` of one of those files before the session's next lookup; `null` until lookups with recorded paths exist. Higher is better. The returned and read paths are stored in `tool_calls.paths`.
  - `fallbackPercent` — share of `search`/`context` calls (in a known session) after which the same session ran a sweep before its next Cairn Context lookup; `null` when there were none. Lower is better.
  - `feedback` — `{ miss, bad_output, error }` counts from `cairn context feedback`
- `observability` — says whether each number was measured, so a `0` can be told apart from "nothing was recorded". Read it before trusting `quality.fallbackPercent` or `adoption`.
  - `lookups` — `observed` when `search` or `context` calls exist in the window, otherwise `none`
  - `nativeSweeps` — `observed` when native sweep rows exist; `not-observed` when the PreToolUse hook (`setup --tool-hints`) has recorded none. Without sweep rows, `adoption.percent` is `null` and `fallbackPercent` cannot be measured.
  - `fallbackPercent` — `measured` when sweep rows exist and some lookup was in a known session; otherwise `not-measured`, and the numeric `quality.fallbackPercent` (which is then `0`) means no data, not that agents never fell back
  - `followThroughPercent` — `measured` when some lookup returned files and the PreToolUse hook (`setup --tool-hints`) has recorded reads; otherwise `not-measured`, and the numeric `quality.followThroughPercent` means no data
- `byRepo` — up to ten `{ repo, lookups, returned }` rows, most-used first, for `search` and `context`

`cairn context feedback list [--since 7d] [--limit N] [--all]` prints open reports, newest first, then misses nobody had to report: lookups that returned nothing and searches run by hand right after a lookup (the latter needs the `--tool-hints` hook). `feedback replay <id>` shows what that query returns now, and `feedback resolve <id>...` closes reports; `--all` includes closed ones.

Window: `--since` accepts a duration such as `1d`, `7d` or `30d`. Omitting it applies no time filter.
