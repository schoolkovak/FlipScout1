# Testing and production verification

Nothing is "done" until the checks below pass and the results are reported as they are.

## Before every push (local, offline)
1. `npm ci` (first time in a container).
2. `npm test` — smoke test, `scripts/regression.test.mjs` (matcher corpus, alert rules, filters) and `scripts/search-pipeline.test.mjs`. Runs with `SNAPSHOTS_OFF=1`, no network or keys needed. Must be 0 failures.
3. `npm run build` — the Vite build must succeed.
4. New server or script file → add `node --check <file>` to `.github/workflows/ci.yml`.
5. Workflow edits → `python3 -c "import yaml;yaml.safe_load(open('.github/workflows/<file>.yml'))"`, and test any jq/shell logic against real `gh api` output.
6. Rule changes → a regression test per rule (accepted and rejected title/price), and update `DEAL_RULES.md`.
7. Re-read your diff for secrets, personal data and unrelated changes.

## CI (GitHub)
`ci.yml` on every PR into `main`: Node 24, `node --check` on all API/script files, `npm test`, `npm run build`. Read results with `gh api repos/schoolkovak/FlipScout1/commits/<sha>/check-runs`. Merge only when green.

## Production checks (after merge)
Vercel deploys `main` automatically (about 1–2 minutes).
- Site up: `curl -s -o /dev/null -w '%{http_code}' https://flip-scout-ebon.vercel.app/` → 200.
- API: `curl -s 'https://flip-scout-ebon.vercel.app/api/flipper?section=gpu' | jq '.listings | length'` → > 0. Check the section you changed.
- Scanner health (one call): `curl -s https://flip-scout-ebon.vercel.app/api/analytics?health=1 | jq "{status, reasons, lastScanAgeMin, lastWatchAgeMin, last24h, failures}"`.
- Data freshness: `curl -s https://raw.githubusercontent.com/schoolkovak/FlipScout1/data/state.json | jq '.updatedAt, .runs[0].errors'` → `updatedAt` within ~1.5 h.
- Refresh chain: `gh api 'repos/schoolkovak/FlipScout1/actions/workflows/snapshots.yml/runs?per_page=5' --jq '.workflow_runs[] | [.id,.event,.status,.conclusion,.created_at] | @tsv'` → a run started in the last ~1.5 h, recent ones `success`, nothing queued for hours.
- Alerts: run metrics in `state.json` (`watchByType`, `alertLatencyMedianMin`, `alertsByFamily`) move between runs.
- UI changes: open the page with the Playwright MCP tools (or a Playwright script) and check the changed view, on a phone-width viewport too.
- eBay live check of one listing: `/api/debug/providers?ebay=https://www.ebay.com/itm/<id>`.

From a Claude Code cloud session, the site and raw GitHub are reachable only on the "FlipScout1" environment (see `DEPLOYMENT.md`).

## Diagnosing the builder
Things that only fail on GitHub's runners (store blocks, timeouts): read the run log with `gh api repos/schoolkovak/FlipScout1/actions/jobs/<job_id>/logs`. A temporary diagnostic workflow on the session branch is acceptable; remove it before merging.
