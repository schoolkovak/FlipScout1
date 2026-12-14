---
name: flipscout-token-audit
description: Diagnose Claude's own context and token overhead in FlipScout sessions (plugins, hooks, skills, MCP tools, instructions) using real evidence.
disable-model-invocation: true
---
Never invent per-plugin token figures.

1. `claude plugin list`; for each project plugin `claude plugin details <name>@<marketplace>` (shows its always-on token estimate, skills, agents, hooks).
2. Hooks that inject text every session or prompt: read each enabled plugin's `hooks/*.json` under `~/.claude/plugins/cache/`.
3. MCP servers: `claude mcp list` — failed servers retry every session; unused ones add tool schemas.
4. `/context` in an interactive session shows the real breakdown; `/cost` shows session usage. Cumulative cache-read tokens are not context size.
5. CLAUDE.md length (`wc -l CLAUDE.md`, target ≤ 60 lines); project skills should be `disable-model-invocation: true` unless auto-use is needed.
6. Behavior waste: whole-file reads of big files (`scripts/search-pipeline.test.mjs`, `api/_lib/market.js`), repeated scans, re-reading docs not relevant to the task.
Report each finding with its evidence and a concrete change.
