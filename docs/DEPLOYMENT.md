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
- Backup cron: `23 * * * *` (unreliable on GitHub).
- Manual run: Actions → Refresh listings → Run workflow (optionally `force_free` to re-check every model now, `budget` to override credits). API: `gh api -X POST repos/schoolkovak/FlipScout1/actions/workflows/snapshots.yml/dispatches -f ref=main`.

## Recovery
- **Data stale** (`state.json` `updatedAt` > 2 h old): list runs (`TESTING.md`). A run queued for hours → cancel it in the Actions tab (owner approval) and dispatch a new run. A failing run → read its job log, fix, PR.
- **Chain broken** (no run in progress, none queued): dispatch one run; its `next` job restarts the chain.
- **Bad data published**: fix the code and dispatch a `force_free` run; the next publish replaces the snapshot.
- **Alerts silent**: check quiet hours (3–8am ET), `state.json` run metrics (`watchByType`, `dealsByFamily` vs `alertsByFamily`), and that the ntfy topic is unchanged.
- **Bad production deploy**: in Vercel, Promote/Instant Rollback the previous deployment, then revert the PR on GitHub. Owner's word "tomato" = revert `main` to branch `tomato` (56d201c) through a PR.

## Development environment (Claude Code cloud)
- Cloud environment "FlipScout1" (personal): allows `mcp.context7.com`, `mcp.vercel.com` and `flip-scout-ebon.vercel.app` plus package registries and MCP servers. Use it for FlipScout sessions.
- Its setup script runs on every fresh container: `npm ci`, then reinstalls the project plugins (`claude plugin install <p>@anthropic-plugin-directory --scope project` for superpowers, context7, playwright). The plugin cache is wiped on container reset; `.claude/settings.json` (committed) records which plugins the project wants.
- Check in a session: `claude plugin list` (enabled), `claude mcp list` (servers). Plugins installed mid-session load at the next session start.
- Keys for plugins (e.g. Context7 API key for `mcp.context7.com`) are saved as network secrets on the environment, never in the repo.
