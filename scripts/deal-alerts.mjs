// Deal alerts (ntfy push to the phone), computed from saved listings after
// each refresh and from the real-time watcher's new listings. No API credits.
// Rules (Dec 2026, see docs/DEAL_RULES.md):
//   * general deals: 20%+ under a realistic resale value (35th percentile of
//     clean used eBay listings) and $12+ profit / 12%+ return after eBay's
//     13% fee and shipping it out
//   * SSDs: NVMe 500GB <= $40, 1TB <= $90, 2TB <= $180; SATA under $50 (per drive)
//   * RAM: bulk only (4+ desktop DDR4 sticks, 3000MHz+), under $59 per 16GB
//   * CPUs: AM4 Ryzen under $100 (no Ryzen 3, no 1600); boards: AM4 only,
//     AM4 boards under $70; no RX 5500 XT; 650W PSUs under $32
//   * no junk / locked / for-parts listings, no risky sellers
// Deals are ranked by value (newest first on ties) and mixed across part
// types, best tier first. Notification: "Tier N: <part> <price>" title, price vs
// resale, listing date/time.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { flipperSection, FLIPPER_SECTIONS, isAm5, ssdLotInfo, singleFanGpu, SKIP_GPU, inGpuMsrpBand, GPU_SKIP_OVER_USED } from "../api/_lib/flipper.js";
import { normalizeListingText } from "../api/_lib/matching.js";
import { modelPath } from "../api/_lib/snapshots.js";
import { PART_GROUPS } from "../shared/partCatalog.js";
import { classifyXeon } from "../shared/xeon.js";
import { xeonSections, XEON_SECTIONS, XEON_GREAT_PCT, XEON_GREAT_PROFIT } from "./xeon-deals.mjs";

// ---- Alert rules (Natalie, Dec 2026) --------------------------------------
// A general deal must be at least ALERT_MIN_PCT under its model's used market
// AND make MIN_ITEM_PROFIT per item after eBay's selling fee (SELL_FEE).
// 10% under was too loose: most of the old alerts were ordinary prices.
export const ALERT_MIN_PCT = 20;
export const SELL_FEE = 0.13;
export const MIN_ITEM_PROFIT = 12;
// …and at least this return on what you pay (a $30 profit on a $400 card
// ties up a lot of money for little).
export const MIN_ROI = 0.12;
export const enoughProfit = (itemProfit, price) => itemProfit >= Math.max(MIN_ITEM_PROFIT, price * MIN_ROI);
// What it costs to ship one item to your buyer when you resell it.
export const SHIP_OUT = { gpu: 12, mobo: 12, cpu: 5, psu: 15, case: 20, ssd: 4, ram: 2.5, target: 10 };
// Profit per item if resold at the used-market price, after eBay's fee and
// shipping it out.
export const netProfit = (market, price, family) => Math.round((market * (1 - SELL_FEE) - (SHIP_OUT[family] || 0) - price) * 100) / 100;
// Realistic resale price: eBay asking prices run above what things sell for
// (sold prices aren't available from eBay's free API), so a model's resale
// value is the 35th percentile of its clean used eBay listings, not the median.
export const RESALE_PCTL = 0.35;
export const resaleValue = prices => { const a = prices.filter(n => n > 0).sort((p, q) => p - q); return a.length >= 5 ? a[Math.floor((a.length - 1) * RESALE_PCTL)] : null; };
const MAX_PER_RUN = 15;
// Variety: sections of the same part type share one family. Each family gets
// at most perRun alerts per batch and perDay per 24 h (great deals still go
// through once a family's day is used up). GPUs and bulk RAM get more room;
// SSDs (which used to flood the feed) get less.
const FAMILY = { gpumsrp: "gpu", ddr4: "ram", bulkram: "ram", ramlot: "ram", eccram: "ram", ssd: "ssd", nvme500: "ssd", bulkssd: "ssd", psu: "psu", psunew: "psu", ryzen: "cpu", cpus: "cpu", xeoncpu: "cpu", whitecases: "case" };
export const familyOf = sectionId => FAMILY[sectionId] || sectionId;
export const FAMILY_LIMITS = { gpu: { perRun: 3, perDay: 14 }, rtx: { perRun: 3, perDay: 14 }, ram: { perRun: 3, perDay: 12 }, ssd: { perRun: 2, perDay: 6 } };
const DEFAULT_LIMIT = { perRun: 2, perDay: 6 };
const limitOf = family => FAMILY_LIMITS[family] || DEFAULT_LIMIT;
// Ranking: each alert already picked from a family costs the next one from
// that family this many points, so a batch mixes part types.
const FAMILY_PENALTY = 12;
// A really good deal (❗ in the notification): far under its used market
// and real money on each item after fees.
export const GREAT_PCT = 40;
export const GREAT_PROFIT = 40;
// Price-to-performance score: how far under what the part is worth (%),
// plus a log-scaled bonus for the dollars made per item. Lots count per
// drive / per stick, so a 46-drive lot doesn't outrank everything just
// because its total profit is big.
export const valueScore = (underPct, itemProfit) => Math.round((underPct + 10 * Math.log2(1 + Math.max(0, itemProfit) / 10)) * 10) / 10;

