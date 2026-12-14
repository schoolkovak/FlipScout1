---
name: flipscout-live-test
description: Test real production listing behavior against live eBay results through the deployed API; report raw counts, matches, qualifying deals and rejection reasons.
disable-model-invocation: true
---
Real data only. Never present fixture data as live results. Budget: about 1 eBay call per watch type; never more than 20 calls without the owner's OK.

1. Watch types live in `api/deals/search.js` (`WATCH`). For each (gpu, gpu2–5, cpu, ramlot, ram, ssd, ssd2, mobo, mobo2–3, psu, case): `curl -s "https://flip-scout-ebon.vercel.app/api/deals/search?q=watch&watch=<type>"` → `ok`, offer count, newest `freshness`.
2. Evaluate them offline with the repo code: write a small script in the scratchpad that imports `evaluateListing` (`api/_lib/matching.js`) and the catalog (`shared/catalog.js`), matches each offer like the watcher in `scripts/build-snapshots.mjs`, and counts accepted / rejected by reason.
3. For deal rules, run `findGreatDeals()` on a copy of the live `data` branch (`git fetch origin data; git worktree add /tmp/fs-data FETCH_HEAD`) — read-only, never push.
4. `npm run audit:live` runs the repo's live audit (needs the site reachable).
5. If the network blocks live calls here, read the latest production run logs instead (`gh api repos/schoolkovak/FlipScout1/actions/jobs/<id>/logs`).
Report per category: raw, matched, qualifying, rejected (top reasons), with 2–3 real example titles and prices each.
