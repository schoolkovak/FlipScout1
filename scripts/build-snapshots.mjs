#!/usr/bin/env node
// Background listing builder (run by .github/workflows/snapshots.yml).
//
// Like PCTechSniper: listings are gathered on a schedule and saved, and every
// visitor reads the saved copy. Nobody's page view ever spends API credits.
//
//   node scripts/build-snapshots.mjs --site=https://flip-scout-ebon.vercel.app --data=snapdata --budget=60
//
// - Free official APIs (eBay Browse, Best Buy), when the site has keys:
//   every model, every run.
// - Paid store search (Serper credits): a few models per run, flipper
//   favorites first, never more than --budget credits per UTC day.
// - Store-page matches are saved in links.json and reused for free.
// Output: <data>/models/<slug>.json, <data>/links.json, <data>/state.json
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { PART_GROUPS } from "../shared/partCatalog.js";
import { modelSlug } from "../api/_lib/snapshots.js";
import { buildMarket, rankDeals, shippingFields, qualifyOffers } from "../api/_lib/market.js";
import { normalizeListingText, evaluateListing } from "../api/_lib/matching.js";
import { findGreatDeals, sendAlerts, recentAlerts, keepPrices, inQuietHours } from "./deal-alerts.mjs";
import { flipperSection, FLIPPER_SECTIONS } from "../api/_lib/flipper.js";
import { readdirSync } from "node:fs";
import { neweggListings, fetchNeweggCombos, NEWEGG_PROVIDER } from "./newegg.mjs";
import { amazonListings, AMAZON_PROVIDER } from "./amazon.mjs";
import { aliexpressListings, ALIEXPRESS_PROVIDER } from "./aliexpress.mjs";

const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v ?? "1"]; }));
const SITE = (args.site || "https://flip-scout-ebon.vercel.app").replace(/\/$/, "");
const DATA = args.data || "snapdata";
const DAILY_BUDGET = Math.max(0, Number(args.budget ?? 60));
const MAX_PAID_PER_RUN = Math.max(0, Number(args["max-paid"] ?? 6));
const CREDITS_PER_MODEL_GUESS = 12; // worst case for one snapshot-mode search
const PAID_STALE_H = { priority: 48, normal: 24 * 7 };
const FREE_STALE_H = 2.5; // eBay allows 5,000 calls/day: ~200 models every 2.5 h ≈ 2,000 + live stock checks
const RUN_LIMIT_MS = Number(args["time-limit"] ?? 20 * 60 * 1000);
// Newegg store pages (free, read politely one at a time): each model about
// every 6 hours, at most NEWEGG_PER_RUN models per run.
const NEWEGG_STALE_H = 6;
const NEWEGG_PER_RUN = Number(args["newegg-per-run"] ?? 30);
const NEWEGG_GAP_MS = 4000;
// Newegg answers this runner with HTTP 403 most of the time: after a block,
// leave Newegg alone for 12 hours instead of failing 5 requests every run.
const NEWEGG_BLOCK_H = 12;
const blockedError = msg => /captcha|blocked|HTTP 403|HTTP 429/.test(msg);
// Deal watcher: every 3 minutes, the newest eBay listings per part type
// (one eBay call each) are checked against the saved used markets and good
// deals are pushed right away. The CORE types (GPUs, bulk RAM, AM4 CPUs) are
// read every cycle; the others take turns, 4 per cycle (each every ~9 min).
// 7 calls / 3 min while the watcher runs (~43 of every 60 min), 15-minute
// cycles overnight ≈ 2,000 eBay calls a day; with the refresh (~2,000) that
// stays under eBay's 5,000/day. Past WATCH_DAILY_CAP calls in a day (UTC),
// the watcher drops back to 2 rotating searches per cycle.
const WATCH_GAP_MS = Number(args["watch-gap-s"] ?? 180) * 1000;
// 3am-8am Eastern no alerts go out, so the watcher only checks every 15
// minutes (new listings are still saved and alert in the 8am batch).
const QUIET_WATCH_GAP_MS = 15 * 60 * 1000;
// Overnight the free refresh only re-checks models older than 6 hours.
const QUIET_FREE_STALE_H = 6;
// watch type (see api/deals/search.js) -> catalog part group it's matched against
// gpu searches eBay's whole graphics card category (every new GPU listing),
// so the old rtx / radeon / gtx / rx keyword searches (gpu2-5) are gone and
// their calls go to the other part types (Dec 26 2026).
export const WATCH_TYPES = { gpu: "gpu", ramlot: "ram", cpu: "cpu", ssd: "ssd", mobo: "motherboard", ram: "ram", psu: "psu", case: "case", ssd2: "ssd", mobo2: "motherboard", mobo3: "motherboard" };
export const WATCH_PER_CYCLE = 4;
export const WATCH_DAILY_CAP = 2600;
export const WATCH_CORE = ["gpu", "ramlot", "cpu"];
const WATCH_ROTATE = Object.keys(WATCH_TYPES).filter(t => !WATCH_CORE.includes(t));
// While eBay answers 429 (too many requests), each watcher cycle makes one
// probe search instead of 7, until a search works again (Dec 25 2026: the
// watcher kept sending ~105 refused calls a run for hours).
export const EBAY_LIMIT_H = 1;
export const watchTypesNow = (types, ebayLimited) => ebayLimited ? types.slice(0, 1) : types;
export const isRateLimited = msg => /HTTP 429|too many requests|rate-limited/i.test(String(msg || ""));
export const watchTypesFor = (cycle, perCycle = WATCH_PER_CYCLE) => [...WATCH_CORE, ...Array.from({ length: perCycle }, (_, i) => WATCH_ROTATE[(cycle * perCycle + i) % WATCH_ROTATE.length])];
// Amazon search pages: gentler still (each model about every 8 hours).
const AMAZON_STALE_H = 20;
const AMAZON_PER_RUN = Number(args["amazon-per-run"] ?? 10);
const AMAZON_GAP_MS = Number(args["aliexpress-gap-s"] ?? 240) * 1000;
// AliExpress (US warehouses only): it asks for a captcha after ~5 quick
// searches, so only a few models per run (priority models first).
const ALIEXPRESS_STALE_H = 20;
const ALIEXPRESS_PER_RUN = Number(args["aliexpress-per-run"] ?? 10);
const ALIEXPRESS_GAP_MS = Number(args["aliexpress-gap-s"] ?? 240) * 1000;
const STORE_PROVIDERS = new Set([NEWEGG_PROVIDER, AMAZON_PROVIDER, ALIEXPRESS_PROVIDER]);