// Listings that aren't a working, unlocked part (or aren't the part at all).
const JUNK = /\b(?:for parts|parts only|parts or repair|for repair|needs repair|not working|non working|untested|as is|broken|faulty|defective|dead|no display|no post|no signal|artifact(?:s|ing)?|read desc(?:ription)?|see desc(?:ription)?|please read|psb locked|vendor locked|bios locked|locked to|dell locked|lenovo locked|box only|empty box|no card|bga|gpu chip|chip only|cracked|damaged|bent pins?|missing pins?|water damage|burnt|scratch(?:ed)? die|bad sector|bad health|health 0|0 health|wiped only|frozen|bricked|crash(?:es|ing)?|black screens?|area ?51 ?m|dgff)\b/;
const NOT_SSD = /\b(?:not ssd|hdd|hard drive|hard disk|\d{4} ?rpm)\b/;
// SSDs that don't fit (or don't sell to) normal PC builders.
const ODD_SSD = /\b(?:msata|industrial|apple|macbook|imac|mac pro|mac mini|sspolaris|u\.?2|sas|enterprise|surface|chromebook)\b/;
// Checked on the raw lower-case title (normalizing drops "%" and dashes).
const JUNK_RAW = /\b0 ?% ?(?:life|health|remaining)|\b(?:life|health)[: ]+0 ?%|local pick ?up only|pick ?up only|\bn1[5-8][ep]-|\bmxm\b|laptop gpu/;
// Risky eBay sellers: under 95% positive feedback, or (for $100+ items) no
// feedback at all / fewer than 5 ratings: the classic too-good-to-be-true
// new-account listing.
export function riskySeller(x, price = x.totalPrice) {
  if (x.marketplace !== "ebay") return false;
  if (x.sellerFeedback != null && x.sellerFeedback < 95) return true;
  if (price >= 100 && (x.sellerFeedback == null || (x.sellerScore != null && x.sellerScore < 5))) return true;
  return false;
}
// Launch MSRP cap for GPUs. Used GPUs now sell well above launch MSRP, so the
// cap blocked most good GPU deals; the used-market check does the job.
export const GPU_MSRP_CAP = false;
export function isJunk(title, family) {
  const t = normalizeListingText(title), raw = String(title || "").toLowerCase();
  if (JUNK.test(t) || JUNK_RAW.test(raw)) return true;
  if (family === "ssd" && ((NOT_SSD.test(t) && !/\bssd\b/.test(t.replace(/\bnot ssd\b/g, ""))) || /\bnot ssd\b/.test(t) || ODD_SSD.test(t))) return true;
  return false;
}

// Never Intel motherboards: AM4 boards only (no LGA / Intel chipsets / X99).
const INTEL_BOARD = /\b(?:intel|lga ?\d{3,4}|lga|x99|x79|x299|z\d{3}[a-z]?|h\d{3}[a-z]?|b\d60[a-z]?|b365|q\d{3}|c\d{3}|xeon|core i[3579])\b/;
export const isIntelBoard = (title, model = "") => !/\bAM4\b/.test(model) || INTEL_BOARD.test(normalizeListingText(title));
// AM4 boards (any chipset) only under $70 shipped.
export const MOBO_MAX = 70;
export const B550_MAX = MOBO_MAX;
// X570 boards: $65 or less (Natalie, Dec 13 2026).
export const X570_MAX = 65;
// No RX 5500 XT alerts (SKIP_GPU) and no single-fan GPUs when the title
// shows it (singleFanGpu): both live in api/_lib/flipper.js.
export { singleFanGpu };
// GPUs $120–$250 (Natalie, Dec 19 2026): judged against launch MSRP, not the
// used market (gpuMsrpDeals). Tier cutoffs = % under launch MSRP; used GPUs
// sell far above MSRP, so these sit higher than the resale tiers.
export const GPU_MSRP_TIERS = [70, 60, 50, 40]; // tier 1..4; tier 5 = 30%+
// 650W PSUs only under $32 shipped.
export const PSU650_MAX = 32;
// 750W PSUs only under $45 shipped.
export const PSU750_MAX = 45;
const isWatts = (w, title, watts) => watts === w || new RegExp("\\b" + w + " ?w(?:att)?s?\\b").test(normalizeListingText(title));
const is650 = (title, watts) => isWatts(650, title, watts);

