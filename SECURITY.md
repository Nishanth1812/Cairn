# Security

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting: **Security → Report a vulnerability** on the
[Cairn repository](https://github.com/Nishanth1812/Cairn/security/advisories/new). Expect an acknowledgement within a week.

## What Cairn touches

- It reads files in git repos you query and stores chunks in a local SQLite database. It makes no network calls.
- Common sensitive paths, including `.env*` and key files, are excluded. Recognised secret patterns are redacted before storage and output, but detection is not exhaustive. Avoid indexing repositories containing secrets that cannot safely be stored locally, and protect the state directory as you would your source code.
- `cairn context setup` edits `~/.claude/settings.json`, `CLAUDE.md` and `AGENTS.md` (managed blocks only). `cairn context setup --uninstall` removes those hooks and managed blocks and disables automatic registration (`autoOnboard: false`), while keeping the local state directory intact (delete it manually if you want to remove indexed data and telemetry). Use `--dry-run` to preview.
- `cairn context verify -- <command>` runs the user-supplied command directly with the user's own environment (Cairn's internal git runner stays hardened).

In scope: secret leakage into the index or output, hook/instruction edits that damage your config, path traversal, command injection. Only the latest release is supported.