// Parts a gaming-PC flipper buys and sells most: refreshed first.
// (Flipper Deals sections are built from these too.)
const PRIORITY = [
  "GTX 1660 Super", "GTX 1660 Ti", "RTX 3060 12GB", "16GB DDR4 3200", "500GB NVMe SSD", "Ryzen 5 3600", "650W PSU",
  "RGB gaming PC case", "ARGB PC case", "White PC case", "White ARGB PC case", "White Micro ATX ARGB case", "8GB DDR4 RAM lot", "SSD lot", "ATX mid tower PC case", "Micro ATX PC case", "RTX 3060 Ti", "RTX 3070", "RTX 2060", "Ryzen 5 2600", "Ryzen 5 5600", "8GB DDR4 3200",
  "650W 80+ Gold PSU", "550W PSU", "GTX 1660", "RX 6600", "RX 580 8GB", "RX 5700 XT", "Ryzen 5 3500X", "Ryzen 5 5600X",
  "16GB DDR4 3600", "RTX 2060 Super", "RTX 2070 Super", "GTX 1070", "GTX 1080", "RX 6700 XT",
  "RTX 3080 10GB", "RTX 4060", "Ryzen 7 5700X", "Ryzen 7 5800X3D", "750W 80+ Gold PSU", "500GB SSD",
  "B550 AM4 motherboard", "B450 AM4 motherboard", "32GB DDR4 3200", "1TB NVMe SSD", "RTX 5070"
];

const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return d; } };
const now = () => new Date().toISOString();
const hoursSince = iso => iso ? (Date.now() - Date.parse(iso)) / 3600000 : Infinity;
const FREE_PROVIDER = /eBay Browse API|Best Buy API/;

function catalog() {
  const seen = new Map();
  for (const g of PART_GROUPS) for (const s of g.series) for (const item of s.items) if (!seen.has(item.name)) seen.set(item.name, item);
  return [...seen.values()];
}

async function getJson(url, timeoutMs = 75000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "User-Agent": "FlipScout-snapshot-builder" } });
  if (!r.ok) throw new Error("HTTP " + r.status + " for " + url);
  return r.json();
}

function liveUrl(item, free) {
  const qs = new URLSearchParams({ q: item.query, category: item.category, condition: "any", msrp: String(item.msrp || 0), live: "1" });
  if (free) qs.set("free", "1");
  return SITE + "/api/deals/search?" + qs;
}