// ---- CPUs: AM4 Ryzen only, under $100 shipped ------------------------------
// No Ryzen 3s, no Ryzen 5 1600 / 1600X / 1600 AF, no Intel. Each listing is
// compared with its own model's used market.
export const CPU_MAX = 100;
const SKIP_CPU = /\bryzen 3\b|\b1600(?:x|af| af)?\b/;
const am4Cpus = () => [...new Set(PART_GROUPS.find(g => g.id === "cpu").series.filter(s => /^AM4/.test(s.label)).flatMap(s => s.items.map(i => i.name)))].filter(n => !SKIP_CPU.test(n.toLowerCase()));
const USED = new Set(["used", "refurbished", "renewed", "open-box"]);
// Whole computers and bundles listed under a CPU's name aren't the CPU.
// "Radeon" alone is fine: APUs say "with Radeon Graphics" (5600G, 2400G...);
// a Radeon graphics card in the title ("Radeon RX 580") is a bundle.
const NOT_JUST_CPU = /\b(?:workstation|desktop pc|gaming pc|computer|laptop|tower|motherboard|mobo|combo|bundle|lot|ram|ddr[45]|gpu|rtx|gtx|radeon (?:rx(?! ?vega)|r[579]|hd|pro)|rx ?\d{3,4}|cooler only|fan only|heatsink only)\b/i;
async function amdCpus(read) {
  const listings = [];
  for (const name of am4Cpus()) {
    const snap = await read(modelPath(name));
    const msrp = Number(snap?.msrp) || 0;
    const results = (snap?.results || []).filter(x => !NOT_JUST_CPU.test(x.title || "") && !(msrp && x.totalPrice > msrp * 2));
    const used = results.filter(x => USED.has(x.condition)).map(x => x.totalPrice).filter(n => n > 0).sort((a, b) => a - b);
    // Asking prices run high (sold CPUs go for less), so the market here is
    // the lower third of used asking prices, not the median.
    if (used.length < 5) continue;
    const market = used[Math.floor(used.length / 3)];
    for (const x of results) {
      const t = normalizeListingText(x.title);
      if (!(x.totalPrice > 0) || !(x.totalPrice < CPU_MAX) || x.totalPrice < market * 0.4 || isAm5(x.title) || SKIP_CPU.test(t) || /\b(?:intel|core i[3579])\b/.test(t)) continue;
      const underPct = Math.round((market - x.totalPrice) / market * 100);
      if (underPct >= ALERT_MIN_PCT) listings.push({ ...x, model: name, market: Math.round(market * 100) / 100, underPct, usedComps: used.length });
    }
  }
  return { title: "AM4 Ryzen CPUs under $100", listings };
}
// Price targets: any listing of these models at or under the price (incl.
// shipping) alerts, whatever its used market, ahead of other deals.
// models: where to look; match: an extra title test.
// 16GB of DDR4 ECC as 2×8GB or 4×4GB, rated 2400MHz or faster ("2400", "PC4-2400T",
// "PC4-19200"); faster kits run at 2400 on X99.
const PC4 = { 19200: 2400, 21300: 2666, 23400: 2933, 25600: 3200 };
const ramSpeed = title => Math.max(0, ...[...String(title).toLowerCase().matchAll(/(?:pc4[\s-]?)?\b(\d{4,5})(?=\s?(?:mhz|mt|t\b|[a-z]?\b))/g)].map(m => PC4[m[1]] || Number(m[1])).filter(n => n >= 2133 && n <= 3200));
const ecc16 = title => { const r = classifyXeon(title); return r.type === "ram" && r.gb === 16 && (r.stick === 8 || r.stick === 4) && ramSpeed(title) >= 2400; };
export const PRICE_TARGETS = [
  { model: "RX 580 8GB", max: 65, min: 25, gpu: true },
  { off: true, model: "16GB DDR4 ECC 2400+", models: ["16GB (2x8GB) DDR4 ECC 2400", "16GB (4x4GB) DDR4 ECC 2400", "DDR4 ECC RAM lot"], max: 40, min: 8, match: ecc16 }
];
async function targetDeals(read) {
  const out = [];
  for (const t of PRICE_TARGETS.filter(t => !t.off)) {
    const rows = [];
    for (const m of t.models || [t.model]) rows.push(...((await read(modelPath(m)))?.results || []).filter(x => !t.match || t.match(x.title)));
    const used = rows.filter(x => USED.has(x.condition)).map(x => x.totalPrice).filter(n => n > 0).sort((a, b) => a - b);
    const market = used.length >= 5 ? used[Math.floor(used.length / 2)] : null;
    for (const x of rows) {
      const price = x.totalPrice;
      // Under `min` is bait or a broken part the title doesn't admit to.
      if (!x.url || !(price >= t.min && price <= t.max) || x.marketplace === "aliexpress" || isJunk(x.title) || riskySeller(x) || (t.gpu && singleFanGpu(x.title))) continue;
      const gain = market ? netProfit(market, price, "target") : 0;
      out.push({ key: x.url, sectionId: "target", family: "target", target: t.max, score: 1000 - price, great: false, itemProfit: gain, marketKind: "used", section: "Price target", title: x.title, price, market, underPct: market ? Math.round((market - price) / market * 100) : 0, profit: gain, url: x.url, model: t.model, image: x.image || null, freshness: x.freshness || null });
    }
  }
  return out;
}

// ---- SSDs: hard price limits per drive (singles or lots) -------------------
//   NVMe 500GB  $40 or less     NVMe 1TB  $90 or less    NVMe 2TB  $180 or less
//   SATA (any size)  under $50
// Other sizes (256GB, 4TB…) don't alert. Lots compare per drive.
const SSD_MODELS = ["500GB SSD", "500GB NVMe SSD", "500GB SATA SSD", "SSD lot", "1TB SSD", "1TB NVMe SSD", "1TB SATA SSD", "2TB NVMe SSD", "2TB SATA SSD"];
export const SSD_LIMITS = { nvme: { 500: 40, 1000: 90, 2000: 180 }, sataUnder: 50 };
const sizeClass = gb => (gb >= 450 && gb <= 600 ? 500 : gb >= 900 && gb <= 1100 ? 1000 : gb >= 1800 && gb <= 2100 ? 2000 : 0);
const ssdCapacity = title => {
  const lot = ssdLotInfo(title);
  if (lot) return lot.capacityGb;
  const caps = [...new Set([...normalizeListingText(title).matchAll(/(?<![\d.])(\d{3,4}|\d(?:\.\d)?)(gb|tb)\b/g)].map(m => Math.round(Number(m[1]) * (m[2] === "tb" ? 1000 : 1))).filter(c => c >= 100).map(c => (c >= 900 && c <= 1100 ? 1000 : c >= 1900 && c <= 2100 ? 2000 : c)))];
  return caps.length === 1 ? caps[0] : 0;
};
// NVMe when the title says so (or names a well-known NVMe model); anything
// else (2.5", mSATA, M.2 SATA, unstated) counts as SATA.
const NVME_MODEL = /\b(?:9[6-9]0 (?:pro|evo)|9[89]0|sn\d{3,4}|pm9\d{2}a?|p[1-5] plus|p[1-5]|nv[1-3]|kc3000|a2000|fury renegade|mp[456]00|xg[5-8]|bc[5-9]\d{2}|pc\d{3}|inland (?:premium|performance|platinum)|970|980)\b/;
export function ssdInterface(title) {
  const t = normalizeListingText(title).replace(/\b(?:not|non|no)\s+(?:an?\s+)?(?:nvme|pcie)\b/g, " ");
  if (/\bsata\b|\bmsata\b|2\.5\b|2 5 inch/.test(t) && !/\b(?:nvme|pcie)\b/.test(t)) return "sata";
  if (/\b(?:nvme|pcie|pci e|gen ?[345])\b/.test(t) || NVME_MODEL.test(t)) return "nvme";
  return "sata";
}
export function ssdLimit(title) {
  const gb = ssdCapacity(title), size = sizeClass(gb), kind = ssdInterface(title);
  if (!size) return null;
  if (kind === "sata") return { kind, size, max: SSD_LIMITS.sataUnder - 0.01, label: "under $" + SSD_LIMITS.sataUnder };
  return { kind, size, max: SSD_LIMITS.nvme[size], label: "$" + SSD_LIMITS.nvme[size] + " or less" };
}
async function ssdDeals(read) {
  const rows = [], seen = new Set();
  for (const m of SSD_MODELS) for (const x of (await read(modelPath(m)))?.results || []) if (x.url && !seen.has(x.url)) { seen.add(x.url); rows.push(x); }
  const count = x => ssdLotInfo(x.title)?.count || 1;
  const each = x => Math.round(x.totalPrice / count(x) * 100) / 100;
  // Used market per drive, by size and interface (for the alert text and ranking).
  const markets = {};
  for (const x of rows) { const l = ssdLimit(x.title); if (l && USED.has(x.condition) && !isJunk(x.title, "ssd") && each(x) >= l.max * 0.2) (markets[l.kind + l.size] ||= []).push(each(x)); }
  const marketOf = l => resaleValue(markets[l.kind + l.size] || []);
  const out = [];
  for (const x of rows) {
    const l = ssdLimit(x.title);
    if (!l || !x.url || x.marketplace === "aliexpress" || isJunk(x.title, "ssd") || riskySeller(x)) continue;
    const per = each(x), n = count(x), market = marketOf(l);
    // Under a fifth of the limit is bait or a dead drive. The limit is a
    // ceiling, not a target: a drive over its own used market doesn't alert.
    // With a known used market it must also be 20%+ under it, like every
    // other deal (otherwise every $49 SATA drive alerted).
    if (!(per <= l.max && per >= l.max * 0.2) || (market && (market - per) / market * 100 < ALERT_MIN_PCT)) continue;
    const underPct = market ? Math.round((market - per) / market * 100) : 0;
    const itemProfit = market ? netProfit(market, per, "ssd") : 0;
    if (market && itemProfit < 5 && itemProfit * n < 25) continue;
    const name = (l.size >= 1000 ? l.size / 1000 + "TB" : "500GB") + " " + (l.kind === "nvme" ? "NVMe" : "SATA") + " SSD";
    // Rank by how far under the limit (and the market) each drive is.
    const score = Math.round((Math.max(0, underPct) + (l.max - per) / l.max * 40 + 10 * Math.log2(1 + Math.max(0, itemProfit) / 10)) * 10) / 10;
    out.push({ key: x.url, sectionId: "ssd", family: "ssd", score, limitPct: Math.round((l.max - per) / l.max * 100), great: underPct >= GREAT_PCT && itemProfit >= GREAT_PROFIT, itemProfit, marketKind: "used", section: "SSDs", title: x.title, price: x.totalPrice, market, underPct, profit: Math.round(itemProfit * n * 100) / 100, url: x.url, model: name + (n > 1 ? " x" + n : ""), limit: l.label + (n > 1 ? " per drive" : ""), image: x.image || null, freshness: x.freshness || null, ...(n > 1 ? { perUnit: per, count: n, unitLabel: " per drive", unitNoun: "drives" } : {}) });
  }
  return out;
}

