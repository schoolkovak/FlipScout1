# Deal rules (owner's current requirements)

The single source of truth for what counts as a deal, what gets shown, and what gets pushed to the phone. When the owner changes a rule, change the code and this file in the same PR, and add a regression test.

## Phone alerts (ntfy) — rules as of Dec 13, 2026
Code: `scripts/deal-alerts.mjs` (rules, tiers, message), `scripts/xeon-deals.mjs` (ECC sections), `scripts/build-snapshots.mjs` (watcher), `api/deals/search.js` (watch searches).

| Part | Alerts when |
|---|---|
| Any deal | 20%+ under resale value, and $12+ profit and 12%+ return after eBay's 13% fee and shipping it out (`SHIP_OUT`: GPU/board $12, CPU $5, PSU $15, case $20, SSD $4, RAM $2.50) |
| Resale value | 35th percentile of clean used eBay listings for that model, needs 5+ listings (asking prices run above sold prices) |
| GPUs $120–$250 (Dec 19 2026) | Judged against the card's **launch MSRP**, not the used market: 30%+ under launch MSRP (price incl. shipping), never above the card's used resale value (`GPU_SKIP_OVER_USED`), no profit check. 3-fan cards rank first (+10), then 2-fan (+3); fan count read from the title only ("triple fan", "Trio", "Windforce 3X", FTW3, XC3 / "dual fan", ASUS Dual, "Ventus 2X"). Tiers by % under MSRP: 1 = 70%+, 2 = 60%+, 3 = 50%+, 4 = 40%+, 5 = 30%+; never "great", so the GPU daily limit applies. Message: "launch MSRP ~$X (N% under)", fan count, used resale. Code: `gpumsrp` in `api/_lib/flipper.js`, `gpuMsrpDeals` in `scripts/deal-alerts.mjs` |
| GPUs (other prices) | Used-market rules above (no launch-MSRP cap). Never RX 5500 XT. No single-fan cards when the title shows it ("single fan", "1 fan", ITX, ASUS Phoenix / Turbo, MSI Aero, blower); no fan count in the title still alerts. Old GeForce 6600/6800/7600/9600 and Radeon HD cards are never priced as RX cards |
| CPUs | AM4 Ryzen under $100. No Ryzen 3, no Ryzen 5 1600 / 1600X / 1600 AF, no Intel. APUs "with Radeon Graphics" count as CPUs; a Radeon card in the title is a bundle |
| Motherboards | AM4 only (never Intel, incl. X99). Any AM4 board under $70; X570 $65 or less |
| RAM | Bulk only: 4+ desktop DDR4 sticks of 8GB+, 3000MHz+ (any stated speed under 3000 = no alert; no speed stated still alerts with "Speed not listed"), under $59 per 16GB ($59 per 2×8GB, $118 per 2×16GB), shown as price per 2 sticks incl. shipping. No SODIMM/260-pin |
| ECC / server RAM | Lots of 4+ only, same $59 per 16GB limit, and only 45%+ under resale with $20+ profit |
| SSDs | Per drive: NVMe 500GB ≤ $40, 1TB ≤ $90, 2TB ≤ $180; SATA under $50. Also 20%+ under resale when known. No mSATA, Apple, HDDs |
| PSUs | 650W under $32; 750W under $45 |
| Price targets (`PRICE_TARGETS`) | RX 580 8GB ≤ $65 (under $25 = bait; single-fan rule applies). The 16GB DDR4 ECC target is off |

### Tiers
Every alert title starts with `Tier N:`. Tier from % under resale (or under your own limit when no resale is known):

| Tier | Rule | ntfy priority |
|---|---|---|
| 1 ❗ | 45%+ under, or a great deal (40%+ under and $40+ profit per item) | urgent |
| 2 | 35%+ under, $60+ profit per item, or a price target | high |
| 3 | 30%+ under | default |
| 4 | 25%+ under | default |
| 5 | 20%+ under | low (no sound) |

Better tiers are sent first. Each alert shows when it was listed, in Eastern time, from eBay's `itemCreationDate` (`Listed 12/6 7:44pm (12 min ago)`), and has a **Sold prices** button (eBay sold listings search for the part).

Never alerts: for parts / untested / locked (PSB, BIOS) / read-description / local-pickup-only / "crashing" / "black screen" listings, laptop GPU chips and Alienware Area-51m (DGFF) cards, AliExpress listings, sellers under 95% feedback, and $100+ items from sellers with no feedback or under 5 ratings. Non-GPU items above launch MSRP don't alert (an MSRP under 25% of market is a data error and ignored).