// Merged sets (fresh free-API listings + kept store listings) are cleaned the
// way the site cleans a live search: one entry per eBay item / per identical
// store offer, and every price includes shipping (stated or estimated).
function cleanMerged(items, item) {
  const seen = new Set();
  const out = [];
  for (const x of items) {
    const ebayId = String(x.url || "").match(/\/itm\/(?:[^/?#]+\/)?(\d{9,15})/)?.[1];
    const keys = [ebayId ? "ebay:" + ebayId : null, (x.marketplace || "") + "|" + normalizeListingText(x.title) + "|" + Math.round(Number(x.itemPrice) || 0)].filter(Boolean);
    if (keys.some(k => seen.has(k))) continue;
    // Kept listings from earlier runs must still pass today's filters.
    if (!evaluateListing({ title: x.title, query: item.query, category: item.category }).ok) continue;
    keys.forEach(k => seen.add(k));
    const y = ebayId ? { ...x, url: "https://www.ebay.com/itm/" + ebayId } : { ...x };
    if (!y.shippingKnown && y.shippingEstimated === undefined) Object.assign(y, shippingFields(y, y.marketplace, item.category));
    out.push(y);
  }
  return out;
}

// Re-rank a merged listing set the same way the site does.
function rerank(items, item) {
  items = cleanMerged(items, item);
  const market = buildMarket(items);
  const ranked = rankDeals(items, market, { query: item.query, msrp: item.msrp || 0, sortBy: "lowest" });
  return { market, ranked };
}

// Up to 200 listings per model, cheapest first — plus up to 40 more from
// stores other than eBay, so new store stock still shows on models with
// hundreds of cheaper used eBay listings.
function capResults(ranked) {
  const top = ranked.slice(0, 200);
  const extra = ranked.slice(200).filter(x => x.marketplace !== "ebay").slice(0, 40);
  return [...top, ...extra];
}

// Each save adds a point to the model's price history (lowest new / used /
// overall price), so the model page can chart prices without new searches.
function saveModel(item, payload, { history: addPoint = true } = {}) {
  const file = join(DATA, "models", modelSlug(item.name) + ".json");
  const { credits, resolved, sources, ...rest } = payload;
  const prev = readJson(file, null);
  const low = list => list.length ? Math.min(...list.map(x => x.totalPrice)) : null;
  const res = rest.results || [];
  const point = { at: rest.searchedAt || now(), low: low(res), newLow: low(res.filter(x => x.condition === "new")), usedLow: low(res.filter(x => x.condition !== "new")), usedMed: rest.market?.conditionMedians?.used ?? null };
  const history = [...(prev?.history || []), ...(addPoint ? [point] : [])].filter(p => p.low != null).slice(-90);
  writeFileSync(file, JSON.stringify({ model: item.name, query: item.query, category: item.category, msrp: item.msrp || 0, ...rest, history }));
}

// Analytics page data (one small file, rebuilt after each refresh): what is
// tracked, where prices moved, where the flip margins are, price histories.
export async function buildAnalytics(models, state, deals, dataDir = DATA) {
  const ts = Date.now();
  const totals = { models: 0, listings: 0, byStore: {}, byCondition: { new: 0, used: 0 } };
  const groups = {}, movers = [], margins = [], trends = [];
  const prio = new Set(PRIORITY);
  const groupOf = new Map();
  for (const g of PART_GROUPS) for (const s of g.series) for (const i of s.items) if (!groupOf.has(i.name)) groupOf.set(i.name, g.label || g.id);
  const lowAt = (hist, hoursAgo, field) => {
    const cutoff = ts - hoursAgo * 3600000;
    const older = hist.filter(p => Date.parse(p.at) <= cutoff && p[field] != null);
    return older.length ? older[older.length - 1][field] : null;
  };
  for (const item of models) {
    const snap = readJson(join(dataDir, "models", modelSlug(item.name) + ".json"), null);
    const res = snap?.results || [];
    if (!res.length) continue;
    totals.models++; totals.listings += res.length;
    const g = groupOf.get(item.name) || "Other";
    (groups[g] ||= { models: 0, listings: 0 }).models++; groups[g].listings += res.length;
    for (const x of res) {
      totals.byStore[x.source || "Other"] = (totals.byStore[x.source || "Other"] || 0) + 1;
      totals.byCondition[x.condition === "new" ? "new" : "used"]++;
    }
    const hist = (snap.history || []).filter(p => p.low != null);
    // Typical used price when recorded (one odd listing can't swing it),
    // else the lowest used / lowest price.
    const field = hist.filter(p => p.usedMed != null).length >= 2 ? "usedMed" : hist.some(p => p.usedLow != null) ? "usedLow" : "low";
    const nowLow = hist.length ? hist[hist.length - 1][field] : null;
    for (const [h, key] of [[24, "d1"], [24 * 7, "d7"]]) {
      const was = lowAt(hist, h, field);
      if (nowLow && was) movers.push({ model: item.name, group: g, window: key, was, now: nowLow, pct: Math.round((nowLow - was) / was * 1000) / 10, basis: field === "usedMed" ? "used median" : field === "usedLow" ? "lowest used" : "lowest" });
    }
    const usedMed = snap.market?.conditionMedians?.used;
    const usedN = snap.market?.byCondition?.used || 0;
    // Cheapest used listing that isn't a bait price (>= 50% of the used median).
    const cheapest = res.filter(x => x.condition !== "new" && usedMed && x.totalPrice >= usedMed * 0.5)
      .reduce((m, x) => (x.totalPrice < (m?.totalPrice ?? Infinity) ? x : m), null);
    if (usedMed && usedN >= 5 && cheapest && cheapest.totalPrice < usedMed) {
      margins.push({ model: item.name, group: g, market: Math.round(usedMed * 100) / 100, cheapest: cheapest.totalPrice, margin: Math.round((usedMed - cheapest.totalPrice) * 100) / 100, pct: Math.round((usedMed - cheapest.totalPrice) / usedMed * 100), url: cheapest.url, source: cheapest.source, title: cheapest.title, usedComps: usedN });
    }
    if (prio.has(item.name) && hist.length >= 2) trends.push({ model: item.name, group: g, msrp: item.msrp || 0, points: hist.slice(-60).map(p => [p.at, p.usedLow ?? null, p.newLow ?? null, p.usedMed ?? null]) });
  }
  const pick = (w, dir) => movers.filter(m => m.window === w && (dir < 0 ? m.pct < 0 : m.pct > 0)).sort((a, b) => dir * (b.pct - a.pct)).slice(0, 12);
  const sections = {};
  for (const d of deals) sections[d.section] = (sections[d.section] || 0) + 1;
  return {
    updatedAt: now(), totals, groups,
    drops: { d1: pick("d1", -1), d7: pick("d7", -1) }, rises: { d1: pick("d1", 1), d7: pick("d7", 1) },
    margins: margins.sort((a, b) => b.margin - a.margin).slice(0, 20),
    deals: { count: deals.length, bySection: sections, top: deals.slice(0, 8).map(d => ({ title: d.title, price: d.price, market: d.market, underPct: d.underPct, profit: d.profit, url: d.url, model: d.model, image: d.image || null })) },
    alertsSent: (state.alerted || []).length,
    runs: (state.runs || []).slice(0, 24).map(r => ({ at: r.at, free: r.free || 0, newegg: r.newegg || 0, amazon: r.amazon || 0, aliexpress: r.aliexpress || 0, alerts: r.alerts || 0 })),
    trends
  };
}

async function pool(list, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, list.length) }, async () => { while (i < list.length) await fn(list[i++]); }));
}