// ---- Bulk RAM: lots of 4+ desktop DDR4 sticks (8GB or bigger) ---------------
// Two-stick kits listed as "bulk" don't count. A lot must cost under
// BULK_RAM_MAX_PER_16GB per 16GB shipped (= per 2×8GB, or per 16GB stick),
// and be 20%+ under what the
// sticks sell for one by one.
export const BULK_RAM_MAX_PER_16GB = 59;
const per16 = (total, gb) => Math.round(total / gb * 16 * 100) / 100;
export const BULK_RAM_MIN_STICKS = 4;
const RAM_MODELS = ["8GB DDR4 RAM lot", "16GB DDR4 RAM lot", "8GB DDR4 3200", "16GB DDR4 3200", "16GB DDR4 3600", "32GB DDR4 3200", "32GB DDR4 3600", "64GB DDR4 3200"];
const NOT_DESKTOP_DDR4 = /\b(?:ddr3|ddr5|ecc|rdimm|lrdimm|registered|reg|server|buffered|sodimm|so dimm|260 ?pin|laptop|notebook|macbook|imac|camm)\b/;
export function ramLotInfo(title) {
  const t = normalizeListingText(title);
  if (!/\b(?:ddr4|pc4)\b/.test(t) || NOT_DESKTOP_DDR4.test(t)) return null;
  // Size ranges ("4-8GB") and assorted lots can't be priced per stick.
  if (/\b\d{1,2}\s*(?:-|to|\/)\s*\d{1,2}\s*gb\b/.test(String(title).toLowerCase()) || /\b(?:assorted|various sizes|mixed sizes|mixed capacity|mixed capacities)\b/.test(t)) return null;
  const kits = [...t.matchAll(/\b(\d{1,2})\s*x\s*(4|8|16|32)gb\b/g)];
  let sticks = 0, size = 0;
  if (kits.length) {
    if (new Set(kits.map(k => k[2])).size > 1) return null; // mixed stick sizes
    size = Number(kits[0][2]);
    sticks = kits.reduce((n, k) => n + Number(k[1]), 0);
    // "Lot of 3 32GB (2x16GB) kits" = 6 sticks.
    const kitsOf = Number(t.match(/\b(?:lot of|lot|qty|set of|pack of)\s*(\d{1,2})\b/)?.[1] || 0);
    if (kitsOf > 1 && kits.length === 1 && /\bkits?\b/.test(t)) sticks *= kitsOf;
  } else {
    const n = Number(t.match(/\b(?:lot of|lot|qty|quantity|set of|pack of|bulk)\s*(\d{1,2})\b/)?.[1] || t.match(/\b(\d{1,2})\s*(?:pcs|pieces|sticks|pack|ct|count|modules|units)\b/)?.[1] || 0);
    const sizes = [...new Set([...t.matchAll(/(?<![\d.])(4|8|16|32)gb\b/g)].map(m => Number(m[1])))];
    if (!n || sizes.length !== 1) return null;
    sticks = n; size = sizes[0];
  }
  if (sticks < 1 || sticks > 64 || size < 8) return null;
  return { sticks, size, gb: sticks * size };
}
// Bulk RAM must say it runs at 3000MHz or faster (Natalie, Dec 2026).
// Reads "3200MHz", "DDR4-3200", "3200 MT/s", "PC4-3200AA" and module codes
// like "PC4-25600" (= 3200). Any speed under 3000 in the title (incl. mixed
// lots) and it doesn't alert. No speed stated still alerts (it could be
// 3000MHz+; Natalie, Dec 2026) and the alert says "speed not listed".
export const BULK_RAM_MIN_MHZ = 3000;
export function ddr4Speeds(title) {
  const t = normalizeListingText(title), out = [];
  for (const m of t.matchAll(/\bpc4 ?(\d{4,5})[a-z]{0,2}\b/g)) { const n = Number(m[1]); out.push(n >= 10000 ? Math.round(n / 8) : n); }
  for (const m of t.matchAll(/\b(\d{4}) ?(?:mhz|mt(?:\/?s)?)\b/g)) out.push(Number(m[1]));
  for (const m of t.matchAll(/\bddr4 ?(\d{4})\b/g)) out.push(Number(m[1]));
  // Bare standard speeds: "Vengeance 8GB DDR4 RAM 3200", also with a JEDEC
  // timing letter ("2400T", "2133P", "3200AA"). Not other letters ("2400G" is a CPU).
  for (const m of t.matchAll(/\b(2133|2400|2666|2667|2933|3000|3200|3333|3466|3600|3733|3800|4000|4133|4266|4400)(?:aa|[prtuvwy])?\b/g)) out.push(Number(m[1]));
  return [...new Set(out.filter(n => n >= 1600 && n <= 5000))];
}
export const fastEnoughRam = title => ddr4Speeds(title).every(n => n >= BULK_RAM_MIN_MHZ);
async function ramLots(read) {
  const rows = [], seen = new Set();
  for (const m of RAM_MODELS) for (const x of (await read(modelPath(m)))?.results || []) if (x.url && !seen.has(x.url)) { seen.add(x.url); rows.push(x); }
  // $/GB of used desktop DDR4 sold as singles or 2-stick kits, by stick size.
  const perGb = {};
  for (const x of rows) {
    if (!USED.has(x.condition)) continue;
    const t = normalizeListingText(x.title);
    if (NOT_DESKTOP_DDR4.test(t) || !/\bddr4\b/.test(t)) continue;
    const kit = t.match(/\b([12])\s*x\s*(8|16|32)gb\b/);
    const single = !kit && !/\b(?:lot|bulk|pcs|qty)\b/.test(t) && t.match(/(?<![\d.])(8|16|32)gb\b/g)?.length === 1 ? Number(t.match(/(?<![\d.])(8|16|32)gb\b/)[1]) : 0;
    const size = kit ? Number(kit[2]) : single, n = kit ? Number(kit[1]) : 1;
    if (size) (perGb[size] ||= []).push(x.totalPrice / (n * size));
  }
  const out = [];
  for (const x of rows) {
    const info = ramLotInfo(x.title);
    if (!info || info.sticks < BULK_RAM_MIN_STICKS || !x.url || x.marketplace === "aliexpress" || isJunk(x.title, "ram") || riskySeller(x)) continue;
    if (!fastEnoughRam(x.title)) continue;
    const each16 = per16(x.totalPrice, info.gb);
    if (!(each16 < BULK_RAM_MAX_PER_16GB && x.totalPrice >= 4 * info.sticks)) continue;
    const comps = perGb[info.size] || [];
    if (comps.length < 5) continue;
    const stickMarket = Math.round(resaleValue(comps) * info.size * 100) / 100, perStick = Math.round(x.totalPrice / info.sticks * 100) / 100;
    const underPct = Math.round((stickMarket - perStick) / stickMarket * 100);
    if (underPct < ALERT_MIN_PCT) continue;
    const itemProfit = netProfit(stickMarket, perStick, "ram");
    const profit = Math.round(itemProfit * info.sticks * 100) / 100;
    if (profit < 15) continue;
    out.push({ key: x.url, sectionId: "ramlot", family: "ram", score: valueScore(underPct, profit), great: underPct >= GREAT_PCT && profit >= GREAT_PROFIT, itemProfit, marketKind: "used", section: "Bulk RAM", title: x.title, price: x.totalPrice, market: Math.round(resaleValue(comps) * info.size * 2 * 100) / 100, underPct, profit, url: x.url, model: `${info.sticks}x${info.size}GB DDR4 lot`, soldQuery: `${info.size}GB DDR4 desktop RAM`, limit: "under " + money(BULK_RAM_MAX_PER_16GB * info.size * 2 / 16) + " per 2 sticks", perUnit: Math.round(x.totalPrice / info.sticks * 2 * 100) / 100, count: info.sticks, unitLabel: " per 2 sticks", unitNoun: "sticks", note: ddr4Speeds(x.title).length ? null : "Speed not listed: check it is 3000MHz+", image: x.image || null, freshness: x.freshness || null });
  }
  return out;
}

