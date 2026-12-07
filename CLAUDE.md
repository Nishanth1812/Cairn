<!-- BEGIN WEFT MANAGED BLOCK -->
# Cairn Context Core Guidelines
- Before any search across files (recursive grep, rg, find, or the Grep and Glob tools), use Cairn: `cairn context "<question>"` returns ranked, token-budgeted code.
- For every match of a string or pattern, run `cairn context search "<term>" --exact` or `cairn context search "<a|b>" --regex`; add `--path <part>` to narrow. For a symbol's usages, run `cairn context search "<symbol>" --refs`.
- Grep/Read remain fine for files and line ranges you already know, and for git diff review.
- Answer from the Cairn result; read only missing lines from files with a narrow range.
- When a Cairn result is wrong or incomplete, report it: `cairn context feedback "<what was wrong>" --kind miss|bad_output|error --query "<the query you ran>"`.
- To audit assistant-session retrieval waste, run `cairn optimize audit --consent --project .`; review the report before making changes.
<!-- END WEFT MANAGED BLOCK -->