async function main() {
  const started = Date.now();
  mkdirSync(join(DATA, "models"), { recursive: true });
  const state = readJson(join(DATA, "state.json"), { models: {}, runs: [] });
  const links = readJson(join(DATA, "links.json"), {});
  const today = now().slice(0, 10);
  if (state.day !== today) { state.day = today; state.creditsToday = 0; state.watchCallsToday = 0; }
  state.totalCredits ||= 0;

  const sources = await getJson(SITE + "/api/sources").catch(() => ({ sources: [] }));
  const connected = id => (sources.sources || []).some(s => s.id === id && s.status === "Connected");
  const freeApis = connected("ebay") || connected("bestbuy");
  const paidOk = connected("serper") || connected("searchapi");
  const models = catalog();
  const log = { at: now(), free: 0, paid: 0, credits: 0, errors: [] };
  console.log(`site ${SITE} | free APIs: ${freeApis} | paid search: ${paidOk} | credits today ${state.creditsToday}/${DAILY_BUDGET}`);

  const existing = item => readJson(join(DATA, "models", modelSlug(item.name) + ".json"), null);

  // "--only=aliexpress": the slow AliExpress pass that runs while the refresh
  // chain waits between runs (see snapshots.yml) — nothing else.
  const slowAli = args.only === "aliexpress";
  log.job = slowAli ? "watch" : "refresh";
  if (process.env.GITHUB_SHA) log.sha = process.env.GITHUB_SHA.slice(0, 7);
  // Alert outcomes, kept apart: sent, ntfy failed (retried later), deferred
  // by a failed live check (retried later), held by quiet hours.
  const countAlertOutcome = r => {
    if (r.sent?.length) state.lastAlertAt = now();
    if (r.failed) log.alertFailures = (log.alertFailures || 0) + r.failed;
    if (r.verifyError) { log.verifyFailures = (log.verifyFailures || 0) + 1; log.errors.push("live check: " + r.verifyError); }
    if (r.deferred) log.alertsDeferred = (log.alertsDeferred || 0) + r.deferred;
    if (r.quiet) log.alertsQuiet = (log.alertsQuiet || 0) + r.candidates;
    if (r.error) log.errors.push("alerts: " + r.error);
  };
  // Outage visibility: the first refresh after a gap of 2+ hours says so on
  // the phone (a stopped scanner can't report itself; this is the recovery
  // notice, the watchdog workflow is the outage side).
  const gapH = hoursSince(state.updatedAt);
  if (!slowAli && process.env.NTFY_TOPIC && gapH > 2 && gapH < 24 * 30) {
    log.resumedAfterH = Math.round(gapH * 10) / 10;
    if (!inQuietHours(new Date())) await fetch("https://ntfy.sh/" + encodeURIComponent(process.env.NTFY_TOPIC), { method: "POST", signal: AbortSignal.timeout(15000), headers: { Title: "FlipScout scanner resumed", Tags: "warning", Priority: "default" }, body: `No scan results for ${log.resumedAfterH} h (last data ${state.updatedAt}). Catching up now: every model is refreshed and saved deals are re-checked.` }).catch(e => log.errors.push("resume notice: " + e.message));
  }

  // 1. Free refresh (eBay / Best Buy official APIs): every model.
  if (freeApis && !slowAli) {
    const force = args["force-free"] === "1";
    const staleH = inQuietHours(new Date()) ? QUIET_FREE_STALE_H : FREE_STALE_H;
    const due = models.filter(m => force || hoursSince(state.models[m.name]?.freeAt) > staleH);
    await pool(due, 6, async item => {
      if (Date.now() - started > RUN_LIMIT_MS * 0.8) return;
      try {
        const data = await getJson(liveUrl(item, true));
        const fresh = (data.results || []).filter(x => FREE_PROVIDER.test(x.provider || ""));
        const old = existing(item);
        const kept = (old?.results || []).filter(x => !FREE_PROVIDER.test(x.provider || ""));
        const merged = [...fresh, ...kept];
        if (!merged.length) return;
        const { market, ranked } = rerank(merged, item);
        const payload = { ...(old || data), available: true, searchedAt: now(), market, resultCount: ranked.length, results: capResults(ranked), providers: data.providers, coverage: data.coverage };
        saveModel(item, payload);
        (state.models[item.name] ||= {}).freeAt = now();
        state.models[item.name].count = ranked.length;
        log.free++;
      } catch (e) { log.errors.push(item.name + ": " + e.message); }
    });
  }

  // 1b. Newegg store listings (new, open-box and refurbished stock — often
  // cheaper than used for cases, PSUs, coolers...). Priority models first.
  if (args.newegg !== "0") {
    const prio = new Set(PRIORITY);
    const neweggPaused = hoursSince(state.neweggBlockedAt) < NEWEGG_BLOCK_H;
    const due = models
      .map(m => ({ m, age: hoursSince(state.models[m.name]?.neweggAt), p: prio.has(m.name) }))
      .filter(x => !slowAli && !neweggPaused && (args["force-free"] === "1" || x.age > NEWEGG_STALE_H))
      .sort((a, b) => (b.p - a.p) || (b.age - a.age))
      .slice(0, NEWEGG_PER_RUN).map(x => x.m);
    let fails = 0;
    for (const item of due) {
      if (Date.now() - started > RUN_LIMIT_MS * 0.9 || fails >= 5) break;
      try {
        const fresh = await neweggListings(item, { site: SITE });
        const old = existing(item);
        const kept = (old?.results || []).filter(x => x.provider !== NEWEGG_PROVIDER);
        const merged = [...fresh, ...kept];
        const st = (state.models[item.name] ||= {});
        st.neweggAt = now(); st.newegg = fresh.length;
        fails = 0;
        log.newegg = (log.newegg || 0) + 1;
        if (merged.length && (fresh.length || old?.results?.some(x => x.provider === NEWEGG_PROVIDER))) {
          const { market, ranked } = rerank(merged, item);
          saveModel(item, { ...(old || {}), available: true, searchedAt: old?.searchedAt || now(), market, resultCount: ranked.length, results: capResults(ranked) });
        }
      } catch (e) {
        fails++; log.errors.push("newegg " + item.name + ": " + e.message);
        if (blockedError(e.message)) { state.neweggBlockedAt = now(); break; }
        // Count it as checked so the next run moves on to other models.
        (state.models[item.name] ||= {}).neweggAt = now();
      }
      await new Promise(r => setTimeout(r, NEWEGG_GAP_MS));
    }
    if (log.newegg) console.log(`newegg: ${log.newegg} models checked`);
    // Amazon and AliExpress: same idea, fewer pages per run, gentler pace;
    // each store stops for this run at its first captcha / block.
    const storePass = async ({ key, provider, listings, perRun, staleH, gapMs }) => {
      if (args[key] === "0") return;
      const due = models
        .map(m => ({ m, age: hoursSince(state.models[m.name]?.[key + "At"]), p: prio.has(m.name) }))
        .filter(x => x.age > staleH)
        .sort((a, b) => (b.p - a.p) || (b.age - a.age))
        .slice(0, perRun).map(x => x.m);
      for (const item of due) {
        if (Date.now() - started > RUN_LIMIT_MS * 0.9) break;
        try {
          const fresh = await listings(item);
          const old = existing(item);
          const kept = (old?.results || []).filter(x => x.provider !== provider);
          const st = (state.models[item.name] ||= {});
          st[key + "At"] = now(); st[key] = fresh.length;
          log[key] = (log[key] || 0) + 1;
          if (fresh.length || old?.results?.some(x => x.provider === provider)) {
            const { market, ranked } = rerank([...fresh, ...kept], item);
            saveModel(item, { ...(old || {}), available: true, searchedAt: old?.searchedAt || now(), market, resultCount: ranked.length, results: capResults(ranked) });
          }
        } catch (e) { log.errors.push(key + " " + item.name + ": " + e.message); if (/captcha|blocked|HTTP 50|HTTP 429|HTTP 403/.test(e.message)) break; }
        await new Promise(r => setTimeout(r, gapMs));
      }
      if (log[key]) console.log(`${key}: ${log[key]} models checked`);
    };
    // Amazon and AliExpress block quick repeat searches (503 / captcha), so
    // they are never rushed: only in the slow pass between refreshes, one
    // search every few minutes, the two stores alternating.
    // Real-time deal watcher (runs alongside the slow lane between refreshes).
    const watchLoop = async () => {
      const topic = process.env.NTFY_TOPIC || "";
      if (!topic || args.watch === "0") return;
      const seen = new Set(state.watchSeen || []);
      const byGroup = Object.fromEntries(PART_GROUPS.map(g => [g.id, [...new Map(g.series.flatMap(x => x.items).map(i => [i.name, i])).values()]]));
      const verify = async urls => {
        const live = new Map();
        for (let i = 0; i < urls.length; i += 20) {
          log.checkCalls = (log.checkCalls || 0) + 1;
          const r = await getJson(SITE + "/api/deals/search?q=check&check=" + encodeURIComponent(urls.slice(i, i + 20).join(",")), 45000);
          if (!r.checked && r.error) throw new Error("eBay live check failed: " + r.error);
          for (const x of r.live || []) live.set(x.url, x.totalPrice);
        }
        return live;
      };
      // Metrics per watch type: listings seen, matched to a catalog model,
      // alerts sent, and minutes from eBay listing time to the alert.
      const byType = (log.watchByType ||= {});
      const latency = (log.alertLatencyMin ||= []);
      // Each search's new listings are checked and alerted right away (not
      // after the whole cycle), so a GPU found by the first search doesn't
      // wait for the other four.
      const processType = async (type, fresh) => {
        const m = (byType[type] ||= { seen: 0, matched: 0, alerts: 0 });
        m.seen += fresh.length;
        log.watched = (log.watched || 0) + fresh.length;
        if (!fresh.length) return;
        // Put each new listing under every catalog model it really matches.
        const overlay = new Map(), newUrls = new Set();
        for (const { o, group } of fresh) for (const item of byGroup[group] || []) {
          const { items } = qualifyOffers([o], { query: item.query, category: item.category, msrp: item.msrp || 0, condition: "any" });
          if (!items.length) continue;
          const path = "models/" + modelSlug(item.name) + ".json";
          const snap = overlay.get(path)?.snap || existing(item) || { results: [] };
          overlay.set(path, { item, snap: { ...snap, results: [...items, ...(snap.results || []).filter(x => x.url !== items[0].url)] } });
          newUrls.add(items[0].url);
        }
        if (!newUrls.size) return;
        m.matched += newUrls.size;
        const read = async p => overlay.get(p)?.snap || readJson(join(DATA, p), null);
        const deals = (await findGreatDeals(DATA, { read })).filter(d => newUrls.has(d.key));
        if (deals.length) {
          const r = await sendAlerts(deals, { topic, alerted: state.alerted || [], alertedPrices: state.alertedPrices || {}, recent: state.alertLog || [], verify });
          countAlertOutcome(r);
          state.alerted = [...r.sent, ...(state.alerted || [])].slice(0, 2000);
          state.alertedPrices = keepPrices({ ...(state.alertedPrices || {}), ...r.prices }, state.alerted);
          state.alertLog = recentAlerts([...(state.alertLog || []), ...r.log]);
          log.watchAlerts = (log.watchAlerts || 0) + r.sent.length;
          m.alerts += r.sent.length;
          for (const d of deals) if (r.sent.includes(d.key) && d.freshness) latency.push(Math.round((Date.now() - Date.parse(d.freshness)) / 60000));
          if (r.sent.length) console.log(`watcher (${type}): ${r.sent.length} new deal alert(s) sent`);
        }
        // Keep the new listings so the site shows them too.
        for (const { item, snap } of overlay.values()) {
          const { market, ranked } = rerank(snap.results, item);
          saveModel(item, { ...snap, market, resultCount: ranked.length, results: capResults(ranked) }, { history: false });
        }
        log.watchNew = (log.watchNew || 0) + newUrls.size;
        state.lastNewListingAt = now();
      };
      let cycleNo = 0;
      let ebayLimited = hoursSince(state.ebayLimitedAt) < EBAY_LIMIT_H;
      while (Date.now() - started < RUN_LIMIT_MS - 120000) {
        const cycle = Date.now();
        for (const type of watchTypesNow(watchTypesFor(cycleNo++, (state.watchCallsToday || 0) < WATCH_DAILY_CAP ? WATCH_PER_CYCLE : 2), ebayLimited)) {
          const group = WATCH_TYPES[type], fresh = [];
          try {
            log.watchCalls = (log.watchCalls || 0) + 1;
            state.watchCallsToday = (state.watchCallsToday || 0) + 1;
            const d = await getJson(SITE + "/api/deals/search?q=watch&watch=" + type, 30000);
            // An eBay error is a failed search, never "no new listings".
            if (!d.ok) throw new Error("eBay search failed: " + (d.error || "no details"));
            const ids = new Set();
            for (const o of d.offers || []) {
              const id = o.providerItemId || o.url;
              if (!id || seen.has(id) || ids.has(id)) continue;
              ids.add(id);
              // Older listings are covered by the catalog refresh + saved-data alert pass.
              if (o.freshness && hoursSince(o.freshness) > 3) continue;
              fresh.push({ o, group });
            }
            await processType(type, fresh);
            // Seen only once processed: a listing whose processing failed is retried next cycle.
            for (const id of ids) seen.add(id);
            state.lastWatchOkAt = now();
            if (ebayLimited) { ebayLimited = false; state.ebayLimitedAt = null; }
          } catch (e) {
            log.watchErrors = (log.watchErrors || 0) + 1; log.errors.push("watch " + type + ": " + e.message);
            if (isRateLimited(e.message)) { ebayLimited = true; state.ebayLimitedAt = now(); log.watchRateLimited = (log.watchRateLimited || 0) + 1; break; }
          }
        }
        state.watchSeen = [...seen].slice(-5000);
        const gap = inQuietHours(new Date()) ? QUIET_WATCH_GAP_MS : WATCH_GAP_MS;
        const left = RUN_LIMIT_MS - 120000 - (Date.now() - started);
        if (left <= 5000) break;
        await new Promise(r => setTimeout(r, Math.min(left, Math.max(5000, gap - (Date.now() - cycle)))));
      }
      if (latency.length) { const a = [...latency].sort((p, q) => p - q); log.alertLatencyMedianMin = a[Math.floor(a.length / 2)]; }
      if (log.watched) console.log(`watcher: ${log.watched} new listings seen, ${log.watchNew || 0} matched, ${log.watchAlerts || 0} alerts`);
    };

    if (slowAli) await Promise.all([
      watchLoop(),
      storePass({ key: "aliexpress", provider: ALIEXPRESS_PROVIDER, listings: aliexpressListings, perRun: ALIEXPRESS_PER_RUN, staleH: ALIEXPRESS_STALE_H, gapMs: ALIEXPRESS_GAP_MS }),
      new Promise(r => setTimeout(r, ALIEXPRESS_GAP_MS / 2)).then(() => storePass({ key: "amazon", provider: AMAZON_PROVIDER, listings: item => amazonListings(item, { site: SITE }), perRun: AMAZON_PER_RUN, staleH: AMAZON_STALE_H, gapMs: AMAZON_GAP_MS }))
    ]);

    // Newegg combo deals (Flipper Deals), about every 6 hours.
    if (!slowAli && !(hoursSince(state.neweggBlockedAt) < NEWEGG_BLOCK_H) && (args["force-free"] === "1" || hoursSince(state.combosAt) > NEWEGG_STALE_H)) {
      try {
        const combos = await fetchNeweggCombos({ site: SITE });
        if (combos.length) {
          writeFileSync(join(DATA, "combos.json"), JSON.stringify({ updatedAt: now(), combos }));
          state.combosAt = now();
          log.combos = combos.length;
          console.log(`newegg combos: ${combos.length}`);
        }
      } catch (e) { log.errors.push("newegg combos: " + e.message); if (blockedError(e.message)) state.neweggBlockedAt = now(); }
    }
  }

  // 2. Paid refresh: priority models first, then the stalest, within budget.
  if (paidOk && !slowAli) {
    const prio = new Set(PRIORITY);
    const due = models
      .map(m => ({ m, age: hoursSince(state.models[m.name]?.paidAt), p: prio.has(m.name) }))
      .filter(x => x.age > (x.p ? PAID_STALE_H.priority : PAID_STALE_H.normal))
      .sort((a, b) => (b.p - a.p) || (b.age - a.age) || PRIORITY.indexOf(a.m.name) - PRIORITY.indexOf(b.m.name))
      .map(x => x.m);
    for (const item of due) {
      if (log.paid >= MAX_PAID_PER_RUN) break;
      if (state.creditsToday + CREDITS_PER_MODEL_GUESS > DAILY_BUDGET) break;
      if (Date.now() - started > RUN_LIMIT_MS) break;
      try {
        const data = await getJson(liveUrl(item, false));
        const spent = Number(data.credits) || 0;
        state.creditsToday += spent; state.totalCredits += spent; log.credits += spent;
        Object.assign(links, data.resolved || {});
        const results = data.results || [];
        const old = existing(item);
        if (results.length || !old) {
          // Keep free-API listings from the last free run if this one lacked them.
          // (and always keep the saved Newegg listings).
          const hasFree = results.some(x => FREE_PROVIDER.test(x.provider || ""));
          const freeOld = (old?.results || []).filter(x => STORE_PROVIDERS.has(x.provider) || (!hasFree && FREE_PROVIDER.test(x.provider || "")));
          const { market, ranked } = freeOld.length ? rerank([...results, ...freeOld], item) : { market: data.market, ranked: results };
          saveModel(item, { ...data, available: ranked.length > 0, market, resultCount: ranked.length, results: capResults(ranked), searchedAt: now() });
        }
        const st = (state.models[item.name] ||= {});
        st.paidAt = now(); st.credits = spent; st.count = results.length;
        log.paid++;
        console.log(`paid ${item.name}: ${results.length} listings, ${spent} credits`);
        if (/out of credits|API key rejected/i.test(JSON.stringify(data.errors || []))) { log.errors.push("paid search stopped: " + JSON.stringify(data.errors).slice(0, 200)); break; }
      } catch (e) { log.errors.push(item.name + ": " + e.message); }
    }
  }

  // 2b. Flipper Deals show saved listings: ask eBay whether the top ones are
  // still for sale (sold out, ended, box-only → removed from the saved data).
  const checkEbay = async urls => {
    const live = new Map(), gone = new Set();
    for (let i = 0; i < urls.length; i += 20) {
      const r = await getJson(SITE + "/api/deals/search?q=check&check=" + encodeURIComponent(urls.slice(i, i + 20).join(",")), 45000);
      if (!r.checked && r.error) throw new Error("eBay live check failed: " + r.error);
      for (const x of r.live || []) live.set(x.url, x.totalPrice);
      for (const u of r.gone || []) gone.add(u);
    }
    return { live, gone };
  };
  if (freeApis && !slowAli && (log.free > 0 || log.newegg > 0 || log.amazon > 0 || log.aliexpress > 0)) {
    try {
      const read = async path => readJson(join(DATA, path), null);
      const urls = new Set();
      for (const id of Object.keys(FLIPPER_SECTIONS)) {
        const sec = await flipperSection(id, read);
        for (const x of (sec?.listings || []).slice(0, 10)) if (/ebay\.com\/itm\/\d+$/.test(x.url || "")) urls.add(x.url);
      }
      const { gone } = await checkEbay([...urls]);
      if (gone.size) {
        for (const f of readdirSync(join(DATA, "models"))) {
          const file = join(DATA, "models", f);
          const snap = readJson(file, null);
          if (!snap?.results?.some(x => gone.has(x.url))) continue;
          snap.results = snap.results.filter(x => !gone.has(x.url));
          snap.resultCount = snap.results.length;
          writeFileSync(file, JSON.stringify(snap));
        }
      }
      log.flipChecked = urls.size; log.flipGone = gone.size;
      console.log(`flipper live check: ${urls.size} eBay listings checked, ${gone.size} sold out/removed`);
    } catch (e) { log.errors.push("flipper live check: " + e.message); }
  }

  // 3. Great-deal alerts from the saved listings (no credits).
  const topic = process.env.NTFY_TOPIC || "";
  // Runs every refresh (no credits): it is also how deals held by quiet hours,
  // a failed live check or a failed ntfy request get sent later.
  if (topic && !slowAli) {
    try {
      const deals = await findGreatDeals(DATA);
      // Ask eBay (through the site) which deal listings are still for sale.
      const verify = async urls => (await checkEbay(urls)).live;
      const r = await sendAlerts(deals, { topic, alerted: state.alerted || [], alertedPrices: state.alertedPrices || {}, recent: state.alertLog || [], verify });
      const { sent, log: sentLog, candidates, quiet, prices } = r;
      countAlertOutcome(r);
      if (quiet) console.log("deal alerts: quiet hours, none sent");
      state.alerted = [...sent, ...(state.alerted || [])].slice(0, 2000);
      state.alertedPrices = keepPrices({ ...(state.alertedPrices || {}), ...prices }, state.alerted);
      // Metrics: qualifying deals and alerts per part type.
      log.dealsByFamily = deals.reduce((o, d) => (o[d.family] = (o[d.family] || 0) + 1, o), {});
      log.alertsByFamily = sentLog.reduce((o, r) => (o[r.f] = (o[r.f] || 0) + 1, o), {});
      state.alertLog = recentAlerts([...(state.alertLog || []), ...sentLog]);
      log.alerts = sent.length;
      console.log(`deal alerts: ${sent.length} sent of ${candidates} deals`);
    } catch (e) { log.errors.push("alerts: " + e.message); }
  }

  const changed = log.free > 0 || log.paid > 0 || log.newegg > 0 || log.amazon > 0 || log.aliexpress > 0 || log.combos > 0 || log.watched > 0 || log.alerts > 0 || log.watchAlerts > 0 || log.watchErrors > 0 || log.alertFailures > 0;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "changed=" + changed + "\n");
  if (!changed) { console.log("nothing to refresh this run", JSON.stringify(log)); return; }
  state.runs = [log, ...(state.runs || [])].slice(0, 30);
  state.updatedAt = now();
  try {
    const deals = await findGreatDeals(DATA).catch(() => []);
    writeFileSync(join(DATA, "analytics.json"), JSON.stringify(await buildAnalytics(models, state, deals)));
  } catch (e) { console.log("analytics: " + e.message); }
  writeFileSync(join(DATA, "state.json"), JSON.stringify(state, null, 1));
  writeFileSync(join(DATA, "links.json"), JSON.stringify(links));
  console.log(JSON.stringify(log));
}

export { catalog };
// Run only when executed directly (tests import buildAnalytics).
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) main().catch(e => { console.error(e); process.exit(1); });