// No pushes overnight (US Eastern, where the user lives); deals found then
// are sent at 8am if they're still for sale.
export const QUIET_HOURS = { from: 3, to: 8, tz: "America/New_York" };
export function inQuietHours(date = new Date(), q = QUIET_HOURS) {
  const h = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: q.tz }).format(date));
  return h >= q.from && h < q.to;
}

const money = n => "$" + Number(n).toFixed(2).replace(/\.00$/, "");

// Sections that alert the general way (under their used market). RAM and
// SSDs alert only through their own rules above (bulk RAM lots, SSD price
// limits); Intel boards (incl. X99) and Xeon combos with boards never alert.
// CPUs: AM4 Ryzen under $100 only (amdCpus), so Intel and Xeon CPUs don't alert.
const ALERT_SECTIONS = ["psunew", "psu", "mobo", "gpu", "whitecases"];
// ECC / server RAM: lots of 4+ sticks, and only really good deals: 45%+
// under resale and $20+ profit after fees (Natalie, Dec 13 2026: "only give
// ECC if it's a really good deal"). The 16GB ECC price target stays off.
export const ECC_MIN_PCT = 45, ECC_MIN_PROFIT = 20;
const XEON_ALERT_SECTIONS = ["eccram"];

export async function findGreatDeals(dataDir, { read: readOverride } = {}) {
  const read = readOverride || (async path => { try { return JSON.parse(readFileSync(join(dataDir, path), "utf8")); } catch { return null; } });
  const deals = [];
  // Never alert on anything priced above its model's launch MSRP.
  const msrpOf = new Map();
  const msrp = async model => {
    if (!model) return 0;
    if (!msrpOf.has(model)) msrpOf.set(model, Number((await read(modelPath(model)))?.msrp) || 0);
    return msrpOf.get(model);
  };
  const xeon = await xeonSections(read);
  // Per-model resale values (GPUs, boards) from clean used eBay listings.
  const resaleOf = new Map();
  const resale = async (model, family) => {
    if (!model) return null;
    if (!resaleOf.has(model)) resaleOf.set(model, resaleValue(((await read(modelPath(model)))?.results || []).filter(y => y.marketplace === "ebay" && USED.has(y.condition) && !isJunk(y.title, family) && !riskySeller(y)).map(y => y.totalPrice)));
    return resaleOf.get(model);
  };
  for (const id of [...ALERT_SECTIONS, "cpus", ...XEON_ALERT_SECTIONS]) {
    const s = id === "cpus" ? await amdCpus(read) : xeon[id] || await flipperSection(id, read);
    const family = familyOf(id);
    for (let x of s?.listings || []) {
      if ((id === "gpu" || id === "mobo") && x.market) {
        const r = await resale(x.model, family);
        if (r && r < x.market) x = { ...x, market: r, underPct: Math.round((r - x.totalPrice) / r * 100) };
      }
      if (x.underPct == null || x.underPct < ALERT_MIN_PCT || !x.market || !x.url) continue;
      // Used-market sections need >= 5 used comps; the new-price sections
      // (cheap new PSUs, white ARGB cases) need >= 5 comparable listings.
      if (id === "psunew" ? (x.newComps ?? 0) < 5 : id !== "whitecases" && (x.usedComps ?? 0) < 5) continue;
      // AliExpress search prices are a listing's cheapest variant: shown on
      // the site (flagged), never pushed as an alert.
      if (x.marketplace === "aliexpress") continue;
      if (isJunk(x.title, family)) continue;
      if (id === "mobo" && (isIntelBoard(x.title, x.model) || !(x.totalPrice < MOBO_MAX) || (/\bX570\b/i.test(x.model + " " + x.title) && x.totalPrice > X570_MAX))) continue;
      // $120–$250 GPUs go through the launch-MSRP rule (gpuMsrpDeals).
      if (id === "gpu" && inGpuMsrpBand(x.totalPrice)) continue;
      if (id === "gpu" && (SKIP_GPU.test(normalizeListingText(x.title + " " + x.model)))) continue;
      if (family === "gpu" && singleFanGpu(x.title)) continue;
      if (family === "psu" && is650(x.title, x.watts) && !(x.totalPrice < PSU650_MAX)) continue;
      if (family === "psu" && isWatts(750, x.title, x.watts) && !(x.totalPrice < PSU750_MAX)) continue;
      // ECC RAM: bulk lots only (4+ sticks), under the bulk RAM price.
      if (id === "eccram") { const c = classifyXeon(x.title); if (!(c.sticks >= BULK_RAM_MIN_STICKS && per16(x.totalPrice, c.gb) < BULK_RAM_MAX_PER_16GB)) continue; }
      // A launch MSRP under a quarter of today's used price is a data error
      // (e.g. "$5"), so it can't block a real deal.
      if (riskySeller(x)) continue;
      const launch = id === "gpu" && !GPU_MSRP_CAP ? 0 : await msrp(x.model);
      if (launch && launch >= x.market * 0.25 && x.totalPrice > launch) continue;
      const price = x.perUnit || x.totalPrice;
      const units = x.perUnit ? x.count : 1;
      const itemProfit = netProfit(x.market, price, family);
      if (!enoughProfit(itemProfit, price)) continue;
      const profit = Math.round(itemProfit * units * 100) / 100;
      const great = (x.underPct >= GREAT_PCT && itemProfit >= GREAT_PROFIT) || (id in XEON_SECTIONS && x.underPct >= XEON_GREAT_PCT && itemProfit >= XEON_GREAT_PROFIT[id]);
      const deal = ({ key: x.url, sectionId: id, family, score: Math.round((valueScore(x.underPct, itemProfit) + (x.perfBonus || 0)) * 10) / 10, great, itemProfit, marketKind: x.marketKind || (id === "whitecases" ? "similar" : "used"), section: s.title, title: x.title, price: x.totalPrice, market: x.market, underPct: x.underPct, profit, url: x.url, model: id === "whitecases" ? "White ARGB case" : x.model || x.tag || null, perUnit: x.perUnit || null, count: x.count || null, image: x.image || null, note: x.note || null, unitLabel: x.unitLabel || null, unitNoun: x.unitNoun || null, freshness: x.freshness || null });
      if (id === "eccram" && !(x.underPct >= ECC_MIN_PCT && (deal.profit ?? itemProfit) >= ECC_MIN_PROFIT)) continue;
      deals.push(deal);
    }
  }
  deals.push(...await targetDeals(read), ...await ssdDeals(read), ...await ramLots(read), ...await gpuMsrpDeals(read, resale));
  // RTX cards are their own family with their own limits, so GTX / RX deals
  // never use up the RTX room (Natalie, Dec 25 2026: "find me RTX gpus").
  for (const d of deals) if (d.family === "gpu" && /\bRTX\b/i.test(d.model || "")) d.family = "rtx";
  // The same item listed twice (same title and price, different link) and
  // the same link in two sections alert once (targets first).
  const seen = new Set();
  return deals.sort((a, b) => (b.target ? 1 : 0) - (a.target ? 1 : 0) || b.score - a.score || b.profit - a.profit).filter(d => {
    const k = [d.key, String(d.title).toLowerCase().replace(/\s+/g, " ").trim().slice(0, 60) + "|" + d.price];
    if (k.some(x => seen.has(x))) return false;
    k.forEach(x => seen.add(x));
    return true;
  }).sort((a, b) => b.score - a.score || b.profit - a.profit);
}

