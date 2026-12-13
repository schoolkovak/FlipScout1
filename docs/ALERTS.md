# Deal alert rules (ntfy)

Code: `scripts/deal-alerts.mjs` (rules, ranking, message), `scripts/build-snapshots.mjs` (watcher), `api/deals/search.js` (watch searches).

| Part | Alerts when |
|---|---|
| Any deal | 20%+ under resale value, and $12+ profit and 12%+ return after eBay's 13% fee and shipping it out |
| Resale value | 35th percentile of clean used eBay listings for that model (asking prices run above sold prices) |
| GPUs | Used-market rules above (no launch-MSRP cap). Old GeForce / Radeon HD cards (GeForce 6600, HD 7600...) are never priced as RX cards. Never RX 5500 XT. No single-fan cards when the title shows it ("single fan", "1 fan", ITX, ASUS Phoenix, blower); no fan count in the title still alerts |
| CPUs | AM4 Ryzen under $100. No Ryzen 3, no Ryzen 5 1600 / 1600X / 1600 AF, no Intel |
| Motherboards | AM4 only (never Intel, incl. X99). Any AM4 board under $70; X570 $65 or less |
| RAM | Bulk only: 4+ desktop DDR4 sticks of 8GB+, no stated speed under 3000MHz (no speed listed still alerts, with a "speed not listed" note), under $59 per 16GB ($59 per 2x8GB, $118 per 2x16GB), shown as the price per 2 sticks incl. shipping. ECC / server RAM: lots of 4+ only, and only 45%+ under resale with $20+ profit |
| SSDs | Per drive: NVMe 500GB ≤ $40, 1TB ≤ $90, 2TB ≤ $180; SATA under $50. Also 20%+ under resale when known. No mSATA, Apple, HDDs |
| PSUs | 650W under $32; 750W under $45 |
| Targets | RX 580 8GB ≤ $65 (the 16GB ECC target is off) |

## Tiers

Every alert title starts with `Tier N:`. The tier comes from how far under resale it is (or under your own price limit when no resale value is known):

| Tier | Rule | ntfy priority |
|---|---|---|
| 1 | 45%+ under, or a great deal (40%+ under and $40+ profit) | urgent |
| 2 | 35%+ under, $60+ profit, or one of your price targets | high |
| 3 | 30%+ under | default |
| 4 | 25%+ under | default |
| 5 | 20%+ under | low (no sound) |

Better tiers are sent first. Each alert has a **Sold prices** button that opens eBay's sold listings for that part. Each alert also shows when it was listed in Eastern time, e.g. `Listed 12/6 7:44pm (12 min ago)`.

Never alerts: for parts / untested / locked (PSB, BIOS) / read-description / local-pickup-only listings, laptop GPU chips, sellers under 95% feedback, and $100+ items from sellers with no feedback or under 5 ratings.

Limits: 15 per batch; per part type per batch / per day: GPU 3 / 14, RAM 3 / 12, SSD 2 / 6, others 2 / 6 (❗ great deals and targets skip the daily limit). A listing alerts once, or again if its price drops 10%+.

Watcher: every 3 minutes, GPUs (`graphics card`), bulk RAM (`ddr4 lot`) and CPUs (`ryzen`) are searched newest-first; 12 more searches take turns, 4 a cycle (each about every 9 minutes): SSD, NVMe, AM4 boards, B450, B550, `rtx`, `radeon`, `gtx`, `rx`, `ddr4 desktop`, PSUs and cases. Each search alerts as soon as it's checked. About 2,000 eBay calls a day; past 2,600 watcher calls in a day it drops back to 2 rotating searches a cycle.

Saving API calls: 3am–8am Eastern (no alerts go out) the watcher checks every 15 minutes instead of 3, and the hourly refresh only re-checks models older than 6 hours (new listings are still saved and alert at 8am). Before an alert, eBay is asked if the listing is still for sale (one call each), so only listings that could actually be sent are checked: twice each part type's batch limit, 30 at most (was up to 60). After Newegg blocks the runner (HTTP 403), Newegg is skipped for 12 hours.

Metrics in `state.json` runs: `watchByType` (seen / matched / alerts per search), `alertLatencyMin` and `alertLatencyMedianMin` (minutes from eBay listing to alert), `dealsByFamily`, `alertsByFamily`, `watchCalls` and `checkCalls` (calls made through the site for watching and live checks).
