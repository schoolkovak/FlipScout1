---
name: flipscout-api-budget
description: Measure and investigate FlipScout's marketplace API use (eBay calls, live checks, paid Serper credits, retries, cooldowns) and find waste without losing coverage.
disable-model-invocation: true
---
Never buy credits or change paid plans.

1. Per run (from `state.json` `.runs[]`): `watchCalls`, `checkCalls`, `free` (catalog refresh models), `paid`/`credits`, `creditsToday`, `watchCallsToday`, errors (429 / quota / "Not enough credits").
2. Estimate eBay calls per day = watcher (3 core + 4 rotating every 3 min ≈ 2,000, cap 2,600) + catalog refresh (~200 models every 2.5 h, 1 call each ≈ 2,000) + live checks (`checkCalls`) + site page views (8 getItem per model page). eBay Browse default allowance: 5,000 calls/day per app — confirm in the eBay developer portal (owner) if close.
3. Coverage: count `watchByType` per type over the last 10 runs; every type should appear. Look for duplicate requests (same type twice per cycle, repeated failing providers without cooldown).
4. Serper is paid (≤ `SNAPSHOT_DAILY_CREDITS`, default 60/day). "Not enough credits" = budget exhausted; the free eBay path must keep working.
5. Recommend changes with numbers (calls/day before → after) and what coverage each keeps.