Before sending: eBay is asked whether each listing is still for sale (one call each), only for deals that could be sent (twice each family's batch limit, 30 max); sold, ended, zero quantity or price up → dropped. Quiet hours 3–8am America/New_York: deals wait for the 8am batch.

Limits: 15 per batch; per family per batch / per day: RTX 3 / 14 (own family since Dec 25 2026, so GTX / RX deals can't use up RTX room), other GPUs 3 / 14, RAM 3 / 12, SSD 2 / 6, others 2 / 6. Tier 1 and targets skip the daily limit. A listing alerts once, or again if its price drops 10%+.

### Watcher and call budget
Every 3 minutes: core searches = eBay's whole graphics card category with no keyword (newest 200, so every new GPU listing whatever its title; since Dec 26 2026), `ddr4 lot`, `ryzen` (newest first), plus 4 of 8 rotating searches (each about every 6 min): `ssd`, `nvme`, `am4 motherboard`, `b450`, `b550`, `ddr4 desktop`, power supply, pc case. The old `rtx` / `radeon` / `gtx` / `rx` searches were dropped (the category search covers them). Quiet hours: every 15 min, and the hourly refresh only re-checks models older than 6 h. About 2,000 watcher eBay calls a day; past 2,600 in a UTC day it drops to 2 rotating searches a cycle. Newegg is skipped for 12 h after a block (403/captcha). While eBay answers 429, the watcher makes 1 probe search per cycle until one works.

Metrics in `state.json` runs: `watchByType`, `watchCalls`, `checkCalls`, `alertLatencyMin`, `alertLatencyMedianMin`, `dealsByFamily`, `alertsByFamily`.

## Flipper Deals page (`api/_lib/flipper.js`)
Built only from saved listings (no credits). A listing must be 10%+ under its model's used market (median of saved used listings) unless the section says otherwise.

| Section | Rule |
|---|---|
| `ddr4` DDR4 8GB sticks | 3000MHz+, ≤ $65 per 2×8GB; no ECC/server; lots counted per 2-stick kit (BULK tag) |
| `nvme500` 500GB NVMe | NVMe only (no SATA M.2) |
| `bulkram` Bulk DDR4 lots | 4+ DDR4 8GB sticks 3000MHz+, under $59 per 2 sticks (same as alerts). Often empty: used DDR4 has been selling above this (Dec 2026) |
| `bulkssd` Bulk SSD lots | 2+ same-size drives, 450GB+ each, under $60 per drive |
| `cases` RGB cases | ≤ $52, RGB, Micro-ATX or larger, no open-air / test bench / Mini-ITX; never alerts |
| `whitecases` White ARGB cases | ≤ $70, white, ARGB fans included, Micro-ATX+ |
| `psunew` New PSUs | under $45, 550–750W, 80+ rated desktop units |
| `psu` PSUs | 550–750W Bronze/Gold first |
| `ryzen` Ryzen CPUs | under $65, appeal per dollar; no AM5 |
| `mobo` Motherboards | used ≤ $150, 10%+ under that board type's market, 5 per type; no AM5 |
| `gpumsrp` GPUs $120–$250 under MSRP | 30%+ under launch MSRP, not above the used market, no single-fan; ranked by % under MSRP + fan bonus (3-fan +10, 2-fan +3), 4 per model |
| `gpu` GPUs | ranked by buyer appeal² ÷ price, 4 per model |
| `combos` Newegg combos | real combo discount ≥ $10, every paid item a flip part; RAM combos only at 20%+ savings; no AM5 |

Bulk cards show per-unit cost after the lot's shipping and Florida sales tax.

## Listing filters (everywhere)
Code: `api/_lib/matching.js`, `shared/*`. Buy It Now only (no auctions), US sellers and USD only, eBay category-limited searches, seller photo only (no stock images), delivery ZIP 32832 for calculated shipping (unknown shipping is estimated by part type and labeled "est."). Rejected: for-parts/broken, box-only, accessories (fans, heatsinks, bridges, risers, cables, case-fan packs), laptops and laptop parts (incl. SODIMM/CAMM RAM by part number), whole PCs, bare PCBs, chargers / OEM / server PSUs, rackmount cases and test benches, portable monitors, Mercari. Duplicates (same store + title + price, or same eBay item ID) are merged.
