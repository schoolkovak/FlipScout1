# Known issues and past failures

Each entry: symptom → root cause → fix → how it was verified. Newest first. Add an entry for every regression or production failure. Mark open items **OPEN**.

## Production verification status (Dec 14, 2026, 06:18 UTC) — **partly OPEN**
- Verified: run 49218706466 finished 06:07:56 and scheduled run 49221782922 started 06:08:24 (restart #1, by schedule). Its watcher saw 374 listings / 200 new, saved to `data` (updatedAt 06:08). New-rule tier alerts reached ntfy (06:08 three DDR4 lots "Tier 1", 06:14 "Tier 2: Ryzen 7 2700X $99"). Diagnostic ntfy post accepted 05:48 (phone receipt not confirmed). Vercel production = `5e988f2`. `/api/analytics?health=1` = healthy.
- Not yet verified: restarts #2 and #3 (49221782922's `next` job should dispatch a run on main ~06:55; that is the first run on #57 code with `job`/`sha`/`watchCalls` in `state.json`), and the watchdog's own `*/10` cron (only a manual run 49222140233 so far). Check with `/flipscout-health`.
- Live scan (Dec 14, 15 watch types via production API): 1,457 raw, 883 matched, 1 qualifying after the fix below (9x8GB DDR4 lot $240, speed not listed).

## Slow bulk RAM alerted as "speed not listed" (Dec 14, 2026, fixed)
- Symptom (live diagnostic scan): "LOT OF 21 SAMSUNG 8GB PC4 DDR4 2400T 2133p DESKTOP Memory" ($600, $57/2 sticks) qualified as a bulk RAM deal although the owner's rule is 3000MHz+.
- Root cause: `ddr4Speeds()` only read bare speeds followed by a word boundary, so JEDEC timing letters (`2400T`, `2133P`, `3200AA`) hid the speed and the lot counted as "no speed stated".
- Fix: bare speeds may end in a JEDEC letter (`aa`, `p r t u v w y`), not other letters (`2400G` is a CPU). Regression asserts in the bulk RAM test.
- Verified: test failed before the fix, passes after; the same live scan no longer qualifies that lot.

## Silent alert failures found in the Dec 14, 2026 audit (fixed, tests in `search-pipeline.test.mjs`)
- `sendAlerts()` with no ntfy topic returned a fake `{ ok: true }` and recorded alerts as sent. Now: nothing sent, `error: "no ntfy topic"`.
- eBay live-check outage (`/api/deals/search?check=` → `checked: 0` + `error`) looked like "nothing is live": every eBay candidate was dropped silently. Now the check throws, eBay deals are **deferred** (not marked sent, retried next pass) and counted (`verifyFailures`, `alertsDeferred`).
- ntfy failures: no retry, no timeout, no count. Now one retry on network/5xx, 15 s timeout, `alertFailures`; unsent deals stay eligible.
- Watcher: an eBay error (`ok: false`) was treated as zero new listings, and listings were marked seen before processing. Now errors are counted (`watchErrors`) and IDs are marked seen only after processing succeeds.
- The saved-data alert pass (how quiet-hours and deferred deals get sent later) only ran when the refresh re-fetched something; now it runs every refresh.
- Not changed, by design: the watcher only alerts listings posted in the last 3 h; older ones (e.g. after an outage) are covered by the catch-up refresh of every stale model plus the saved-data alert pass.

## Paid store search out of credits (Dec 2026) — **OPEN, owner decision**
- Serper returns HTTP 400 "Not enough credits"; the builder stops paid search for the run (no repeated spending). eBay (free API) is unaffected.

## ntfy topic is public — **OPEN, owner action**
- The default topic is written in the public workflow files, so anyone can read or post to it. Fix without code: pick a new random topic, subscribe the phone, save it as repo secret `NTFY_TOPIC` (workflows already prefer the secret), then remove the default.

## Refresh chain stalled for a week by a stuck queued run (Dec 7–14, 2026)
- Symptom: listings and alerts went stale; `state.json` `updatedAt` only advanced about every 13 h (from GitHub's unreliable cron).
- Root cause: run 47899754186 (workflow_dispatch) sat in `queued` forever. The `next` job's guard counted every non-completed run as "another refresh is already queued/running", so it never dispatched the next run.
- Fix: the guard now counts only `in_progress` runs and runs queued in the last 3 h; older queued runs are ignored and reported as a workflow warning (`snapshots.yml`, "Start the next refresh"). PR #53 had a parallel 90-minute fix; main's version was kept (it also never ignores a long in-progress run).
- The stuck run has 0 jobs and GitHub refuses to cancel it (`cancel` and `force-cancel` both return 409 "has not been queued yet"). It is harmless now; it can only be removed by deleting the run record.
- Verified: jq filters tested against the real run list (stuck run ignored, an in-progress or fresh queued run still blocks). Confirm on the next chained run's log ("next refresh started").

## Flipper "Bulk DDR4 lots" section empty (Dec 2026) — not a bug
- Saved data (Dec 13) had only 2 real lots of 4+ DDR4 8GB sticks, at $75 and $84 per 2 sticks, both over the cap; most "lot" titles are 2-stick kits or lots of 3. Used DDR4 is pricier than the owner's limit right now.
- The page used $60 per 2 sticks while alerts moved to $59 per 16GB; both now use $59 (regression test in `search-pipeline.test.mjs`).
- Probe: fetch `data/models/8gb-ddr4-ram-lot.json` and count titles where `ddr4StickInfo()` gives 4+ sticks.

## Newegg blocked (403) from GitHub and Vercel — **OPEN, won't fix**
- Cloudflare bot check on search and product pages, first from GitHub runners, now from Vercel too. Newegg rows age out; combos stop updating.
- No workaround by policy (no bot-check evasion). Build-your-own pairing discounts are only on product pages, so they're not read.

## Amazon 503 / captcha
- GitHub runners are blocked on the first request; Vercel (`/api/stores/amazon`) works intermittently (503 under quick repeats).
- A blocked page used to be saved as "0 results", wiping saved Amazon listings → blocked/empty pages now count as errors and keep the saved rows. Amazon lives in the slow lane (≈1 search per 4 min).

## AliExpress / Mercari
- AliExpress refuses GitHub connections at speed and shows a captcha after ~5 quick searches → slow lane, one search every ~4 min, no captcha solving. Its listings never alert ("lowest option" variants).
- Mercari: Cloudflare 403 and listings usually already sold → hidden.

## eBay bulk `getItems` returns 403 for this keyset
- The "still for sale?" check silently never ran. Fix: one `getItem` / `getItemByLegacyId` per listing (`api/_lib/verify.js`, 15-min cache, 8 per model page, 20 per alert batch).
- eBay pages fetched via Google also 403 → eBay listings come only from the official API.

## GitHub cron unreliable
- The hourly "Refresh listings" cron fired only twice in the first days, and later only about every 13 h. Fix: self-chaining (`next` job dispatches the next run); cron kept as backup. See the stuck-run entry for the chain's own failure mode.

## Flipper Deals "read is not a function"
- Sections were called without the saved-data reader; one failing section broke the page. Fix: the reader defaults to saved data and each section fails on its own.

## Newegg queue stalled on 3 failing GPU searches
- Failing models sorted first, hit the give-up limit every run. Fix: failures count as checked (queue rotates), limit 5, 4 s gaps.

## Data branch caused failed Vercel deployments
- Every `data` push tried to deploy. Fix: publish writes `vercel.json` with `git.deploymentEnabled: false` on the `data` branch.

## Alert quality regressions (fixed; keep the tests)
- Cases section mixed all case models into one market → every cheap new case looked ~50% under. Cases no longer alert.
- Alerts need a resale value from 5+ used listings.
- Foreign eBay listings showed converted prices (CA$101.99 RX 580 as $51) → US sellers + USD only.
- False matches: PSU extension cables as PSUs, GPU heatsinks/fan sets, laptop RAM by part number, box-only listings, case-fan packs as cases, "SATA … NOT NVMe" under NVMe, CAMM/LPCAMM, rackmount cases, portable monitors, 260-pin SODIMM lots as desktop bulk RAM. Tests for these live in `scripts/search-pipeline.test.mjs`; add one for every new misfit.
- Bulk lot counts: "2.5-inch" and "Gen 3 x 4" are not lot counts.
- Dec 25 2026: a "RTX 3070 … CRASHING ISSUE" listing, an Alienware Area-51m (laptop DGFF) RTX 2060 and an ASUS Turbo (blower) card were in the GPU deals. Fix: "crashing" / "black screen" / Area-51m / DGFF are junk, Turbo counts as single-fan. Test: "RTX GPUs rank first; crashing …".

## "Not getting many GPU alerts" (measured Dec 26 2026)
- The GPU watcher sees ~35-42 new US Buy It Now GPU listings per 45-min run (~1,200 a day). Searching eBay's whole GPU category (PR #64) gave the same count as the old "graphics card" keyword search, so coverage was already near complete.
- Of the new eBay GPU listings saved in the last 24 h (213), 27 pass the rules. Loosening one rule at a time adds very little: 15% under resale instead of 20% → +0, MSRP 20% instead of 30% → +3, no used-price guard → +2, seller feedback 90% instead of 95% / no rating minimum → +3.
- GPU alerts sent Dec 26: 22 (GPU 12 + RTX 10), under the 14 + 14 daily limits, so the limits aren't what holds them back. More alerts need more listing sources, not looser cutoffs.

## eBay 429 "Too many requests" (Dec 25 2026, open)
- Symptom: from the 04:09 UTC run on Dec 25, every watcher search and the live checks got HTTP 429. The loop kept running (runs every ~45 min, all `success`), but no new listings and no alerts. The last alert went out at 00:19 UTC.
- Likely cause, not confirmed: eBay's daily call limit. Refresh runs that re-check models do ~220 model searches + ~80 live checks each, on top of ~2,000 watcher calls a day. `watchCallsToday` only counts watcher calls (630 at the time), so the real daily total isn't recorded.
- Cleared on its own between 07:58 and 08:44 UTC (no 429s from the 08:44 run on). Possibly eBay's daily reset (midnight Pacific = 08:00 UTC), not confirmed.
- Still 429 at 07:58 UTC (4 h later); live checks failed too, so only non-eBay deals could alert.
- Partial fix (Dec 25): while eBay answers 429 the watcher makes one probe search per cycle instead of 7 (`watchTypesNow`, `state.ebayLimitedAt`, metric `watchRateLimited`), and goes back to normal on the first search that works. Cuts ~105 refused calls a run to ~15. Test: "deal watcher: while eBay says 429…".
- Happened again Dec 26 (~06:00 to ~08:00 UTC). Measured over 13 h on Dec 26: watcher 1,116 + model refresh ~946 + Flipper live checks 403 eBay calls, about 4,600 a day before page views, so the 5,000/day limit is hit near the end of each UTC day.
- Still open: count every eBay call per UTC day in `state.json` and slow down before the limit.

## Environment notes
- Node: CI and Vercel use Node 24 (`engines`), the refresh workflow uses Node 20. Both work today; keep scripts compatible with 20 until the workflow is moved.
- Claude Code cloud containers: Node `fetch` needs `NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt`; plugin caches are wiped on reset (see `DEPLOYMENT.md` § Development environment).