// GPUs $120–$250 at least 30% under launch MSRP (flipper section gpumsrp:
// 3-fan first, then 2-fan; no single-fan; never above the used market).
// Alerts also skip cards above their resale value (35th percentile of clean
// used eBay listings). No profit check: the owner asked for MSRP-based deals.
async function gpuMsrpDeals(read, resale) {
  const out = [];
  for (const x of (await FLIPPER_SECTIONS.gpumsrp.run(read)).listings) {
    if (!x.url || x.marketplace === "aliexpress" || isJunk(x.title, "gpu") || riskySeller(x)) continue;
    const r = await resale(x.model, "gpu");
    if (GPU_SKIP_OVER_USED && r && x.totalPrice > r) continue;
    const fans = x.fans === 3 ? "3 fans" : x.fans === 2 ? "2 fans" : null;
    out.push({ key: x.url, sectionId: "gpumsrp", family: "gpu", score: x.score, great: false, itemProfit: r ? netProfit(r, x.totalPrice, "gpu") : null, marketKind: "msrp", section: "GPUs under MSRP", title: x.title, price: x.totalPrice, market: x.msrp, underPct: x.msrpPct, profit: r ? netProfit(r, x.totalPrice, "gpu") : null, url: x.url, model: x.model, resale: r || null, note: [fans, r ? "used resale ~" + money(r) : null].filter(Boolean).join(" · ") || null, image: x.image || null, freshness: x.freshness || null });
  }
  return out;
}

