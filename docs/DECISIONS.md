# Decisions

Why things are the way they are. Read before reversing one; record new ones here.

| # | Decision | Why |
|---|---|---|
| 1 | Pages read saved listings (`data` branch) built by GitHub Actions; visitors never trigger paid searches | Predictable cost (Serper ≤ 60 credits/day), fast pages, works when providers are slow |
| 2 | eBay data only from the official Browse API; Google-found eBay links are not shown | eBay pages 403 server checks, so status and price can't be confirmed |
| 3 | Live eBay check (`getItem` per listing) before showing the cheapest rows and before every alert | Sold/ended listings were the top complaint; bulk `getItems` is 403 for this keyset |
| 4 | Buy It Now only, US sellers, USD prices | Auctions and converted foreign prices made fake deals |
| 5 | Store pages fetched from Vercel at fixed URLs (`/api/stores/[store]`), slow pace, stop at first captcha | Legitimate, low-rate access; no proxies, captcha solving or bot-check evasion — blocked stores stay blocked |
| 6 | Refresh runs chain themselves (`next` job dispatches the next); cron is a backup; the guard ignores runs queued over 3 h | GitHub's cron skips this repo; a stuck queued run once stopped the chain for a week |
| 7 | `data` branch is force-pushed as a single snapshot commit | Keeps the repo small; history isn't needed (Analytics stores its own history points) |
| 8 | Resale value = 35th percentile of clean used eBay asking prices (5+ listings), profit after 13% eBay fee and outbound shipping | Asking prices run above sold prices; the owner wants realistic profit, not paper margins |
| 9 | Alerts limited per family per batch and per day; ❗ great deals and price targets bypass daily limits | Variety (SSDs once flooded the feed) without missing exceptional deals |
| 10 | Quiet hours 3–8am Eastern | Owner's sleep; deals queue for the 8am batch |
| 11 | Real-time watcher polls newest eBay listings every 3 min (~2,000 calls/day, capped at 2,600) | Good deals sell within minutes; stays well under eBay's 5,000/day |
| 12 | ntfy.sh for alerts (topic overridable via secret `NTFY_TOPIC`) | Free, no account, works on the owner's phone |
| 13 | No AM5, no Intel CPUs/boards in flips; GPU alerts have no MSRP cap | Owner's flipping strategy (AM4 builds); GPUs resell on used market, not MSRP |
| 14 | Restore point branch `tomato` (56d201c) | Owner's one-word rollback |
| 15 | Project Claude plugins kept minimal: superpowers, context7, playwright at project scope; the Vercel plugin was dropped | Vercel plugin added ~6,000 always-on context tokens; Vercel's MCP server (OAuth) covers deploy inspection without that cost |
| 16 | Project knowledge lives in `CLAUDE.md` (short) + `docs/*.md` (read on demand) | Survives container resets and new sessions without loading everything every time |
| 17 | Five alert tiers drive ntfy priority and order (PR #53 rules, Dec 13 2026) | Owner wants to see at a glance how good a deal is and only be woken for the best |
| 18 | Rules from parallel sessions are merged by hand onto main, never by blind merge; `DEAL_RULES.md` is updated in the same PR | Two sessions changed the same guard and rules; docs had drifted from intent |
| 19 | GPUs $120–$250 are judged against launch MSRP, not the used market (owner, Dec 19 2026); other GPU prices keep the used-market rule (#13). Cards above their used resale value are still skipped | Used GPU prices run far above MSRP (Dec 2026). The used-price guard stops old cards (GTX 10-series) that are far under MSRP but cost more than they resell for |
