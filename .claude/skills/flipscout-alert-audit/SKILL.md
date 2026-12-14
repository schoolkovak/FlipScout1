---
name: flipscout-alert-audit
description: Trace why a phone alert was missing or wrong — follow listings from discovery through matching, rules, tiers, limits, verification and ntfy delivery.
disable-model-invocation: true
---
Never weaken the owner's rules (docs/DEAL_RULES.md) to produce alerts. Goal: find the stage where an eligible listing is lost.

1. Confirm the symptom with evidence: ntfy history (`curl -s 'https://ntfy.sh/<topic>/json?poll=1&since=24h'`), `state.json` runs (`watched`, `watchNew`, `watchAlerts`, `dealsByFamily`, `alertsByFamily`, `errors`), and whether it was quiet hours (3–8am America/New_York).
2. Scanner running? Run /flipscout-health steps 2–4 first. Most "no alerts" incidents so far were scheduling failures (docs/KNOWN_ISSUES.md).
3. Pick a concrete listing (eBay item URL). Stages and where they live:
   - discovery: `api/deals/search.js` (`?watch=`), `scripts/build-snapshots.mjs` watcher (`watchSeen`, 3 h freshness cut)
   - matching / junk filters: `api/_lib/matching.js` `evaluateListing()`
   - model rules, resale (35th pct, 5+ comps), profit, tiers, limits: `scripts/deal-alerts.mjs` (`findGreatDeals`, `ssdDeals`, `ramLots`, `targetDeals`, `tierOf`, `sendAlerts`)
   - live check: `api/_lib/verify.js` via `/api/deals/search?check=`
   - delivery: `sendAlerts()` → ntfy POST; history `state.alerted`, `alertedPrices`, `alertLog`
4. Reproduce offline: save the listing JSON into a temp data dir and call `findGreatDeals(dir)` / `alertMessage()` (see tests in `scripts/search-pipeline.test.mjs` for the fixture pattern). State the exact rule that rejects it.
5. Report: stage, rule, evidence; whether it is a correct rejection, an evaluation failure (missing data / provider error), or a suppressed qualifying deal (limit, quiet hours, duplicate). Fix only implementation errors; add a regression test.