// Best-value first, but each pick from a family pushes that family's next
// deal down by FAMILY_PENALTY, so one part type can't fill the batch.
export function diversify(deals) {
  const left = deals.map(d => ({ ...d, family: d.family || familyOf(d.sectionId) })), out = [], taken = {};
  while (left.length) {
    let best = 0, bestScore = -Infinity;
    left.forEach((d, i) => { const s = (d.score ?? 0) - FAMILY_PENALTY * (taken[d.family] || 0); if (s > bestScore) { best = i; bestScore = s; } });
    const [d] = left.splice(best, 1);
    taken[d.family] = (taken[d.family] || 0) + 1;
    out.push(d);
  }
  return out;
}

// verify(urls) → Map(url → current total price) of eBay listings eBay
// confirms are still for sale. A deal is pushed only when its listing is
// confirmed live and its price hasn't gone up.
// recent = [{ f: family, at: ISO time }] of alerts already sent (the
// builder keeps it in state.alertLog); the result's `log` holds the new ones.
// Price targets (RX 580, ECC kit) skip the family limits.
// alertedPrices = { url: price when alerted }: a listing already alerted
// alerts again only if its price has dropped PRICE_DROP or more since.
export const PRICE_DROP = 0.1;
export const keepPrices = (prices, alerted) => { const keep = new Set(alerted); return Object.fromEntries(Object.entries(prices).filter(([k]) => keep.has(k))); };
export async function sendAlerts(deals, { topic, alerted = [], alertedPrices = {}, recent = [], fetchImpl = fetch, server = "https://ntfy.sh", verify = null, now = new Date() } = {}) {
  // No topic = nothing can be delivered: never report alerts as sent.
  if (!topic) return { sent: [], log: [], prices: {}, candidates: deals.length, failed: 0, error: "no ntfy topic" };
  // Quiet hours: nothing is marked sent, so these deals stay eligible and the
  // first alert pass after 8am ET sends them (after a fresh live check).
  if (inQuietHours(now)) return { sent: [], log: [], prices: {}, candidates: deals.length, quiet: true };
  const seen = new Set(alerted);
  const today = {};
  for (const r of recent) if (now - new Date(r.at) < 24 * 3600e3) today[r.f] = (today[r.f] || 0) + 1;
  const was = d => alertedPrices[d.key];
  const dropped = d => was(d) > 0 && d.price <= was(d) * (1 - PRICE_DROP);
  // Newly posted listings go first (other buyers haven't seen them yet).
  const ageH = d => (d.freshness ? (now - Date.parse(d.freshness)) / 3600e3 : Infinity);
  const newBonus = d => (ageH(d) < 1 ? 10 : ageH(d) < 6 ? 5 : 0);
  let fresh = diversify(deals.filter(d => !seen.has(d.key) || dropped(d)).map(d => ({ ...d, ...(seen.has(d.key) ? { priceDrop: was(d) } : {}), score: (d.target ? 1000 : 0) + (5 - tierOf(d)) * 25 + newBonus(d) + (d.score ?? valueScore(d.underPct || 0, d.itemProfit ?? d.profit ?? 0)) })))
    .filter(d => d.great || d.target || (today[d.family] || 0) < limitOf(d.family).perDay)
    .slice(0, MAX_PER_RUN * 4);
  // Each live check is one eBay call: only check what could actually be
  // sent (twice each family's batch limit, to cover sold / repriced ones).
  const room = {};
  fresh = fresh.filter(d => { room[d.family] = (room[d.family] || 0) + 1; return d.target || room[d.family] <= limitOf(d.family).perRun * 2; }).slice(0, MAX_PER_RUN * 2);
  // Live check (one eBay call per listing). If the check itself fails, the
  // eBay deals are deferred, not dropped: they aren't marked sent, so the
  // next alert pass retries them.
  let verifyError = null, deferred = 0;
  if (verify) {
    const isEbay = d => /ebay\.com\/itm\//.test(d.url);
    const ebay = fresh.filter(isEbay).map(d => d.url);
    let live = new Map();
    if (ebay.length) try { live = await verify(ebay); } catch (e) { verifyError = String(e?.message || e).slice(0, 160); }
    if (verifyError) { deferred = ebay.length; fresh = fresh.filter(d => !isEbay(d)); }
    else fresh = fresh.filter(d => !isEbay(d) || (live.has(d.url) && live.get(d.url) <= d.price + 0.5));
  }
  const taken = {};
  fresh = fresh.filter(d => { taken[d.family] = (taken[d.family] || 0) + 1; return d.target || taken[d.family] <= limitOf(d.family).perRun; }).slice(0, MAX_PER_RUN);
  // Only an alert ntfy accepted (HTTP 2xx) counts as sent; a failed one stays
  // eligible for the next pass. Network errors and 5xx get one retry.
  const sent = [], log = [], prices = {};
  let failed = 0;
  const post = d => fetchImpl(server + "/" + encodeURIComponent(topic), { method: "POST", signal: AbortSignal.timeout(15000), ...alertMessage(d, now) }).catch(e => ({ ok: false, status: String(e?.name || e) }));
  for (const d of fresh) {
    let r = await post(d);
    if (!r.ok && !(r.status >= 400 && r.status < 500)) r = await post(d);
    if (!r.ok) { failed++; console.log("alert failed", r.status); continue; }
    sent.push(d.key);
    prices[d.key] = d.price;
    log.push({ f: d.family, at: now.toISOString() });
  }
  return { sent, log, prices, candidates: deals.length, failed, deferred, verifyError };
}

