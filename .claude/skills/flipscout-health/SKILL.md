---
name: flipscout-health
description: Read-only check of whether FlipScout is actually operational (scanner chain, data freshness, eBay, alerts, deploy). Returns HEALTHY / DEGRADED / OFFLINE / UNVERIFIED.
disable-model-invocation: true
---
Read-only. Never report HEALTHY because the website loads. Network: run in the "FlipScout1" cloud environment (allows the site, raw GitHub, ntfy.sh).

Run and record each result (`R=schoolkovak/FlipScout1`):
1. Production commit: `gh api repos/$R/commits/main --jq .sha` and `gh api "repos/$R/deployments?environment=Production&per_page=1" --jq '.[0].sha'` (must match), plus `curl -s -o /dev/null -w '%{http_code}' https://flip-scout-ebon.vercel.app/`.
2. Scanner chain: `gh api "repos/$R/actions/workflows/snapshots.yml/runs?per_page=8" --jq '.workflow_runs[]|[.id,.event,.status,.conclusion,.head_sha[0:7],.created_at]|@tsv'`. Healthy = a run started within ~90 min, recent runs `success`, newest runs on main's SHA, `workflow_dispatch` runs following each other. Queued > 3 h = stale (ignored by the guard; report it).
3. Did the last `next` job dispatch? `gh api repos/$R/actions/runs/<id>/jobs` → job `next` log (`gh api repos/$R/actions/jobs/<job>/logs | grep -E "next refresh started|already queued|Stale refresh"`).
4. Data freshness: `curl -s https://raw.githubusercontent.com/$R/data/state.json | jq '{updatedAt, run: .runs[0] | {at, watched, watchNew, watchAlerts, watchCalls, checkCalls, alertLatencyMedianMin, errors}}'`. `updatedAt` > 2 h old = DEGRADED, > 6 h = OFFLINE.
5. eBay provider: watcher counts in `runs[0]` > 0 and no `watch ...` errors; live: `curl -s 'https://flip-scout-ebon.vercel.app/api/deals/search?q=watch&watch=gpu' | jq '{ok, n:(.offers|length)}'` (one eBay call).
6. Marketplace errors: group `runs[0..5].errors` by store (Newegg 403 / Amazon 503 are known, see docs/KNOWN_ISSUES.md).
7. Last notification: `curl -s 'https://ntfy.sh/flipscout-deals-7f3c9a2e51b84d06/json?poll=1&since=24h' | jq -rc '[(.time|todate),.priority,.title]|@tsv' | tail` (or the topic in the `NTFY_TOPIC` secret). No alerts for many hours with watcher counts > 0 may just mean no deals; with watcher counts 0 it is an outage. Quiet hours 3–8am ET hold alerts.

Report a table: check, evidence, status; then the overall status and the single most important problem.
