# Deployment, scheduling, rollback, recovery

## Deploy
- Vercel project deploys `main` automatically; PR branches get preview deployments. Functions: `api/**`, max 60 s (`vercel.json`).
- Flow: branch → PR into `main` → CI green → merge → production checks (`TESTING.md`).
- Never push to `main` directly or force-push it. The `data` branch is written only by the refresh workflow and never deploys (its `vercel.json` disables deploys).

## Settings and secrets (names only; values never in the repo)
- Vercel env: `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET`, `SERPER_API_KEY`, optional `BESTBUY_API_KEY`, `SEARCHAPI_API_KEY`, `SERPAPI_API_KEY`, `EBAY_SHIP_TO_ZIP`. A changed key needs a redeploy to take effect.
- GitHub secrets: `NTFY_TOPIC` (optional; default topic is in `snapshots.yml`). Variables: `SNAPSHOT_SITE`, `SNAPSHOT_DAILY_CREDITS` (default 60), `SNAPSHOT_MAX_PAID_PER_RUN` (default 6).

## Scheduled refresh ("Refresh listings", `.github/workflows/snapshots.yml`)
- `build` job (≤ 30 min): free eBay/Best Buy refresh of stale models (every ~2.5 h each), paid store discovery within budget, Newegg/Amazon via Vercel, alerts, publish to `data`.
- `next` job (≤ 60 min): slow lane (Amazon/AliExpress) + real-time watcher for ~45 min, publish, then dispatch the next run unless one is in progress or was queued in the last 3 h.
- Backup cron: `23 * * * *` (unreliable on GitHub: observed every ~13 h).
- Watchdog (`.github/workflows/watchdog.yml`, cron every 10 min, independent of the chain): if no refresh is running and none started in 80+ min, it dispatches one and sends one "scanner was stopped" ntfy notice; if it cannot dispatch, an urgent notice at most hourly. The first refresh after a 2 h+ gap sends "scanner resumed". Its own cron is also GitHub's scheduler; a fully independent pinger (e.g. a free external cron calling the GitHub dispatch API) is the next step if that proves unreliable.
- Health: Analytics page "Scanner health" panel and `GET /api/analytics?health=1` (status from `state.json`: last saved scan, last successful eBay watch search, failures, errors).
- Manual run: Actions → Refresh listings → Run workflow (optionally `force_free` to re-check every model now, `budget` to override credits). API: `gh api -X POST repos/schoolkovak/FlipScout1/actions/workflows/snapshots.yml/dispatches -f ref=main`.

## Recovery
- **Data stale** (`state.json` `updatedAt` > 2 h old): list runs (`TESTING.md`). A run queued for hours → cancel it in the Actions tab (owner approval) and dispatch a new run. A failing run → read its job log, fix, PR.
- **Chain broken** (no run in progress, none queued): dispatch one run; its `next` job restarts the chain.
- **Bad data published**: fix the code and dispatch a `force_free` run; the next publish replaces the snapshot.
- **Alerts silent**: check quiet hours (3–8am ET), `state.json` run metrics (`watchByType`, `dealsByFamily` vs `alertsByFamily`), and that the ntfy topic is unchanged.
- **Bad production deploy**: in Vercel, Promote/Instant Rollback the previous deployment, then revert the PR on GitHub. Owner's word "tomato" = revert `main` to branch `tomato` (56d201c) through a PR.

## Development environment (Claude Code cloud)
- Cloud environment "FlipScout1" (personal). Allowed hosts: `mcp.context7.com`, `mcp.vercel.com`, `flip-scout-ebon.vercel.app`, `ntfy.sh` (alert delivery checks), plus package registries and MCP servers. Network secret: Context7 API key for `mcp.context7.com` (proxy-injected; never in the repo).
- Setup script (runs as root on every fresh container): `if [ -f FlipScout1/scripts/claude-setup.sh ]; then bash FlipScout1/scripts/claude-setup.sh; fi`. `scripts/claude-setup.sh` is idempotent (~15 s cold, ~1 s warm), never fails the session start, and prints `[flipscout-setup] ok` or the step that failed. It installs `npm ci`, `typescript-language-server` + `typescript` (global, used by `scripts/lsp.mjs`), the marketplaces and the enabled project plugins.
- Plugins (project scope, `.claude/settings.json`): superpowers, context7, playwright (anthropic-plugin-directory); claude-md-management (claude-plugins-official); ponytail at **lite** (`env.PONYTAIL_DEFAULT_MODE`; switch with `/ponytail full|off`) (DietrichGebert/ponytail, pinned to reviewed commit 5cc6136; update by reviewing the new commit and changing the pin in `.claude/settings.json` and the setup script). Disabled for this project (owner, Dec 14 2026, token budget): `design@synced`, `pr-review-toolkit` (~2k always-on tokens of agent descriptions), `typescript-lsp` (no LSP tool is exposed in cloud sessions even with `ENABLE_LSP_TOOL=1`). Re-enable by setting them `true` in `.claude/settings.json` and adding them back to the setup script's install list.
- Not installed on purpose: Vercel plugin (~6k always-on tokens; use Vercel MCP), security-guidance (hooks on every prompt + an extra LLM review each turn; use built-in `/security-review`), code-review / code-simplifier (built-in `/code-review`, `/simplify`), Obsidian skills (no vault reachable; GitHub docs are the source of truth).
- MCP: `.mcp.json` declares Vercel MCP (`https://mcp.vercel.com`, OAuth, approved via `enabledMcpjsonServers`). Sign in once per machine with `/mcp` → vercel → Authenticate.
- Project skills: `.claude/skills/flipscout-*` (listed in `CLAUDE.md`), manual only (`disable-model-invocation: true`): run them as `/flipscout-health` etc.
- Code navigation without the LSP tool: `node scripts/lsp.mjs def|refs <file> <symbol>` (verified: `def scripts/deal-alerts.mjs fastEnoughRam` → `scripts/deal-alerts.mjs:284`). Otherwise targeted grep.
- Vercel MCP: `mcp.vercel.com` answers 401 (needs sign-in), but its OAuth step also needs `vercel.com`, which this environment does not allow yet (owner decision).
- Check: `claude plugin list`, `claude mcp list`; skills run as `/flipscout-health` etc. Plugins installed mid-session load at the next session start.
- Measured always-on context (Dec 14 2026, `claude plugin details` + hook output size): pr-review-toolkit ~2,035 tok (agent descriptions), superpowers ~848 tok + 3,616-char SessionStart injection, ponytail ~833 tok + 4,575-char SessionStart injection, claude-md-management ~177 tok, context7/playwright/typescript-lsp ~0 (MCP tool schemas load on demand), CLAUDE.md ~4.6 KB, project skills ~40 tok each (descriptions only). Roughly 6k tokens per session in total.
