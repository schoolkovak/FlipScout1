# Deal rules (owner's current requirements)

The single source of truth for what counts as a deal, what gets shown, and what gets pushed to the phone. When the owner changes a rule, change the code and this file in the same PR, and add a regression test.

## Phone alerts (ntfy) — rules as of Dec 2026
Code: `scripts/deal-alerts.mjs` (rules, ranking, message), `scripts/xeon-deals.mjs` (Xeon sections), `scripts/build-snapshots.mjs` (watcher), `api/deals/search.js` (watch searches).

| Part | Alerts when |
|---|---|
| Any deal | 20%+ under resale value, and $12+ profit and 12%+ return after eBay's 13% fee and shipping it out (`SHIP_OUT`: GPU/board $12, CPU $5, PSU $15, case $20, SSD $4, RAM $2.50) |
| Resale value | 35th percentile of clean used eBay listings for that model, needs 5+ listings (asking prices run above sold prices) |
| GPUs | Used-market rules above (no launch-MSRP cap, `GPU_MSRP_CAP = false`). Never RX 5500 XT |
| CPUs | AM4 Ryzen under $100. No Ryzen 3, no Ryzen 5 1600 / 1600X / 1600 AF, no Intel |
| Motherboards | AM4 only (never Intel, incl. X99). B550 under $70 |
| RAM | Bulk only: 4+ desktop DDR4 sticks of 8GB+, under $60 per 2 sticks (laptop SODIMM / 260-pin lots excluded). ECC: lots of 4+ only (plus the 16GB ECC target) |
| SSDs | Per drive: NVMe 500GB ≤ $40, 1TB ≤ $90, 2TB ≤ $180; SATA under $50. Also 20%+ under resale when known. No mSATA, Apple, HDDs |
| PSUs | 650W under $32 |
| Xeon / X99 | Alert-only sections in `xeon-deals.mjs`; ❗ at 35%+ under and $20+ per item ($40 for combos) |
| Price targets (`PRICE_TARGETS`) | RX 580 8GB ≤ $65 (under $25 = bait, skipped); 16GB DDR4 ECC 2400+ as 2×8GB or 4×4GB ≤ $40 (under $8 skipped). Sent first, outside family limits |

Never alerts: for parts / untested / locked (PSB, BIOS) / read-description / local-pickup-only listings, laptop GPU chips, AliExpress listings, sellers under 95% feedback, and $100+ items from sellers with no feedback or under 5 ratings. Non-GPU items above launch MSRP don't alert (an MSRP under 25% of market is treated as a data error and ignored).

Before sending: every eBay listing is live-checked (sold, ended, zero quantity, price up → dropped). Quiet hours 3–8am America/New_York: deals wait for the 8am batch.

Limits: 15 per batch; per family per batch / per day: GPU 3 / 14, RAM 3 / 12, SSD 2 / 6, others 2 / 6. ❗ great deals (40%+ under and $40+ profit per item) and targets skip the daily limit. A listing alerts once, or again if its price drops 10%+. Ranking: `valueScore` (% under + log bonus for profit per item), minus 12 points per alert already picked from the same family (variety).

Watcher: every 3 minutes, GPUs (`graphics card`), bulk RAM (`ddr4 lot`) and CPUs (`ryzen`) are searched newest-first; SSD, AM4 boards, `rtx`, `radeon`, `ddr4 desktop`, PSUs and cases take turns (2 a cycle). Each search alerts as soon as it's checked. ~1,700 eBay calls a day (eBay allows 5,000).

Metrics in `state.json` runs: `watchByType` (seen / matched / alerts per search), `alertLatencyMin` and `alertLatencyMedianMin` (minutes from eBay listing to alert), `dealsByFamily`, `alertsByFamily`.

## Flipper Deals page (`api/_lib/flipper.js`)
Built only from saved listings (no credits). A listing must be 10%+ under its model's used market (median of saved used listings) unless the section says otherwise.

| Section | Rule |
|---|---|
| `ddr4` DDR4 8GB sticks | 3000MHz+, ≤ $65 per 2×8GB; no ECC/server; lots counted per 2-stick kit (BULK tag) |
| `nvme500` 500GB NVMe | NVMe only (no SATA M.2) |
| `bulkram` Bulk DDR4 lots | 4+ DDR4 8GB sticks 3000MHz+, under $60 per 2 sticks |
| `bulkssd` Bulk SSD lots | 2+ same-size drives, 450GB+ each, under $60 per drive |
| `cases` RGB cases | ≤ $52, RGB, Micro-ATX or larger, no open-air / test bench / Mini-ITX; never alerts |
| `whitecases` White ARGB cases | ≤ $70, white, ARGB fans included, Micro-ATX+ |
| `psunew` New PSUs | under $45, 550–750W, 80+ rated desktop units |
| `psu` PSUs | 550–750W Bronze/Gold first |
| `ryzen` Ryzen CPUs | under $65, appeal per dollar; no AM5 |
| `mobo` Motherboards | used ≤ $150, 10%+ under that board type's market, 5 per type; no AM5 |
| `gpu` GPUs | ranked by buyer appeal² ÷ price, 4 per model |
| `combos` Newegg combos | real combo discount ≥ $10, every paid item a flip part; RAM combos only at 20%+ savings; no AM5 |

Bulk cards show per-unit cost after the lot's shipping and Florida sales tax.

## Listing filters (everywhere)
Code: `api/_lib/matching.js`, `shared/*`. Buy It Now only (no auctions), US sellers and USD only, eBay category-limited searches, seller photo only (no stock images), delivery ZIP 32832 for calculated shipping (unknown shipping is estimated by part type and labeled "est."). Rejected: for-parts/broken, box-only, accessories (fans, heatsinks, bridges, risers, cables, case-fan packs), laptops and laptop parts (incl. SODIMM/CAMM RAM by part number), whole PCs, bare PCBs, chargers / OEM / server PSUs, rackmount cases and test benches, portable monitors, Mercari. Duplicates (same store + title + price, or same eBay item ID) are merged.
