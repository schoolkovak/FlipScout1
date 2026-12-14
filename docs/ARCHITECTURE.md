# Architecture

FlipScout has three parts: a Vercel site (React UI + serverless API), a GitHub Actions builder that saves listings to the `data` branch, and ntfy phone alerts. Visitors never trigger paid searches; pages read saved data.

```
GitHub Actions "Refresh listings" (snapshots.yml)
  job build: scripts/build-snapshots.mjs
     ├─ eBay Browse API / Best Buy API (free) ── via the live site's /api/deals/search?live=1
     ├─ Serper (paid, ≤60 credits/day) ── store-page discovery only
     ├─ Newegg / Amazon ── via site /api/stores/[store] (Vercel fetches one fixed store URL)
     ├─ deal alerts (scripts/deal-alerts.mjs + scripts/xeon-deals.mjs) ── ntfy.sh
     └─ publish → `data` branch (force-pushed snapshot)
  job next: slow lane (Amazon/AliExpress) + real-time watcher (~45 min), publish,
            then dispatch the next run (self-chaining; hourly cron is a backup)

Vercel (main branch auto-deploys)
  src/ (React + Vite) ── /api/* (api/**, 60 s max) ── reads `data` via raw.githubusercontent.com
```

## Code map
| Path | Role |
|---|---|
| `src/` | UI: `App.jsx` (Browse, model pages, nav), `Flipper.jsx`, `DealHunt.jsx`, `Analytics.jsx`, `Browse.jsx`, `listingParser.js`, `pricing.js` |
| `shared/catalog.js`, `shared/partCatalog.js` | the model catalog (~200 models + searches) used by UI, API and builder |
| `shared/xeon.js`, `shared/caseAttrs.js`, `shared/dealSort.js`, `shared/sniper.js` | classifiers and sorting shared by UI and server |
| `api/deals/search.js` | live search entry point; `?live=1` (builder), `?watch=<type>` (watcher: newest eBay BIN listings) |
| `api/_lib/matching.js` | listing → model matcher and junk filters (laptops, boxes, accessories, for-parts…) |
| `api/_lib/market.js` | provider calls (eBay Browse, Best Buy, Serper…) |
| `api/_lib/verify.js` | eBay live check, one `getItem` per listing (bulk `getItems` is 403 for this keyset) |
| `api/_lib/snapshots.js` | reads saved data (`SNAPSHOT_BASE_URL`, default raw.githubusercontent `data` branch) |
| `api/_lib/flipper.js`, `api/flipper/index.js` | Flipper Deals sections (`FLIPPER_SECTIONS`) |
| `api/stores/[store].js`, `api/_lib/stores.js` | fetches one Amazon/Newegg search page from Vercel (fixed URLs, not a proxy) |
| `api/analytics.js`, `api/_lib/health.js` | serves `analytics.json`; `?health=1` = scanner health from `state.json` |
| `scripts/build-snapshots.mjs` | the builder: refresh, store lanes, watcher, publish metrics to `state.json` |
| `scripts/deal-alerts.mjs` | alert rules, ranking, limits, quiet hours, ntfy send |
| `scripts/xeon-deals.mjs` | Xeon / X99 alert sections |
| `scripts/newegg.mjs`, `amazon.mjs`, `aliexpress.mjs` | store page readers |
| `server/index.js` | local dev server that mounts the same API handlers |

## Data (`data` branch, written only by the workflow)
- `models/<slug>.json` — saved listings per model (`results`, timestamps).
- `state.json` — per-model refresh times, credits, alert history (`alerted` IDs, `alertedPrices`, `alertLog` for daily limits), run log with metrics (`watchByType`, `alertLatencyMin`, `alertLatencyMedianMin`, `dealsByFamily`, `alertsByFamily`, `watchErrors`, `verifyFailures`, `alertFailures`, `alertsDeferred`, `alertsQuiet`, `job`, `sha`, errors), `updatedAt`, `lastWatchOkAt`, `lastNewListingAt`, `lastAlertAt`.
- `links.json` (cached store-page matches), `combos.json` (Newegg combos), `analytics.json` (Analytics page), `vercel.json` (disables Vercel deploys of this branch).

## Request flows
- **Browse / model page:** UI → `/api/parts/*` or `/api/deals/search` → saved model JSON; the cheapest eBay rows are live-checked (`verify.js`) before display.
- **Flipper Deals:** `/api/flipper?section=<id>` → saved data only → per-section rules (`DEAL_RULES.md`). Each section fails on its own.
- **Alerts:** after each refresh and each watcher cycle, `findGreatDeals()` + Xeon sections → rules → live eBay check → limits → ntfy. History in `state.json` prevents repeats.
- **Watcher:** every ~3 min (15 min in quiet hours) `/api/deals/search?watch=<type>` (newest-first eBay; 3 core + 4 rotating searches, see `DEAL_RULES.md`); new matches are saved and alerted at once.

## External services
eBay Browse API (free, ~5,000 calls/day limit), Best Buy API (optional), Serper (paid, Google Shopping), ntfy.sh (alerts), GitHub (Actions + `data` branch), Vercel (hosting). Keys: see `.env.example` and `DEPLOYMENT.md`.