// Keeps the last 24 h of the alert log (for the per-family daily limit).
export const recentAlerts = (log, now = new Date()) => log.filter(r => now - new Date(r.at) < 24 * 3600e3);

// Deal tiers, 1 (best) to 5, from how far under resale it is and the money
// made per item after fees. SSDs with no known resale use how far under your
// price limit they are.
//   Tier 1  ❗ great deal (40%+ under and $40+ profit) or 45%+ under
//   Tier 2  35%+ under, or $60+ profit
//   Tier 3  30%+ under      Tier 4  25%+ under      Tier 5  the rest (20%+)
export function tierOf(d) {
  if (d.marketKind === "msrp") { const i = GPU_MSRP_TIERS.findIndex(c => (d.underPct ?? 0) >= c); return i < 0 ? 5 : i + 1; }
  const pct = d.market && d.underPct != null ? d.underPct : d.limitPct ?? (d.target ? 30 : 0);
  if (d.great || pct >= 45) return 1;
  // Your own price targets are never ranked below tier 2.
  if (d.target || pct >= 35 || (d.itemProfit ?? 0) >= 60) return 2;
  if (pct >= 30) return 3;
  if (pct >= 25) return 4;
  return 5;
}
const TIER_PRIORITY = { 1: "urgent", 2: "high", 3: "default", 4: "default", 5: "low" };

// "Listed 12/6 7:44pm (12 min ago)", from eBay's listing date, in Eastern
// time (Natalie's time zone).
const ET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
export function listedAt(t) {
  const p = Object.fromEntries(ET.formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return `${p.month}/${p.day} ${p.hour}:${p.minute}${(p.dayPeriod || "").toLowerCase()}`;
}
export function listedAgo(freshness, now = new Date()) {
  const t = Date.parse(freshness || "");
  if (!Number.isFinite(t)) return null;
  const min = Math.max(0, Math.round((now - t) / 60000));
  const ago = min < 1 ? "just now" : min < 60 ? min + " min ago" : min < 48 * 60 ? Math.round(min / 60) + " h ago" : Math.round(min / 1440) + " days ago";
  return `Listed ${listedAt(t)} (${ago})`;
}

// The ntfy message for one deal: title = part + price, body = price vs
// market (and your limit), when it was listed, the listing title. Tier 1
// gets ❗ (ntfy shows the "exclamation" tag as an emoji before the title);
// priority follows the tier. Header values stay plain ASCII.
// eBay's sold listings for the part: one tap from the alert to check what
// it really sells for (eBay's sold filter; the API has no sold prices).
export function soldUrl(d) {
  const q = String(d.soldQuery || d.model || "").replace(/×/g, "x").replace(/ x\d+$/, "").trim();
  return q ? "https://www.ebay.com/sch/i.html?_nkw=" + encodeURIComponent(q) + "&LH_Sold=1&LH_Complete=1" : null;
}
export function alertMessage(d, now = new Date()) {
  const vs = d.marketKind === "msrp" ? "launch MSRP" : d.marketKind === "new" ? "typical new price" : d.marketKind === "similar" ? "similar cases" : d.marketKind === "parts" ? "parts sold separately" : "resale";
  const unit = d.unitLabel || (d.perUnit ? " per drive" : "");
  const each = d.perUnit && d.perUnit !== d.price ? " = " + money(d.perUnit) + unit : "";
  const ago = listedAgo(d.freshness, now);
  const ascii = s => String(s).replace(/×/g, "x").replace(/[^\x20-\x7e]/g, "");
  const tier = tierOf(d);
  const title = ascii(`Tier ${tier}: ${d.model || d.section} ${money(d.price)}${d.priceDrop ? " (price drop)" : ""}`);
  const head = d.target
    ? `${money(d.price)} incl. shipping · at or under your ${money(d.target)} target${d.market ? ` · used market ~${money(d.market)}` : ""}`
    : d.limit
      ? `${money(d.price)} incl. shipping${each} · ${d.limit}${d.market && d.underPct >= 5 ? ` · ${vs} ~${money(d.market)}${unit} (${d.underPct}% under)` : ""}`
      : `${money(d.price)} incl. shipping${each} · ${vs} ~${money(d.market)}${unit} (${d.underPct}% under)`;
  const drop = d.priceDrop ? `Price drop: was ${money(d.priceDrop)} when first alerted` : null;
  const body = [head, drop, ago, d.note, d.title].filter(Boolean).join("\n");
  return {
    body,
    headers: { "Title": title, "Click": d.url, "Tags": d.target ? "dart,moneybag" : tier === 1 ? "exclamation,moneybag" : "moneybag", "Priority": TIER_PRIORITY[tier], ...(soldUrl(d) ? { "Actions": "view, Sold prices, " + soldUrl(d) } : {}), ...(d.image ? { "Attach": d.image } : {}) }
  };
}
