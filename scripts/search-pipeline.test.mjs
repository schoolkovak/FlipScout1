// Search pipeline tests: listing matcher, provider fan-out, condition
// handling, de-duplication, error reporting and sorting. Provider HTTP is
// stubbed with response shapes from each provider; scripts/live-audit.mjs
// runs the same pipeline against the real providers.
import test from "node:test";
import assert from "node:assert/strict";
import { evaluateListing, classifyCondition } from "../api/_lib/matching.js";
import { searchMarketplaces, searchPartsSniper, providerStatus, qualifyOffers, rankDeals, buildMarket } from "../api/_lib/market.js";
import { sortDeals } from "../shared/dealSort.js";
import dealsHandler from "../api/deals/search.js";
import { LISTING_CORPUS } from "./fixtures/listing-corpus.mjs";

let keySeq = 0;
const keys = () => ({ SERPER_API_KEY: "serper-test-" + (++keySeq), SEARCHAPI_API_KEY: "searchapi-test-" + keySeq });

function stubFetch(routes) {
  const original = globalThis.fetch;
  const calls = [];
  const ebaySeen = new Map();
  const remember = out => JSON.stringify(out || {}, (k, v) => {
    if (v && typeof v === "object" && typeof v.link === "string" && /ebay\.com\/itm\/(\d+)/.test(v.link)) {
      const id = v.link.match(/\/itm\/(\d+)/)[1];
      const price = Number(v.extracted_price ?? v.price?.extracted ?? String(v.snippet || "").match(/\$(\d+(?:\.\d+)?)/)?.[1]) || null;
      if (!ebaySeen.has(id) || price) ebaySeen.set(id, { title: String(v.title || "").replace(/\s*\|\s*eBay$/, ""), price });
    }
    return v;
  });
  globalThis.fetch = async (url, options) => {
    const u = new URL(url);
    if (/(^|\.)ebay\.com$/.test(u.hostname) && !u.searchParams.get("engine")) {
      // Live item-page check: a stubbed live Buy It Now page (tests may override).
      const id = u.pathname.match(/\/itm\/(\d+)/)?.[1];
      calls.push({ id: "ebay-page", path: u.pathname });
      const seen = ebaySeen.get(id) || {};
      const page = routes["ebay-page"] ? await routes["ebay-page"]({ id, seen }) : null;
      const price = seen.price ? "US $" + seen.price.toFixed(2) : "US $1.00 to US $99999.00";
      const html = page?.html ?? `<h1 class="x-item-title__mainTitle"><span class="ux-textspans ux-textspans--BOLD">${seen.title || "Item"}</span></h1><div class="x-price-primary"><span class="ux-textspans">${price}</span></div><button>Buy It Now</button>`;
      return { ok: (page?.status || 200) < 400, status: page?.status || 200, url: u.href, text: async () => html };
    }
    const engine = u.searchParams.get("engine");
    const body = options?.body ? JSON.parse(options.body) : null;
    const id = u.hostname === "google.serper.dev" ? "serper" : engine;
    calls.push({ id, path: u.pathname, q: body?.q || u.searchParams.get("q"), params: Object.fromEntries(u.searchParams), body });
    const route = routes[id];
    if (!route) throw new Error("unexpected provider " + id);
    const out = await route({ q: body?.q || u.searchParams.get("q"), params: u.searchParams, body, path: u.pathname });
    remember(out);
    if (out && out.status) return { ok: false, status: out.status, text: async () => JSON.stringify(out.body || {}) };
    return { ok: true, status: 200, json: async () => out };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test("matcher: every corpus listing is kept or rejected correctly", () => {
  const wrong = [];
  for (const c of LISTING_CORPUS) {
    const r = evaluateListing({ title: c.title, query: c.query, category: c.category, structuredCondition: c.structuredCondition });
    if ((c.expect === "keep") !== r.ok) wrong.push(`${c.expect} [${c.query}] ${c.title} -> ${r.reason || "kept"}`);
  }
  assert.deepEqual(wrong, []);
});

test("matcher: rejection reasons explain why a listing disappeared", () => {
  const reason = (title, query, category, extra = {}) => evaluateListing({ title, query, category, ...extra }).reason;
  assert.equal(reason("MSI GeForce RTX 4060 Ti VENTUS 2X BLACK 8G OC", "RTX 4060 Ti 16GB", "GPU"), "vram-mismatch");
  assert.equal(reason("Sapphire PULSE AMD Radeon RX 9070 16GB", "RX 9070 XT", "GPU"), "model-mismatch");
  assert.equal(reason("NVIDIA RTX 3080 10GB", "RTX 3080", "GPU", { structuredCondition: "For parts or not working" }), "broken-or-parts");
  assert.equal(reason("Samsung 990 PRO 1TB", "2TB NVMe SSD", "NVMe SSD"), "capacity-mismatch");
  assert.equal(reason("EVGA 850 BQ 80+ Bronze 850W", "850W 80+ Gold PSU", "PSU"), "efficiency-mismatch");
});

test("condition: eBay/Walmart/Amazon wording maps to the right family", () => {
  assert.equal(classifyCondition("Pre-Owned", { structured: true }), "used");
  assert.equal(classifyCondition("Very Good", { structured: true }), "used");
  assert.equal(classifyCondition("New (Other)", { structured: true }), "open-box");
  assert.equal(classifyCondition("Open box", { structured: true }), "open-box");
  assert.equal(classifyCondition("Certified - Refurbished", { structured: true }), "refurbished");
  assert.equal(classifyCondition("Restored MSI RTX 3060 12GB"), "refurbished");
  assert.equal(classifyCondition("ASUS RTX 4070 (Renewed)"), "renewed");
  assert.equal(classifyCondition("For parts or not working", { structured: true }), "parts");
  assert.equal(classifyCondition("Tested, no artifacts, works great"), "unknown");
  assert.equal(classifyCondition("Brand new, factory sealed"), "new");
});

test("used search does not relabel new retail stock as used", async () => {
  const offers = [
    { provider: "Store price search", marketplace: "amazon", seller: "Amazon.com", title: "MSI GeForce RTX 5070 12G Ventus 2X OC", url: "https://www.amazon.com/dp/B0DTEST001", itemPrice: 549, totalPrice: 549, shipping: 0, shippingKnown: true, defaultCondition: "new" },
    { provider: "Store price search", marketplace: "mercari", seller: "Mercari", title: "RTX 5070 Founders Edition", url: "https://www.mercari.com/us/item/m123456/", itemPrice: 470, totalPrice: 470, shipping: 0, shippingKnown: false, defaultCondition: "used" }
  ];
  const { items, stats } = qualifyOffers(offers, { query: "RTX 5070", category: "GPU", condition: "used" });
  assert.deepEqual(items.map(x => x.marketplace), ["mercari"]);
  assert.equal(stats.get("Store price search").dropped["condition-mismatch"], 1);
});

test("Deal Scanner queries Google Shopping, eBay, and direct stores missing from Google results", async () => {
  const gpu = "GIGABYTE GeForce RTX 5070 WINDFORCE OC SFF 12G Graphics Card";
  const stub = stubFetch({
    serper: ({ q }) => ({ shopping: q.startsWith("used ") ? [
      { title: "RTX 5070 Founders Edition - used", source: "Mercari", price: "$455.00", link: "https://www.mercari.com/us/item/m999/" }
    ] : [
      { title: gpu, source: "Newegg.com", price: "$549.99", delivery: "Free delivery", link: "https://www.newegg.com/p/N82E16814932777" },
      { title: "ASUS Prime GeForce RTX 5070 OC 12GB", source: "Micro Center", price: "$559.99", link: "https://www.microcenter.com/product/1" },
      { title: "PNY RTX 5070 OC 12GB", source: "Central Computers", price: "$569.00", delivery: "$9.99 delivery", link: "https://www.centralcomputer.com/pny-5070.html" },
      { title: "RTX 5070 Ti 16GB", source: "Newegg.com", price: "$749.99", link: "https://www.newegg.com/p/N82E16814932778" }
    ] }),
    ebay_search: () => ({ organic_results: [
      { title: "MSI RTX 5070 12G Ventus 2X OC", extracted_price: 480, extracted_shipping: 15, condition: "Pre-Owned", item_id: "1", link: "https://www.ebay.com/itm/123456789012" },
      { title: "RTX 5070 12GB no display", extracted_price: 150, condition: "For parts or not working", item_id: "2", link: "https://www.ebay.com/itm/123456789013" }
    ] }),
    amazon_search: () => ({ organic_results: [{ title: "ZOTAC GAMING GeForce RTX 5070 Twin Edge OC 12GB", asin: "B0DTEST0AA", extracted_price: 549.99, link: "https://www.amazon.com/dp/B0DTEST0AA" }] }),
    walmart_search: () => ({ organic_results: [{ title: "PNY GeForce RTX 5070 Epic-X 12GB", extracted_price: 579, is_free_shipping: true, seller_name: "Walmart.com", link: "https://www.walmart.com/ip/pny-5070/123456789" }] }),
    bestbuy_search: () => ({ organic_results: [{ title: "NVIDIA GeForce RTX 5070 12GB GDDR7 Graphics Card", product_id: "6614154", extracted_price: 549.99, link: "https://www.bestbuy.com/site/6614154.p?skuId=6614154", open_box_options: [{ condition: "Excellent", extracted_price: 489.99 }] }] })
  });
  try {
    const result = await searchMarketplaces({ query: "RTX 5070", category: "GPU", condition: "any", providerKeys: keys() }, { includeOtherMerchants: true });
    const engines = stub.calls.map(c => c.id);
    const shoppingQs = stub.calls.filter(c => c.id === "serper").map(c => c.q);
    for (const q of ["RTX 5070", "used RTX 5070", "refurbished RTX 5070"]) assert.ok(shoppingQs.includes(q), q);
    assert.ok(shoppingQs.some(q => /aliexpress|b&h photo|adorama/.test(q)), "store-targeted query for a store Google missed");
    for (const e of ["ebay_search", "amazon_search", "walmart_search", "bestbuy_search"]) assert.ok(engines.includes(e), e);
    const stores = new Set(result.ranked.map(x => x.marketplace));
    for (const id of ["newegg", "microcenter", "ebay", "amazon", "walmart", "bestbuy", "other"]) assert.ok(stores.has(id), id);
    assert.ok(!stores.has("mercari"), "unverifiable Mercari pages are hidden");
    assert.ok(!result.ranked.some(x => /5070 ti|no display/i.test(x.title)), "wrong model and broken listing filtered");
    assert.ok(result.ranked.some(x => x.condition === "open-box" && x.marketplace === "bestbuy"));
    const ebay = result.providers.find(p => p.name === "eBay (SearchAPI)");
    assert.equal(ebay.raw, 2);
    assert.equal(ebay.kept, 1);
    assert.equal(ebay.dropped["broken-or-parts"], 1);
    assert.equal(result.coverage.find(c => c.id === "amazon").direct, true);
    assert.equal(new Set(result.ranked.map(x => x.id)).size, result.ranked.length, "listing ids are unique (UI keys)");
  } finally { stub.restore(); }
});

test("no extra direct-store request when Google Shopping already covers that store", async () => {
  const stub = stubFetch({
    serper: () => ({ shopping: [
      { title: "AMD Ryzen 7 9800X3D 8-Core Desktop Processor", source: "Amazon.com", price: "$479.00", link: "https://www.amazon.com/dp/B0DKFMSMYK" },
      { title: "AMD Ryzen 7 9800X3D 8-Core Desktop Processor", source: "Walmart - Seller", price: "$489.00", link: "https://www.walmart.com/ip/5000000001" },
      { title: "AMD Ryzen 7 9800X3D Processor", source: "Best Buy", price: "$479.99", link: "https://www.bestbuy.com/site/6604220.p?skuId=6604220" }
    ] }),
    ebay_search: () => ({ organic_results: [] })
  });
  try {
    const result = await searchPartsSniper({ query: "Ryzen 7 9800X3D", category: "CPU", condition: "new", marketplaces: ["amazon", "walmart", "bestbuy", "ebay"], providerKeys: keys() });
    // Amazon/Walmart/Best Buy were covered by Google Shopping: no direct store calls.
    assert.ok(!stub.calls.some(c => ["amazon_search", "walmart_search", "bestbuy_search"].includes(c.id)));
    assert.ok(stub.calls.some(c => c.id === "serper" && c.q === "Ryzen 7 9800X3D ebay"), "eBay gap filled with a targeted query");
    assert.equal(result.ranked.length, 3);
  } finally { stub.restore(); }
});

test("same Amazon item from Google Shopping and Amazon search is shown once, direct copy kept", () => {
  const google = { provider: "Store price search", marketplace: "amazon", seller: "Amazon.com", title: "Samsung 990 PRO 2TB PCIe 4.0 NVMe SSD", url: "https://www.amazon.com/Samsung-990-PRO/dp/B0BHJJ9Y77?tag=x", itemPrice: 169.99, totalPrice: 169.99, shipping: 0, shippingKnown: false, defaultCondition: "new" };
  const direct = { ...google, provider: "Amazon (SearchAPI)", seller: "Amazon", title: "SAMSUNG 990 PRO SSD 2TB PCIe 4.0 M.2 2280 Internal Solid State Drive", url: "https://www.amazon.com/dp/B0BHJJ9Y77", shippingKnown: true };
  const { items } = qualifyOffers([google, direct, { ...google }], { query: "2TB NVMe SSD", category: "NVMe SSD", condition: "new" });
  assert.equal(items.length, 1);
  assert.equal(items[0].provider, "Amazon (SearchAPI)");
  assert.equal(items[0].shippingKnown, true);
});

test("an out-of-credit provider is reported clearly and stops being called; others still return listings", async () => {
  const providerKeys = keys();
  const stub = stubFetch({
    serper: () => ({ shopping: [{ title: "Corsair RM850x 850W 80 PLUS Gold ATX 3.1 Power Supply", source: "Newegg", price: "$129.99", link: "https://www.newegg.com/p/N82E16817139326" }] }),
    ebay_search: () => ({ status: 429, body: { error: "You have run out of searches for this month (api_key=" + providerKeys.SEARCHAPI_API_KEY + ")" } })
  });
  try {
    const first = await searchPartsSniper({ query: "850W Gold PSU", category: "Power Supply / PSU", condition: "new", marketplaces: ["newegg", "ebay"], providerKeys });
    assert.equal(first.ranked.length, 1);
    const ebay = first.providers.find(p => p.name === "eBay (SearchAPI)");
    assert.equal(ebay.status, "error");
    assert.match(ebay.message, /out of credits \(HTTP 429\)/);
    assert.ok(!ebay.message.includes(providerKeys.SEARCHAPI_API_KEY), "API key never echoed");
    const before = stub.calls.filter(c => c.id === "ebay_search").length;
    await searchPartsSniper({ query: "1000W Gold PSU", category: "Power Supply / PSU", condition: "new", marketplaces: ["newegg", "ebay"], providerKeys });
    assert.equal(stub.calls.filter(c => c.id === "ebay_search").length, before, "circuit breaker skips the exhausted key");
  } finally { stub.restore(); }
});

test("Deal Scanner API returns provider diagnostics when nothing qualifies", async () => {
  const stub = stubFetch({
    serper: () => ({ shopping: [{ title: "RTX 4090 Water Block", source: "Amazon.com", price: "$150", link: "https://www.amazon.com/dp/B0WATERBLK" }] }),
    ebay_search: () => ({ organic_results: [] }),
    amazon_search: () => ({ organic_results: [] }),
    walmart_search: () => ({ organic_results: [] }),
    bestbuy_search: () => ({ organic_results: [] })
  });
  try {
    let body;
    await dealsHandler({ method: "POST", body: { query: "RTX 4090", category: "GPU", condition: "new", providerKeys: keys() } }, { status() { return this; }, json(x) { body = x; return x; } });
    assert.equal(body.available, false);
    const serper = body.providers.find(p => p.name === "Store price search");
    assert.ok(serper.dropped.accessory >= 1);
  } finally { stub.restore(); }
});

test("credentials come only from the environment or the request", () => {
  const before = { ...process.env };
  try {
    process.env.VERCEL = "1";
    delete process.env.SERPER_API_KEY;
    delete process.env.SEARCHAPI_API_KEY;
    const status = Object.fromEntries(providerStatus({}).map(x => [x.id, x.status]));
    assert.equal(status.serper, "Missing credentials");
    assert.equal(status.searchapi, "Missing credentials");
    process.env.SERPER_API_KEY = "from-env";
    assert.equal(providerStatus({}).find(x => x.id === "serper").status, "Connected");
  } finally { process.env = before; }
});

test("sorting: Lowest Total Price and Best Deal reorder the same loaded results", () => {
  const rows = [
    { id: "a", title: "RTX 5070 used", totalPrice: 470, itemPrice: 455, shipping: 15, shippingKnown: true, condition: "used", relevance: 1, url: "https://www.ebay.com/itm/111111111111" },
    { id: "b", title: "RTX 5070 new", totalPrice: 549, itemPrice: 549, shipping: 0, shippingKnown: true, condition: "new", relevance: 1, url: "https://www.amazon.com/dp/B0AAAAAAAA" },
    { id: "c", title: "RTX 5070 open box", totalPrice: 489, itemPrice: 489, shipping: 0, shippingKnown: false, condition: "open-box", relevance: 1, url: "https://www.bestbuy.com/site/1.p?skuId=1234567" },
    { id: "d", title: "RTX 5070 new", totalPrice: 470, itemPrice: 470, shipping: 0, shippingKnown: false, condition: "new", relevance: 1, url: "https://www.walmart.com/ip/99999" }
  ];
  const ranked = rankDeals(rows, buildMarket(rows), { query: "RTX 5070", sortBy: "best" });
  const lowest = sortDeals(ranked, "lowest");
  assert.deepEqual(lowest.map(x => x.totalPrice), [470, 470, 489, 549]);
  assert.equal(lowest[0].id, "a", "known delivered price wins a tie");
  const best = sortDeals(lowest, "best");
  for (let i = 1; i < best.length; i++) assert.ok(best[i - 1].score >= best[i].score);
  assert.equal(sortDeals(ranked, "lowest").length, ranked.length, "re-sorting never drops listings");
});

test("every scan is deep and never asks eBay for for-parts listings", async () => {
  const stub = stubFetch({
    serper: () => ({ shopping: [] }),
    ebay_search: () => ({ organic_results: [] }),
    amazon_search: () => ({ organic_results: [] }),
    walmart_search: () => ({ organic_results: [] }),
    bestbuy_search: () => ({ organic_results: [] })
  });
  try {
    await searchPartsSniper({ query: "RTX 4080 Super", category: "GPU", condition: "any", deepScan: false, marketplaces: ["ebay", "amazon", "newegg"], providerKeys: keys() });
    const ebay = stub.calls.find(c => c.id === "ebay_search");
    assert.ok(ebay.params.condition && !ebay.params.condition.includes("for_parts"), "condition filter excludes for-parts");
    assert.ok(stub.calls.filter(c => c.id === "serper").length >= 3, "deep scan even when deepScan=false");
  } finally { stub.restore(); }
});

test("SerpApi eBay engine requests sellable conditions only", async () => {
  const before = process.env.SERPAPI_API_KEY;
  process.env.SERPAPI_API_KEY = "serpapi-test";
  const stub = stubFetch({
    serper: () => ({ shopping: [] }),
    ebay: () => ({ organic_results: [
      { title: "ASUS TUF RTX 4080 SUPER 16GB", link: "https://www.ebay.com/itm/223344556677", condition: "Pre-Owned", price: { raw: "$849.00", extracted: 849 }, shipping: "Free shipping" }
    ] })
  });
  try {
    const result = await searchPartsSniper({ query: "RTX 4080 Super", category: "GPU", condition: "any", marketplaces: ["ebay"], providerKeys: { SERPER_API_KEY: "serper-serpapi-test" } });
    const call = stub.calls.find(c => c.id === "ebay");
    assert.equal(call.params.LH_ItemCondition, "1000|1500|2000|2010|2020|2030|2500|3000");
    assert.ok(!call.params.LH_ItemCondition.includes("7000"));
    const item = result.ranked.find(x => x.provider === "eBay (SerpApi)");
    assert.equal(item.totalPrice, 849);
    assert.equal(item.condition, "used");
    assert.equal(item.shippingKnown, true);
  } finally { stub.restore(); if (before === undefined) delete process.env.SERPAPI_API_KEY; else process.env.SERPAPI_API_KEY = before; }
});

test("unknown web shops, too-good-to-be-true prices and listings without a real item link are dropped", () => {
  const base = { provider: "Store price search", shipping: 0, shippingKnown: false, defaultCondition: "new" };
  const mk = (seller, title, price, url) => ({ ...base, seller, title, itemPrice: price, totalPrice: price, url });
  const offers = [
    mk("mafsantander.com", "vga sapphire rx 5700 xt rgb Graphics Card", 54, "https://mafsantander.com/p/1"),
    mk("resmab.eu", "Graphics Card AMD Radeon RX 5700 XT", 63, "https://resmab.eu/x"),
    mk("eBay", "XFX Radeon RX 5700 XT Thicc II Ultra 8GB", 160, null),
    mk("eBay", "Sapphire Pulse RX 5700 XT 8GB", 70, "https://www.ebay.com/itm/111122223333"),
    ...[170, 175, 180, 185, 190, 199].map((p, i) => mk("Newegg.com", "PowerColor Red Devil RX 5700 XT 8GB " + i, p, "https://www.newegg.com/p/N82E1681413" + i))
  ];
  const { items, stats } = qualifyOffers(offers, { query: "RX 5700 XT", category: "GPU", condition: "any" });
  assert.ok(!items.some(x => /mafsantander|resmab/.test(x.seller)));
  assert.equal(stats.get("Store price search").dropped["untrusted-store"], 2);
  assert.ok(!items.some(x => x.totalPrice === 70), "$70 when the median is ~$180 is dropped");
  assert.ok(!items.some(x => x.title.startsWith("XFX")), "no link -> not shown");
  assert.equal(stats.get("Store price search").dropped["no-direct-link"], 1);
  assert.ok(items.every(x => x.linkType === "listing" && !/google\.|\/sch\/|search/.test(x.url)));
});

test("deep scan reads AliExpress item pages; no Google-indexed eBay or Mercari pages", async () => {
  const stub = stubFetch({
    serper: ({ body, path }) => path === "/search" ? { organic: [
      { title: "Sapphire Pulse RX 7800 XT 16GB GDDR6 Used | eBay", link: "https://www.ebay.com/itm/334455667788", snippet: "Pre-Owned · $389.99 · Free shipping" },
      { title: "AMD Radeon RX 7800 XT 16GB Graphics Card - AliExpress", link: "https://www.aliexpress.us/item/3256807000000001.html", snippet: "US $402.15 · 4.6 stars" },
      { title: "XFX RX 7800 XT 16GB - Mercari", link: "https://www.mercari.com/us/item/m12345678901/", snippet: "$360 · Good condition" }
    ] } : { shopping: [] }
  });
  try {
    const result = await searchPartsSniper({ query: "RX 7800 XT", category: "GPU", condition: "any", marketplaces: ["ebay", "aliexpress", "mercari"], providerKeys: keys() });
    const organicCalls = stub.calls.filter(c => c.path === "/search");
    assert.ok(organicCalls.every(c => !/site:|\bOR\b/.test(c.body.q)), "no site:/OR operators (blocked on Serper's free plan)");
    assert.ok(organicCalls.some(c => c.body.q === "RX 7800 XT AliExpress"));
    assert.ok(!organicCalls.some(c => /ebay/i.test(c.body.q)), "no eBay web search");
    assert.deepEqual(result.ranked.map(x => x.marketplace), ["aliexpress"]);
    assert.equal(result.ranked[0].itemPrice, 402.15);
    assert.equal(result.ranked[0].totalPrice, 417.15, "unknown GPU shipping is estimated (~$15), not assumed free");
    assert.equal(result.ranked[0].shippingEstimated, true);
  } finally { stub.restore(); }
});

test("PSUs, cooling and monitors are new-only: no used queries, no used listings", async () => {
  const stub = stubFetch({
    serper: ({ body, path }) => path === "/search" ? { organic: [
      { title: "Corsair RM850x 850W 80+ Gold PSU | eBay", link: "https://www.ebay.com/itm/998877665544", snippet: "Pre-Owned · $70.00" }
    ] } : { shopping: [
      { title: "Corsair RM850x 850W 80 PLUS Gold Fully Modular Power Supply", source: "Newegg.com", price: "$129.99", link: "https://www.newegg.com/p/N82E16817139326" },
      { title: "Corsair RM850x 850W 80 PLUS Gold Power Supply - Used", source: "Amazon.com", price: "$95.00", link: "https://www.amazon.com/dp/B0AAAABBBB" }
    ] }
  });
  try {
    const result = await searchPartsSniper({ query: "850W 80+ Gold PSU", category: "Power Supply / PSU", condition: "any", marketplaces: ["newegg", "amazon", "ebay"], providerKeys: keys() });
    assert.ok(!stub.calls.some(c => c.id === "serper" && /^(used|refurbished) /.test(c.body.q)), "no used/refurbished shopping queries");
    assert.ok(result.ranked.length >= 1);
    assert.ok(result.ranked.every(x => x.condition === "new"));
  } finally { stub.restore(); }
});

test("retailer product pages (Amazon, Newegg, Best Buy...) come from one web search with real links", async () => {
  const stub = stubFetch({
    serper: ({ body, path }) => path === "/search" && / price$/.test(body.q) ? { organic: [
      { title: "Amazon.com: EVGA 650 GQ, 80+ Gold 650W, Semi Modular Power Supply", link: "https://www.amazon.com/EVGA-Supernova-Modular/dp/B07Q24YHJ5", snippet: "$69.99 · In stock" },
      { title: "Thermaltake Toughpower GF A3 650W Gold - Newegg.com", link: "https://www.newegg.com/thermaltake-650w/p/N82E16817153340", price: 74.99, snippet: "ATX 3.0" },
      { title: "Corsair RM650e 650W 80 PLUS Gold - Best Buy", link: "https://www.bestbuy.com/site/corsair-rm650e/6560512.p", snippet: "Price $89.99" },
      { title: "650W Power Supplies - Best Buy", link: "https://www.bestbuy.com/site/searchpage.jsp?st=650w", snippet: "$59.99" }
    ] } : path === "/search" ? { organic: [] } : { shopping: [] }
  });
  try {
    const result = await searchPartsSniper({ query: "650W PSU", category: "Power Supply / PSU", condition: "any", marketplaces: ["amazon", "newegg", "bestbuy"], providerKeys: keys() });
    const prices = Object.fromEntries(result.ranked.map(x => [x.marketplace, x.totalPrice]));
    assert.deepEqual(prices, { amazon: 69.99, newegg: 74.99, bestbuy: 89.99 });
    assert.ok(result.ranked.every(x => x.condition === "new" && x.linkType === "listing"));
    assert.ok(!result.ranked.some(x => /searchpage/.test(x.url)));
  } finally { stub.restore(); }
});

test("Best value blends market value with launch MSRP; Google Shopping offer pages are kept and labeled", () => {
  const rows = [
    { id: "a", title: "RTX 5070", totalPrice: 560, itemPrice: 560, shippingKnown: true, condition: "new", relevance: 1, url: "https://www.amazon.com/dp/B0A" },
    { id: "b", title: "RTX 5070", totalPrice: 600, itemPrice: 600, shippingKnown: true, condition: "new", relevance: 1, url: "https://www.newegg.com/p/N1" },
    { id: "c", title: "RTX 5070", totalPrice: 640, itemPrice: 640, shippingKnown: true, condition: "new", relevance: 1, url: "https://www.walmart.com/ip/1" },
    { id: "d", title: "RTX 5070", totalPrice: 680, itemPrice: 680, shippingKnown: true, condition: "new", relevance: 1, url: "https://www.bestbuy.com/site/x/1.p" }
  ];
  const market = buildMarket(rows);
  const plain = rankDeals(rows, market, { query: "RTX 5070" });
  const withMsrp = rankDeals(rows, market, { query: "RTX 5070", msrp: 549 });
  const score = (list, id) => list.find(x => x.id === id).score;
  assert.ok(score(withMsrp, "d") <= score(plain, "d"), "listings far over MSRP lose value");
  const { items } = qualifyOffers([{ provider: "Store price search", marketplace: "bestbuy", seller: "Best Buy", title: "NVIDIA GeForce RTX 5070 12GB", itemPrice: 549, totalPrice: 549, shipping: 0, shippingKnown: false, defaultCondition: "new", url: "https://www.google.com/shopping/product/123456789?prds=oid:1" }], { query: "RTX 5070", category: "GPU", condition: "any" });
  assert.equal(items.length, 1);
  assert.equal(items[0].linkType, "google");
});

test("Google Shopping offers are shown only when resolved to the store's real item page", async () => {
  const g = id => "https://www.google.com/shopping/product/" + id + "?prds=oid:" + id;
  const stub = stubFetch({
    serper: ({ body, path }) => {
      if (path === "/shopping") return { shopping: body.q.startsWith("used ") || body.q.startsWith("refurbished ") ? [] : [
        { title: "Palit GeForce RTX 5090 GameRock 32GB", source: "eBay", price: "$2,890.00", link: g(1) },
        { title: "Gigabyte GeForce RTX 5090 Gaming OC 32G", source: "Best Buy", price: "$2,999.99", link: g(2) },
        { title: "ASUS TUF Gaming GeForce RTX 5090 32GB", source: "Newegg.com", price: "$3,099.99", link: g(3) }
      ] };
      if (/GameRock/.test(body.q)) return { organic: [
        { title: "rtx 5090 for sale | eBay", link: "https://www.ebay.com/sch/i.html?_nkw=rtx+5090" },
        { title: "Palit GeForce RTX 5090 GameRock 32GB GDDR7 Graphics Card | eBay", link: "https://www.ebay.com/itm/226611223344" }
      ] };
      if (/Gaming OC 32G/.test(body.q)) return { organic: [
        { title: "Gigabyte GeForce RTX 5090 Gaming OC 32G Graphics Card - Best Buy", link: "https://www.bestbuy.com/site/gigabyte-rtx-5090-gaming-oc/6615929.p?skuId=6615929" }
      ] };
      return { organic: [{ title: "RTX 5090 graphics cards - Newegg.com", link: "https://www.newegg.com/p/pl?d=rtx+5090" }] };
    }
  });
  try {
    const result = await searchPartsSniper({ query: "RTX 5090", category: "GPU", condition: "any", marketplaces: ["ebay", "bestbuy", "newegg"], providerKeys: keys() });
    const urls = result.ranked.map(x => x.url).sort();
    // eBay offers seen only through Google are not shown (can't be confirmed live).
    assert.deepEqual(urls, ["https://www.bestbuy.com/site/gigabyte-rtx-5090-gaming-oc/6615929.p?skuId=6615929"]);
    assert.ok(!stub.calls.some(c => /GameRock/.test(c.body?.q || "")), "no credit spent matching an eBay offer");
    assert.ok(result.ranked.every(x => x.linkType === "listing"));
    assert.ok(!result.ranked.some(x => /google\.|\/sch\/|\/pl\?/.test(x.url)), "no Google or search pages");
  } finally { stub.restore(); }
});

test("'Ultra 7 265KF ... RTX 5090' prebuilt is not shown as a GPU", () => {
  const r = evaluateListing({ title: "ArsenalPC - Ultra 7 265KF - RTX 5090 - 2TB NVMe SSD - 64GB DDR5 Memory", query: "RTX 5090", category: "GPU" });
  assert.equal(r.ok, false);
  assert.ok(["complete-system", "laptop-or-system"].includes(r.reason), r.reason);
});

test("GPU: laptops, whole PCs and bare PCBs are not shown as graphics cards", () => {
  const no = t => evaluateListing({ title: t, query: t.includes("5070") ? "RTX 5070 Ti" : "RTX 5090", category: "GPU" });
  for (const t of [
    "Razer Blade 16 240Hz QHD+ 2025 Ryzen AI 9 HX 370 64GB RAM 4TB SSD RTX 5090",
    "ASUS ROG Strix SCAR 16 Ultra 9 HX 32GB RAM RTX 5090",
    "Nvidia RTX 5090 MSI Raider 18 HX AI A2XWJG-416US 18\" QHD+ 240hz, 64gb Ddr5 2tb",
    "ASUS ROG EDITION 20 RTX 5090 Gaming PC | 9950X3D2 | 96GB RAM CL28 | 6TB SSD",
    "MSI GeForce RTX 5070 Ti 16GB PCB only - no cooler",
    "Gigabyte RTX 5070 Ti Gaming OC 16G graphics card PCB",
    "2pcs Cooling Fan Video Graphics Card for MSI RX5500XT 8GB MECH OC Graphics Card RTX 5090",
    "For ASUS TUF RX6700XT/6800XT/6900XT/6950XT GAMING Series Graphics Card Heatsink RTX 5090",
    "NVIDIA RTX NVLink Bridge 4-Slot for 3090 / 30 Series P3657 GPU SLI RTX 5090",
    "Gigabyte AORUS RTX 5090 Gaming Box Water-Cooled External Graphics Card eGPU"
  ]) assert.equal(no(t).ok, false, t);
  for (const t of [
    "NVIDIA RTX 5090 32GB 575W pulled from NEW DELL Alienware Area-51 0 Hours",
    "ASUS TUF GeForce RTX 5090 32GB GDDR7 Gaming OC Edition",
    "MSI GeForce RTX 5070 Ti 16G Gaming Trio OC Graphics Card"
  ]) assert.equal(no(t).ok, true, t);
});

test("Serper per-second rate limit (429) is retried, not treated as out of credits", async () => {
  let n = 0;
  const stub = stubFetch({
    serper: ({ path }) => {
      if (path === "/shopping" && n++ === 0) return { status: 429, body: { message: "Rate limit exceeded. You are allowed to submit up to 5 requests per second to this API." } };
      return path === "/shopping" ? { shopping: [{ title: "Corsair RM650e 650W 80 PLUS Gold Power Supply", source: "Newegg.com", price: "$79.99", link: "https://www.newegg.com/p/N82E16817139313" }] } : { organic: [] };
    }
  });
  try {
    const result = await searchPartsSniper({ query: "650W PSU", category: "Power Supply / PSU", condition: "new", marketplaces: ["newegg"], providerKeys: keys() });
    assert.equal(result.ranked.length, 1);
    assert.ok(!result.providers.some(p => p.status !== "ok"));
  } finally { stub.restore(); }
});

test("eBay live check: sold, removed, for-parts and auction-only pages are hidden; live price wins", async () => {
  const { parseEbayItemPage } = await import("../api/_lib/verify.js");
  const live = (price, extra = "") => `<h1 class="x-item-title__mainTitle"><span class="ux-textspans ux-textspans--BOLD">EVGA GTX 1660 Super 6GB</span></h1><div class="x-price-primary" data-testid="x-price-primary"><span class="ux-textspans">${price}</span></div>${extra}<a>Buy It Now</a>`;
  assert.equal(parseEbayItemPage("<h1>We looked everywhere!</h1>", 404).reason, "listing-removed");
  assert.equal(parseEbayItemPage("<h1>We looked everywhere!</h1> Looks like this page is missing.", 200).reason, "listing-removed");
  assert.equal(parseEbayItemPage(live("US $99.00", "<div>This listing sold on Mon, Oct 6 at 9:12 PM.</div>")).reason, "sold-or-ended");
  assert.equal(parseEbayItemPage(live("US $99.00", "<div>This listing was ended by the seller because the item is no longer available.</div>")).reason, "sold-or-ended");
  assert.equal(parseEbayItemPage(live("US $40.00", '<div class="x-item-condition-text"><div><span class="ux-textspans">For parts or not working</span></div></div>')).reason, "for-parts");
  assert.equal(parseEbayItemPage('<div class="x-price-primary"><span class="ux-textspans">US $50.00</span></div><button>Place bid</button>').reason, "auction-only");
  const ok = parseEbayItemPage(live("US $1,129.99"));
  assert.equal(ok.live, true);
  assert.equal(ok.price, 1129.99);
  assert.equal(ok.title, "EVGA GTX 1660 Super 6GB");
  assert.deepEqual(parseEbayItemPage(live("US $20.00 to US $45.00")).range, [20, 45]);
  assert.equal(parseEbayItemPage("<html>Pardon Our Interruption... captcha</html>").live, null);
});

test("pages read saved snapshots: no paid search, pending models never trigger one", async () => {
  const { default: overview } = await import("../api/parts/overview.js");
  const { default: deals } = await import("../api/deals/search.js");
  (await import("../api/_lib/snapshots.js")).clearSnapshotCache();
  const original = globalThis.fetch;
  const fetched = [];
  const listing = (p, cond) => ({ id: "s|" + p, title: "MSI GeForce GTX 1660 Super 6GB", source: "Newegg", marketplace: "newegg", condition: cond, totalPrice: p, itemPrice: p, shipping: 0, shippingKnown: true, url: "https://www.newegg.com/p/N82E1" + p, linkType: "listing", provider: "Store price search", score: 50 });
  globalThis.fetch = async url => {
    fetched.push(String(url));
    if (/models\/gtx-1660-super\.json$/.test(url)) return { ok: true, json: async () => ({ model: "GTX 1660 Super", searchedAt: new Date().toISOString(), market: { median: 150 }, results: [listing(140, "used"), listing(199, "new")], providers: [] }) };
    if (/raw\.githubusercontent\.com/.test(url)) return { ok: false, status: 404, json: async () => ({}) };
    throw new Error("paid search attempted: " + url);
  };
  const prev = process.env.SNAPSHOTS_OFF;
  delete process.env.SNAPSHOTS_OFF;
  try {
    let body;
    const res = { setHeader() {}, status() { return this; }, json(x) { body = x; return x; } };
    await overview({ method: "GET", query: { group: "gpu", series: "gtx16" } }, res);
    const card = body.items.find(x => x.id === "GTX 1660 Super");
    assert.equal(card.available, true);
    assert.equal(card.usedFrom, 140);
    assert.equal(card.newFrom, 199);
    assert.ok(body.items.find(x => x.id === "GTX 1630").pending, "unsaved model is pending, not searched");
    await deals({ method: "GET", query: { q: "GTX 1660 Super", category: "GPU", condition: "new", model: "GTX 1660 Super" } }, res);
    assert.equal(body.snapshot, true);
    assert.deepEqual(body.results.map(x => x.totalPrice), [199]);
    assert.ok(fetched.every(u => /raw\.githubusercontent\.com/.test(u)), "only saved files were read");
  } finally {
    globalThis.fetch = original;
    if (prev !== undefined) process.env.SNAPSHOTS_OFF = prev;
  }
});

test("Flipper Deals sections are computed from saved listings", async () => {
  const { flipperSection, ddr4StickInfo } = await import("../api/_lib/flipper.js");
  assert.deepEqual(ddr4StickInfo("G.Skill Ripjaws V 16GB (2x8GB) DDR4 3600 CL16"), { sticks: 2, speed: "3600" });
  assert.deepEqual(ddr4StickInfo("Lot of 4 Corsair Vengeance 8GB DDR4 3200MHz Desktop RAM"), { sticks: 4, speed: "3200" });
  assert.equal(ddr4StickInfo("Kingston 8GB DDR4 2666 Desktop"), null, "slower than 3000MHz");
  assert.equal(ddr4StickInfo("Crucial 32GB (2x16GB) DDR4 3200"), null, "not 8GB sticks");
  const L = (title, p, extra = {}) => ({ id: title, title, totalPrice: p, itemPrice: p, condition: "new", url: "https://www.newegg.com/p/" + encodeURIComponent(title), source: "Newegg", marketplace: "newegg", ...extra });
  const many = (title, prices, extra) => prices.map((p, k) => L(title + " #" + k, p, extra));
  const files = {
    // DDR4 market ≈ $70 per pair: $40/pair lots are deals, $68 is not, ECC is skipped.
    "models/8gb-ddr4-3200.json": [L("Lot of 4 Corsair 8GB DDR4 3200MHz Desktop RAM", 80, { condition: "used" }), L("HyperX 8GB DDR4 2666", 12), L("SK hynix 8GB DDR4 3200 ECC UDIMM", 20, { condition: "used" })],
    "models/16gb-ddr4-3200.json": [L("G.Skill 16GB (2x8GB) DDR4 3200", 39.99), ...many("Corsair 16GB (2x8GB) DDR4 3200 RGB", [68, 70, 72, 75], { condition: "used" })],
    // PSU market per wattage; only >=10% under it.
    "models/650w-psu.json": [L("EVGA 650 BR 650W 80+ Bronze Power Supply", 49.99), ...many("Corsair CX650 650W 80+ Bronze", [70, 72, 75], { condition: "used" })],
    "models/750w-80-gold-psu.json": [L("Corsair RM750e 750W 80+ Gold", 79.99), ...many("MSI A750GL 750W 80+ Gold", [99, 100, 105], { condition: "used" })],
    // Cases: RGB, Micro-ATX or bigger, <= $52; no open-air, no Mini-ITX.
    "models/rgb-gaming-pc-case.json": [L("Montech AIR 100 ARGB Micro ATX Mid Tower Case", 49.99), L("Lian Li Lancool 216 RGB ATX Case", 99.99), L("Open Air RGB ATX Test Bench", 25), L("Cooler Master NR200 Mini ITX RGB case", 45), L("Zalman T6 ATX Mid Tower Case", 35)],
    "models/ryzen-5-3600.json": [L("AMD Ryzen 5 3600 Processor", 55, { condition: "used" }), ...many("AMD Ryzen 5 3600", [70, 72, 75], { condition: "used" })],
    "models/ryzen-7-5800x3d.json": [L("AMD Ryzen 7 5800X3D", 199, { condition: "used" }), ...many("AMD Ryzen 7 5800X3D", [250, 260, 270], { condition: "used" })],
    // GPUs: appeal first, price must still be justified.
    "models/rtx-5060.json": [L("ZOTAC RTX 5060 8GB", 290, { condition: "used" }), ...many("RTX 5060 8GB", [340, 350, 360], { condition: "used" })],
    "models/rtx-3070.json": [L("EVGA RTX 3070 8GB", 220, { condition: "used" }), ...many("RTX 3070 8GB", [255, 260, 270], { condition: "used" })],
    "models/rtx-5090.json": [L("ASUS RTX 5090 32GB", 3900, { condition: "used" }), ...many("RTX 5090 32GB", [4500, 4600, 4700], { condition: "used" })]
  };
  const read = async path => files[path] ? { searchedAt: new Date().toISOString(), results: files[path] } : null;
  const ram = await flipperSection("ddr4", read);
  assert.deepEqual(ram.listings.map(x => [x.perPair, x.sticks]), [[39.99, 2], [40, 4]], "per-pair price, < $65, >=10% under market, no ECC");
  assert.ok(ram.listings[0].underPct >= 10 && ram.listings[0].market > 60);
  const psu = await flipperSection("psu", read);
  assert.deepEqual(psu.listings.map(x => x.tag), ["650W Bronze", "750W Gold"], "only under-market units; 650 before 750");
  const cs = await flipperSection("cases", read);
  assert.deepEqual(cs.listings.map(x => x.totalPrice), [49.99], "RGB, Micro-ATX+, <= $52, no open-air / Mini-ITX / non-RGB");
  const cpu = await flipperSection("ryzen", read);
  assert.deepEqual(cpu.listings.map(x => x.model), ["Ryzen 5 3600"], "never more than $65");
  const gpu = await flipperSection("gpu", read);
  assert.equal(gpu.listings[0].model, "RTX 5060", "newer high-appeal card beats a cheaper older one");
  assert.ok(gpu.listings.findIndex(x => x.model === "RTX 5090") > gpu.listings.findIndex(x => x.model === "RTX 3070"), "price must justify itself");
});

test("Deal Hunt answers catalog targets from saved listings without a paid search", async () => {
  const { default: sniper } = await import("../api/parts/sniper.js");
  (await import("../api/_lib/snapshots.js")).clearSnapshotCache();
  const original = globalThis.fetch;
  const L = (p, cond, mp = "newegg") => ({ id: mp + p, title: "MSI GeForce GTX 1660 Super Ventus XS 6GB", source: mp, marketplace: mp, condition: cond, totalPrice: p, itemPrice: p, shipping: 0, shippingKnown: true, url: "https://www." + mp + ".com/p/" + p, linkType: "listing", relevance: 1 });
  const fetched = [];
  globalThis.fetch = async url => {
    fetched.push(String(url));
    if (/models\/gtx-1660-super\.json$/.test(url)) return { ok: true, json: async () => ({ searchedAt: new Date().toISOString(), results: [L(150, "used"), L(199, "new"), L(120, "used", "aliexpress")] }) };
    throw new Error("paid search attempted: " + url);
  };
  const prev = process.env.SNAPSHOTS_OFF;
  delete process.env.SNAPSHOTS_OFF;
  try {
    let body;
    await sniper({ method: "POST", body: { targets: [{ query: "gtx 1660 super", category: "GPU", condition: "used" }], marketplaces: ["newegg", "ebay"], providerKeys: keys() } },
      { status() { return this; }, json(x) { body = x; return x; } });
    const r = body.results[0];
    assert.equal(r.available, true);
    assert.deepEqual(r.results.map(x => x.totalPrice), [150], "used only, selected stores only");
    assert.match(r.providers[0].name, /Saved listings/);
    assert.ok(fetched.every(u => /raw\.githubusercontent\.com/.test(u)));
  } finally {
    globalThis.fetch = original;
    if (prev !== undefined) process.env.SNAPSHOTS_OFF = prev;
  }
});

test("shipping: unknown is estimated by part type; big retailers ship free over $35", async () => {
  const { shippingFields } = await import("../api/_lib/market.js");
  assert.deepEqual(shippingFields({ itemPrice: 32, shippingKnown: false }, "ebay", "GPU"), { shipping: 15, shippingKnown: false, shippingEstimated: true, totalPrice: 47 });
  assert.equal(shippingFields({ itemPrice: 32, shipping: 15, shippingKnown: true }, "ebay", "GPU").totalPrice, 47);
  assert.equal(shippingFields({ itemPrice: 189.99, shippingKnown: false }, "newegg", "GPU").totalPrice, 189.99);
  assert.equal(shippingFields({ itemPrice: 20, shippingKnown: false }, "newegg", "RAM / Memory").totalPrice, 26);
  assert.equal(shippingFields({ itemPrice: 40, shippingKnown: false }, "ebay", "PC Case").totalPrice, 65);
});

test("eBay Browse API: auctions are skipped, Buy It Now kept, links cleaned", async () => {
  const { searchEbay } = await import("../api/_lib/market.js");
  const env = { ...process.env };
  process.env.EBAY_CLIENT_ID = "id"; process.env.EBAY_CLIENT_SECRET = "secret";
  const original = globalThis.fetch;
  const headers = [], urls = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("/oauth2/token")) return { ok: true, status: 200, json: async () => ({ access_token: "t", expires_in: 7200 }) };
    headers.push(opts.headers); urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ itemSummaries: [
      { itemId: "v1|1|0", title: "EVGA GTX 1660 Super", price: { value: "99" }, buyingOptions: ["FIXED_PRICE"], itemWebUrl: "https://www.ebay.com/itm/111111111111?_skw=x&hash=y", image: { imageUrl: "https://i.ebayimg.com/images/g/abc/s-l225.jpg" } },
      { itemId: "v1|2|0", title: "MSI GTX 1660 Super", price: { value: "60" }, buyingOptions: ["AUCTION", "FIXED_PRICE"], itemWebUrl: "https://www.ebay.com/itm/222222222222" },
      { itemId: "v1|3|0", title: "ASUS GTX 1660 Super", price: { value: "51", currency: "USD" }, buyingOptions: ["FIXED_PRICE"], itemLocation: { country: "CA" }, itemWebUrl: "https://www.ebay.com/itm/333333333333" }
    ] }) };
  };
  try {
    const offers = await searchEbay({ query: "GTX 1660 Super", condition: "any" });
    assert.deepEqual(offers.map(o => o.url), ["https://www.ebay.com/itm/111111111111"]);
    assert.equal(offers[0].image, "https://i.ebayimg.com/images/g/abc/s-l225.jpg", "the listing's own photo");
    assert.match(headers[0]["X-EBAY-C-ENDUSERCTX"], /zip%3D32832/);
    assert.ok(urls[0].includes("itemLocationCountry%3AUS"), "US sellers only");
  } finally { globalThis.fetch = original; process.env = env; }
});

test("saved eBay listings: sold-out/ended ones dropped, live price used", async () => {
  const { checkEbayAvailability } = await import("../api/_lib/market.js");
  const env = { ...process.env };
  process.env.EBAY_CLIENT_ID = "id2"; process.env.EBAY_CLIENT_SECRET = "secret2";
  const original = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes("/oauth2/token")) return { ok: true, status: 200, json: async () => ({ access_token: "t", expires_in: 7200 }) };
    // One getItem / getItemByLegacyId call per listing (bulk getItems is 403).
    const u = String(url);
    if (u.includes("legacy_item_id=111111111111")) return { ok: true, status: 200, json: async () => ({ itemId: "v1|111111111111|0", title: "RTX 3070", price: { value: "105.00" }, estimatedAvailabilities: [{ estimatedAvailabilityStatus: "IN_STOCK" }], shippingOptions: [{ shippingCost: { value: "12.50" } }] }) };
    if (u.includes("legacy_item_id=222222222222")) return { ok: true, status: 200, json: async () => ({ itemId: "v1|222222222222|0", title: "RTX 3070", price: { value: "90.00" }, estimatedAvailabilities: [{ estimatedAvailabilityStatus: "OUT_OF_STOCK" }] }) };
    if (u.includes("legacy_item_id=444444444444")) return { ok: true, status: 200, json: async () => ({ itemId: "v1|444444444444|0", title: "EVGA RTX 3070 FTW3", description: "<p>This auction is for the box and the contents shown in the picture.</p>", price: { value: "150.00" }, estimatedAvailabilities: [{ estimatedAvailabilityStatus: "IN_STOCK" }] }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const L = (id, p, extra = {}) => ({ id, marketplace: "ebay", url: "https://www.ebay.com/itm/" + id, itemPrice: p, shipping: 15, shippingKnown: false, shippingEstimated: true, totalPrice: p + 15, ...extra });
  try {
    const r = await checkEbayAvailability([L("111111111111", 99), L("222222222222", 80), L("333333333333", 70, { providerItemId: "v1|333333333333|0" }), L("444444444444", 140), { id: "nw", marketplace: "newegg", totalPrice: 120 }]);
    assert.deepEqual(r.items.map(x => x.id), ["111111111111", "nw"], "out of stock, vanished (ended) and box-only listings removed; other stores untouched");
    assert.equal(r.items[0].totalPrice, 117.5, "live price + live shipping");
    assert.equal(r.items[0].liveChecked, true);
    assert.equal(r.removed, 3);
  } finally { globalThis.fetch = original; process.env = env; }
});

test("PSU: desktop units only (no chargers, office/OEM, server or peak-rated junk)", () => {
  const ok = t => evaluateListing({ title: t, query: "650W PSU", category: "Power Supply / PSU" }).ok;
  for (const t of ["New--Power Star Yellow 650w-MAX 12cm-Fan ATX Power Supply 20+4pin", "442036-001 HP Workstation xw6600 650W PSU",
    "Charger for Rattan LM 650W Folding Fat Tire E-Bike", "New SHARK 650W ATX12V Replacement PC Power Supply", "Delta 650W 1U redundant server power supply"])
    assert.equal(ok(t), false, t);
  for (const t of ["Thermaltake Smart BM3 80+ Bronze ATX 3.0 650W Semi-Modular", "Gigabyte P650 Power Supply, 80 Plus Bronze, 650w Max.",
    "650W ATX Power Supply 80 Plus Gold Non-Modular", "SEGOTEP GN650W PSU"])
    assert.equal(ok(t), true, t);
  const ok750 = t => evaluateListing({ title: t, query: "750W PSU", category: "Power Supply / PSU" }).ok;
  assert.equal(ok750("Thermaltake Smart 750W ATX Power Supply"), false, "750W needs an 80 Plus rating");
  assert.equal(ok750("Rosewill 750W 80+ White ATX Power Supply"), true);
  assert.equal(ok750("Corsair CX750 750W 80 Plus Bronze"), true);
});

test("cases: size / lighting / color read from titles; models only keep matching cases", async () => {
  const { caseAttributes } = await import("../shared/caseAttrs.js");
  assert.deepEqual(caseAttributes("Montech AIR 903 Base White ATX Mid Tower Case ARGB"), { Size: "ATX", Lighting: "ARGB", Color: "White" });
  assert.deepEqual(caseAttributes("Thermaltake Versa H18 Black Micro ATX Case"), { Size: "Micro ATX", Lighting: "No RGB", Color: "Black" });
  assert.deepEqual(caseAttributes("Cooler Master NR200 Mini ITX RGB case"), { Size: "Mini ITX", Lighting: "RGB", Color: "Other" });
  const ok = (t, q) => evaluateListing({ title: t, query: q, category: "PC Case" }).ok;
  assert.equal(ok("Corsair 4000D Airflow Black ATX Mid Tower", "White PC case"), false);
  assert.equal(ok("Montech AIR 903 Base White ATX Mid Tower Case ARGB", "White PC case"), true);
  assert.equal(ok("Thermaltake Versa H18 Black Micro ATX Case", "ATX mid tower PC case"), false);
  assert.equal(ok("Zalman T6 ATX Mid Tower Case", "ARGB PC case"), false);
});

test("deal alerts: great deals from saved listings, each sent once, no est. profit or FlipScout prefix", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { findGreatDeals, sendAlerts } = await import("./deal-alerts.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fs-alerts-"));
  mkdirSync(join(dir, "models"));
  const L = (t, p, c = "used") => ({ id: t + p, title: t, totalPrice: p, itemPrice: p, condition: c, url: "https://www.ebay.com/itm/" + (100000000000 + p), source: "eBay", marketplace: "ebay", sellerFeedback: 99.8 });
  writeFileSync(join(dir, "models", "rtx-5060.json"), JSON.stringify({ searchedAt: new Date().toISOString(), results: [L("ZOTAC RTX 5060 8GB", 260), L("RTX 5060 8GB a", 400), L("RTX 5060 8GB b", 410), L("RTX 5060 8GB c", 420), L("RTX 5060 8GB d", 430)] }));
  const deals = await findGreatDeals(dir);
  assert.equal(deals.length, 1);
  assert.equal(deals[0].market, 400, "resale = 35th percentile of used listings, not the $410 median");
  assert.equal(deals[0].profit, 76, "$400 less 13% fees and $12 shipping − $260");
  const posts = [];
  const fakeFetch = async (url, opts) => { posts.push({ url, opts }); return { ok: true }; };
  const noon = new Date("2026-10-13T16:00:00Z");
  const first = await sendAlerts(deals, { topic: "t", fetchImpl: fakeFetch, now: noon });
  assert.equal(first.sent.length, 1);
  assert.doesNotMatch(posts[0].opts.body, /profit/i, "no estimated-profit line");
  assert.equal(posts[0].opts.headers.Title, "Tier 2: RTX 5060 $260", "tier first, no 'FlipScout deal:' prefix");
  assert.match(posts[0].opts.body, /^\$260 incl\. shipping · resale ~\$400 \(35% under\)\nZOTAC RTX 5060 8GB$/);
  assert.equal(posts[0].opts.headers.Click, deals[0].url);
  const again = await sendAlerts(deals, { topic: "t", alerted: first.sent, fetchImpl: fakeFetch, now: noon });
  assert.equal(again.sent.length, 0, "never alerted twice");
  // Quiet hours: nothing between 3am and 8am Eastern.
  const night = await sendAlerts(deals, { topic: "t", fetchImpl: fakeFetch, now: new Date("2026-10-13T09:30:00Z") });
  assert.equal(night.sent.length, 0);
  assert.equal(night.quiet, true);
  // Sold-out (not confirmed by eBay) or price went up: not sent.
  const soldOut = await sendAlerts(deals, { topic: "t", fetchImpl: fakeFetch, now: noon, verify: async () => new Map() });
  assert.equal(soldOut.sent.length, 0);
  const pricier = await sendAlerts(deals, { topic: "t", fetchImpl: fakeFetch, now: noon, verify: async urls => new Map(urls.map(u => [u, 300])) });
  assert.equal(pricier.sent.length, 0);
  const live = await sendAlerts(deals, { topic: "t", fetchImpl: fakeFetch, now: noon, verify: async urls => new Map(urls.map(u => [u, 260])) });
  assert.equal(live.sent.length, 1);
});

test("deal alerts: ranked by value, mixed part types, ❗ on great deals", async () => {
  const { sendAlerts, valueScore, diversify } = await import("./deal-alerts.mjs");
  const D = (sectionId, n, underPct, itemProfit, extra = {}) => ({ key: sectionId + n, sectionId, url: "https://example.com/" + sectionId + n, title: sectionId + " " + n, section: sectionId, price: 50, market: 80, underPct, itemProfit, profit: itemProfit, score: valueScore(underPct, itemProfit), ...extra });
  // A 46-drive SSD lot with a big total profit but a small per-drive margin
  // ranks under a single card that's far under its market.
  assert.ok(valueScore(40, 130) > valueScore(18, 11));
  const deals = [
    ...Array.from({ length: 8 }, (_, i) => D("bulkssd", i, 30, 20)),
    ...Array.from({ length: 4 }, (_, i) => D("nvme500", i, 29, 18)),
    ...Array.from({ length: 6 }, (_, i) => D("gpu", i, 28, 60)),
    D("psu", 0, 20, 15), D("mobo", 0, 20, 30), D("ryzen", 0, 15, 12),
    D("gpu", "great", 52, 106, { great: true })
  ].sort((a, b) => b.score - a.score);
  assert.deepEqual(diversify(deals).slice(0, 4).map(d => d.sectionId), ["gpu", "bulkssd", "gpu", "mobo"], "best first, then other part types");
  const posts = [];
  const fakeFetch = async (url, opts) => { posts.push(opts); return { ok: true }; };
  const noon = new Date("2026-10-13T16:00:00Z");
  const r = await sendAlerts(deals, { topic: "t", fetchImpl: fakeFetch, now: noon });
  const fams = r.log.map(x => x.f);
  assert.equal(fams.filter(f => f === "ssd").length, 2, "SSD sections share one family, 2 per batch");
  assert.equal(fams.filter(f => f === "gpu").length, 3, "GPUs get 3 per batch");
  assert.deepEqual(new Set(fams), new Set(["ssd", "gpu", "psu", "mobo", "cpu"]));
  assert.equal(posts[0].headers.Tags, "exclamation,moneybag", "great deal first, with ❗");
  assert.equal(posts[0].headers.Priority, "urgent", "tier 1 = urgent");
  assert.match(posts[0].headers.Title, /^Tier 1: /);
  assert.doesNotMatch(posts[0].body, /Great deal!/, "the tier replaces the 'Great deal!' line");
  assert.equal(posts[1].headers.Tags, "moneybag");
  // A family that already had its day's alerts only gets great deals.
  const recent = Array.from({ length: 14 }, () => ({ f: "gpu", at: noon.toISOString() }));
  const later = await sendAlerts(deals, { topic: "t", fetchImpl: fakeFetch, now: noon, recent });
  assert.deepEqual(later.sent.filter(k => k.startsWith("gpu")), ["gpugreat"]);
});

test("deal alerts: GPUs over launch MSRP still alert when far under the used market (Natalie, Dec 2026)", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { findGreatDeals } = await import("./deal-alerts.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fs-alerts2-"));
  mkdirSync(join(dir, "models"));
  const L = (t, p) => ({ id: t + p, title: t, totalPrice: p, itemPrice: p, condition: "used", url: "https://www.ebay.com/itm/" + (200000000000 + p), source: "eBay", marketplace: "ebay", sellerFeedback: 99.8 });
  writeFileSync(join(dir, "models", "rtx-4070.json"), JSON.stringify({ msrp: 599, results: [L("RTX 4070 12GB", 569), L("RTX 4070 12GB a", 760), L("RTX 4070 12GB b", 770), L("RTX 4070 12GB c", 780), L("RTX 4070 12GB d", 790)] }));
  writeFileSync(join(dir, "models", "rtx-5060.json"), JSON.stringify({ msrp: 299, results: [L("RTX 5060 8GB", 300), L("RTX 5060 8GB a", 420), L("RTX 5060 8GB b", 430), L("RTX 5060 8GB c", 440), L("RTX 5060 8GB d", 450)] }));
  const deals = await findGreatDeals(dir);
  assert.deepEqual(deals.map(d => d.model).sort(), ["RTX 4070", "RTX 5060"], "the $300 5060 is over its $299 MSRP but 29% under its $420 resale");
});

test("newegg: search-page JSON becomes real listings and combo deals", async () => {
  const { neweggOffers, neweggCombos, neweggItemUrl } = await import("./newegg.mjs");
  const cell = (item, title, price, extra = {}) => ({ ItemCell: { Item: item, FinalPrice: price, Instock: true, Active: "1", ShippingCharge: 0.01, ShipFromCountryName: "United States", Description: { Title: title, UrlKeywords: "slug" }, Feature: { IsNew: true }, Seller: { SellerName: null }, Image: { ItemCellImageName: "a.jpg" }, ...extra } });
  const offers = neweggOffers({ Products: [
    cell("14-932-658", "GIGABYTE RTX 3060 12GB", 259.99),
    cell("9SIBTK0KCS5957", "MSI RTX 3060 12GB", 249, { ParentItem: "14-932-433", Seller: { SellerName: "roboshine" } }),
    cell("14-111-111", "Sold out RTX 3060", 199, { Instock: false }),
    cell("9SIXXXX", "Overseas RTX 3060", 150, { ShipFromCountryName: "China" }),
    cell("11-222-333", "Refurb RTX 3060", 210, { Feature: { IsRefurbished: true } })
  ] });
  assert.deepEqual(offers.map(o => o.itemPrice), [259.99, 249, 210]);
  assert.equal(offers[0].url, "https://www.newegg.com/slug/p/N82E16814932658");
  assert.equal(offers[1].url, "https://www.newegg.com/slug/p/N82E16814932433?Item=9SIBTK0KCS5957");
  assert.equal(offers[1].seller, "roboshine");
  assert.equal(offers[2].structuredCondition, "refurbished");
  assert.equal(offers[0].shippingKnown, false, "0.01 placeholder is not a stated shipping price");
  assert.equal(neweggItemUrl("2AM-009W-00096"), "https://www.newegg.com/p/2AM-009W-00096");
  const it = (n, t, p) => ({ ItemNumber: n, Count: 1, IsGift: false, ItemInfo: { FinalPrice: p, Instock: true, Description: { Title: t } } });
  const combos = neweggCombos({ Products: [
    { IsCombo: true, ComboCell: { ComboID: "4888188", StockForCombo: 1, ComboDiscountAmount: 80, SolutionDescription: "CPU Motherboard Combo", Items: [it("19-118-628", "Intel Core Ultra 7 270K Plus Processor", 330), it("13-145-526", "GIGABYTE Z890 AORUS ELITE ATX LGA 1851 Motherboard", 249.99)] } },
    { IsCombo: true, ComboCell: { ComboID: "1", StockForCombo: 1, ComboDiscountAmount: 0, Items: [it("a", "Case", 80), it("b", "PSU", 90)] } }
  ] });
  assert.equal(combos.length, 1, "combos without a discount are skipped");
  assert.equal(combos[0].separate, 579.99);
  assert.equal(combos[0].comboPrice, 499.99);
  assert.equal(combos[0].savings, 80);
  assert.deepEqual(combos[0].kinds, ["cpu", "motherboard"]);
  assert.equal(combos[0].url, "https://www.newegg.com/Product/ComboDealDetails?ItemList=Combo.4888188");
});

test("box-only listings are rejected; cards that come with a box are kept", async () => {
  const { evaluateListing, BOX_SCAM_DESCRIPTION_RE } = await import("../api/_lib/matching.js");
  const ok = t => evaluateListing({ title: t, query: "RTX 3070", category: "GPU" }).ok;
  assert.equal(ok("EVGA GeForce RTX 3070 FTW3 Ultra 8GB GDDR6 Ray Tracing DLSS PCIe 4.0 Box"), false);
  assert.equal(ok("Box for EVGA RTX 3070 FTW3"), false);
  assert.equal(ok("EVGA RTX 3070 FTW3 just the box"), false);
  assert.equal(ok("EVGA RTX 3070 XC3 Box and contents shown"), false);
  assert.equal(ok("MSI GeForce RTX 3070 VENTUS 3X OC 8GB GDDR6 Graphics Card w/ Original Box"), true);
  assert.equal(ok("MSI GeForce RTX 3070 GAMING Z Trio LHR 8GB GDDR6 Graphics Card New In Box"), true);
  assert.equal(ok("EVGA RTX 3070 FTW3 Ultra Open Box"), true);
  assert.equal(ok("EVGA RTX 3070 FTW3 Ultra No Box"), true);
  assert.ok(BOX_SCAM_DESCRIPTION_RE.test("This auction is for the box and the contents shown in the picture"));
  assert.ok(!BOX_SCAM_DESCRIPTION_RE.test("Works great, comes with the original box and all accessories."));
});

test("amazon: search-page results become real product listings", async () => {
  const { amazonOffers } = await import("./amazon.mjs");
  const card = (asin, title, price, extra = "") => `<div data-asin="${asin}" data-component-type="s-search-result" class="s-result-item"><img class="s-image" src="https://m.media-amazon.com/images/I/${asin}.jpg"><h2 class="a-size-mini"><a><span>${title}</span></a></h2>${price ? `<span class="a-price" data-a-size="xl"><span class="a-offscreen">$${price}</span></span><span class="a-price a-text-price"><span class="a-offscreen">$999.99</span></span>` : ""}${extra}</div>`;
  const html = card("B0FSTL4VDZ", "ASRock PRO-650G Power Supply - 650W 80 Plus Gold", "49.99", "<span>FREE delivery Thu</span>")
    + card("B0991TZ399", "MSI MAG A650BN 650W 80+ Bronze", "59.99", "<span>$6.99 delivery</span>")
    + card("B0NOPRICE1", "Unavailable 650W PSU", "")
    + card("B0RENEWED1", "MSI RTX 3070 Gaming X Trio (Renewed)", "1,299.00");
  const o = amazonOffers(html);
  assert.deepEqual(o.map(x => x.providerItemId), ["B0FSTL4VDZ", "B0991TZ399", "B0RENEWED1"], "no price → skipped");
  assert.equal(o[0].url, "https://www.amazon.com/dp/B0FSTL4VDZ");
  assert.equal(o[0].itemPrice, 49.99, "the sale price, not the strike-through list price");
  assert.equal(o[0].shippingKnown, true); assert.equal(o[0].shipping, 0);
  assert.equal(o[1].shipping, 6.99); assert.equal(o[1].totalPrice, 66.98);
  assert.equal(o[2].itemPrice, 1299); assert.equal(o[2].structuredCondition, "renewed");
  assert.equal(o[0].image, "https://m.media-amazon.com/images/I/B0FSTL4VDZ.jpg");
});

test("overnight audit misfits: SATA-not-NVMe, CAMM laptop RAM, rack/test-bench cases, portable monitors", () => {
  const ok = (t, q, c) => evaluateListing({ title: t, query: q, category: c }).ok;
  assert.equal(ok("Crucial MX500 500GB M.2 2280 SATA SSD CT500MX500SSD4 NOT NVMe 87% Health", "500GB NVMe SSD", "NVMe SSD"), false);
  assert.equal(ok("Samsung 970 EVO Plus 500GB NVMe M.2", "500GB NVMe SSD", "NVMe SSD"), true);
  assert.equal(ok("Dell 32GB DDR5 5600 CAMM KYHG6V Precision 7670", "32GB DDR5 5600", "RAM"), false);
  assert.equal(ok("Corsair Vengeance 32GB (2x16GB) DDR5 5600MT/s", "32GB DDR5 5600", "RAM"), true);
  assert.equal(ok("Mini ITX Rackmount Case for 10 Inch Rack V2 PC Chassis", "Mini ITX PC case", "PC Case"), false);
  assert.equal(ok("DIY Mini ITX Motherboard Test Bench Open Air Frame Tower PC Computer Case", "Mini ITX PC case", "PC Case"), false);
  assert.equal(ok("Mini-ITX PC Case with 2x120mm ARGB Fans, High Airflow ITX Case", "Mini ITX PC case", "PC Case"), true);
  assert.equal(ok("HotYeah 16.1in IPS 1080p 144Hz Portable Gaming Monitor USB-C", "144Hz gaming monitor", "Monitor"), false);
  assert.equal(ok("ASRock 27 inch Full HD 144Hz IPS Gaming Monitor", "144Hz gaming monitor", "Monitor"), true);
});

test("aliexpress: search-page itemList becomes flagged real item listings", async () => {
  const { aliexpressItems, aliexpressOffers } = await import("./aliexpress.mjs");
  const item = (id, title, price, extra = {}) => ({ productId: id, productType: "natural", title: { displayTitle: title }, image: { imgUrl: "//ae-pic-a1.aliexpress-media.com/kf/" + id + ".webp" }, prices: { salePrice: { currencyCode: "USD", minPrice: price } }, ...extra });
  const list = [item("3256813170166416", "MSI Ventus GeForce RTX 3060 12G", 532.73), item("3256800000000001", "Ad RTX 3060", 99, { productType: "ad" }), item("3256800000000002", "RTX 3060 EUR", 300, { prices: { salePrice: { currencyCode: "EUR", minPrice: 300 } } })];
  const html = `<script>window.x={"data":{"root":{"fields":{"mods":{"itemList":{"content":${JSON.stringify(list)},"x":"]"}}}}}};</script>`;
  const items = aliexpressItems(html);
  assert.equal(items.length, 3);
  const o = aliexpressOffers(items);
  assert.equal(o.length, 1, "ads and non-USD prices skipped");
  assert.equal(o[0].url, "https://www.aliexpress.com/item/3256813170166416.html");
  assert.equal(o[0].itemPrice, 532.73);
  assert.equal(o[0].priceIsRange, true, "flagged as the listing's lowest option");
  assert.equal(o[0].image, "https://ae-pic-a1.aliexpress-media.com/kf/3256813170166416.webp");
});

test("bulk DDR4 lots match the lot model; white ARGB cases need white + ARGB fans", async () => {
  const ok = t => evaluateListing({ title: t, query: "8GB DDR4 desktop RAM lot", category: "RAM / Memory" }).ok;
  assert.equal(ok("OWC 64GB (8x8GB) DDR4 3200MHz Non-ECC UDIMM 288pin Memory RAM"), true);
  assert.equal(ok("Lot of 10 Corsair Vengeance LPX 8GB DDR4 3200 Desktop RAM"), true);
  assert.equal(ok("Patriot Viper Steel 8GB 16GB 32GB DDR4-3200 UDIMM XMP PC RAM Lot"), false, "mixed sizes");
  assert.equal(ok("Kingston 8GB DDR4 3200 SODIMM laptop lot of 6"), false, "laptop");
  const { ddr4StickInfo, whiteArgbCaseOk } = await import("../api/_lib/flipper.js");
  assert.deepEqual(ddr4StickInfo("OWC 64GB (8x8GB) DDR4 3200MHz Non-ECC UDIMM"), { sticks: 8, speed: "3200" });
  assert.equal(whiteArgbCaseOk("SAMA V40 White ATX Mid Tower PC Case, 6 Pre-Installed 120mm ARGB PWM Fans"), true);
  assert.equal(whiteArgbCaseOk("Montech AIR 903 Base Black ATX Mid Tower Case ARGB fans"), false, "not white");
  assert.equal(whiteArgbCaseOk("White Mini ITX case ARGB fans"), false, "Mini-ITX");
});

test("bulk lots: per-drive and per-2-stick math with the $60 caps", async () => {
  const { ssdLotInfo, ddr4StickInfo } = await import("../api/_lib/flipper.js");
  assert.deepEqual(ssdLotInfo('Lot of 10 Samsung 870 EVO 500GB 2.5" SATA SSD'), { count: 10, capacityGb: 500 });
  assert.deepEqual(ssdLotInfo("5x Crucial MX500 1TB SSD"), { count: 5, capacityGb: 1000 });
  assert.deepEqual(ssdLotInfo("10pcs 256GB M.2 NVMe SSD OEM"), { count: 10, capacityGb: 256 });
  assert.equal(ssdLotInfo("SSD lot 128GB 256GB 512GB mixed"), null, "mixed sizes");
  assert.equal(ssdLotInfo("Samsung 970 EVO 500GB NVMe"), null, "single drive");
  assert.equal(ssdLotInfo('ADATA SU720 500GB SATA 2.5" SSD Drive'), null, "2.5-inch is a size, not a count");
  assert.deepEqual(ssdLotInfo("Lot of 3 SSDs Samsung 860 EVO 1TB 2.5in"), { count: 3, capacityGb: 1000 });
  assert.equal(ddr4StickInfo("Lot of 8 8GB DDR4 2666 desktop RAM"), null, "below 3000MHz");
  assert.deepEqual(ddr4StickInfo("Lot of 8 8GB DDR4 3200 desktop RAM"), { sticks: 8, speed: "3200" });
});

test("Flipper bulk DDR4 section: same $59 per 2 sticks limit as the alerts", async () => {
  const { flipperSection, BULK_RAM_MAX_PER_PAIR } = await import("../api/_lib/flipper.js");
  assert.equal(BULK_RAM_MAX_PER_PAIR, 59);
  let n = 0;
  const L = (t, p) => ({ id: "r" + n, title: t, totalPrice: p, itemPrice: p, condition: "used", url: "https://www.ebay.com/itm/" + (300000000000 + n++), source: "eBay", marketplace: "ebay" });
  const rows = { "8GB DDR4 RAM lot": [L("Lot of 4 8GB DDR4 3200 desktop RAM", 117.98), L("Lot of 4 Kingston 8GB DDR4 3200MHz desktop", 118)] };
  const read = async path => { for (const [m, r] of Object.entries(rows)) if (path.includes(m.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""))) return { searchedAt: new Date().toISOString(), results: r }; return null; };
  const s = await flipperSection("bulkram", read);
  assert.deepEqual(s.listings.map(x => x.totalPrice), [117.98], "$58.99 per pair shown, $59.00 not");
});

test("Xeon / X99: each model keeps only its kind of listing", () => {
  const ok = (t, name, category) => evaluateListing({ title: t, query: name, category }).ok;
  const cpu = t => ok(t, "Xeon E5-2680 v4", "Xeon CPU");
  assert.equal(cpu("Intel Xeon E5-2680 v4 SR2N7 2.4GHz 14-Core LGA2011-3 Server CPU Processor"), true);
  assert.equal(cpu("Intel Xeon E5-2680V4 CPU for X99 Motherboard"), true, "'for X99 motherboard' only says what it fits");
  assert.equal(cpu("Matched Pair Intel Xeon E5-2680 V4 CPU"), true);
  assert.equal(cpu("Intel Xeon E5-2680 v3 2.5GHz 12-Core"), false, "v3 is another model");
  assert.equal(cpu("Intel Xeon E5-2699 V4 QS QHVF 2.2GHz"), false, "engineering samples");
  assert.equal(cpu("Dell Precision T5810 Workstation Xeon E5-2680 v4 32GB"), false, "whole workstation");
  assert.equal(cpu("X99 Motherboard Combo Kit Xeon E5-2680 V4 CPU + 32GB (4x8GB) DDR4 ECC REG RAM"), false, "combo");
  const board = t => ok(t, "X99 motherboard LGA 2011-3", "Xeon motherboard");
  assert.equal(board("HUANANZHI X99 F8D PLUS Motherboard LGA 2011-3 DDR4 Support Xeon E5 2680 v4 2690 v4 128GB"), true, "supported-CPU list isn't a combo");
  assert.equal(board("ASUS X99-A II LGA 2011-3 ATX Motherboard"), true);
  assert.equal(board("ASUS P9X79 LGA 2011 X79 Motherboard"), false, "X79 / DDR3 platform");
  const ram = t => ok(t, "16GB DDR4 ECC REG RDIMM", "Xeon ECC RAM");
  assert.equal(ram("Lot of 4 Hynix 16GB DDR4 2133 ECC Registered RDIMM"), true);
  assert.equal(ram("Samsung 32GB 2Rx4 PC4-2400T DDR4 ECC REG RDIMM Server Memory"), false, "32GB sticks are another model");
  assert.equal(ram("Crucial 16GB DDR4 2666 Desktop RAM non-ECC"), false);
  assert.equal(ram("Samsung 16GB DDR3 ECC REG 1600"), false);
  const combo = (t, q) => ok(t, q, "Xeon combo");
  assert.equal(combo("X99 Motherboard Set with Intel Xeon E5 2678 V3 CPU", "X99 motherboard Xeon combo"), true);
  assert.equal(combo("X99 Motherboard Combo Xeon E5-2680 V4 + 32GB (2x16GB) DDR4 ECC", "X99 motherboard Xeon combo"), false, "has RAM: the other combo model");
  assert.equal(combo("X99 Motherboard Combo Xeon E5-2680 V4 + 32GB (2x16GB) DDR4 ECC", "X99 Xeon combo kit DDR4 ECC"), true);
  assert.equal(combo("Xeon E5-2697 v4 + X99 Motherboard + 64GB DDR4 ECC + 512GB SSD", "X99 Xeon combo kit DDR4 ECC"), false, "SSD thrown in");
});

test("Xeon / Intel: no Intel CPU, X99 board or Xeon combo alerts; ECC lots only when 45%+ under and $20+ profit", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { modelPath } = await import("../api/_lib/snapshots.js");
  const { findGreatDeals, alertMessage } = await import("./deal-alerts.mjs");
  const { xeonSections } = await import("./xeon-deals.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fs-xeon-"));
  mkdirSync(join(dir, "models"));
  let n = 0;
  const L = (t, p) => ({ id: t + p, title: t, totalPrice: p, itemPrice: p, condition: "used", url: "https://www.ebay.com/itm/" + (200000000000 + n++), source: "eBay", marketplace: "ebay", sellerFeedback: 99.8 });
  const save = (name, results) => writeFileSync(join(dir, modelPath(name)), JSON.stringify({ searchedAt: new Date().toISOString(), results }));
  save("Xeon E5-2680 v4", [...[30, 32, 34, 36, 38, 40].map(p => L("Intel Xeon E5-2680 v4 14-Core CPU", p)), L("Intel Xeon E5-2680 v4 SR2N7 CPU", 15)]);
  save("X99 LGA 2011-3 motherboard", [60, 65, 70, 75, 80, 20].map(p => L("HUANANZHI X99 F8D Motherboard LGA 2011-3", p)));
  // 16GB ECC sticks ~$1.22/GB (median incl. the lot).
  save("16GB DDR4 ECC RDIMM", [...[18, 19, 20, 21, 22].map(p => L("Samsung 16GB DDR4 2400 ECC REG RDIMM", p)), L("Lot of 4 Hynix 16GB DDR4 2133 ECC Registered RDIMM", 48)]);
  save("X99 Xeon combo with ECC RAM", [L("X99 Motherboard Combo Kit Xeon E5-2680 V4 + 64GB (4x16GB) DDR4 ECC REG", 95)]);
  // The Xeon sections still find these (the site shows them)…
  const xs = await xeonSections(async p => { try { return JSON.parse((await import("node:fs")).readFileSync(join(dir, p), "utf8")); } catch { return null; } });
  assert.ok(xs.xeoncpu.listings.length && xs.xeoncombo.listings.length);
  // …but none of them alert: the ECC lot is 38% under, not a really good deal.
  assert.deepEqual((await findGreatDeals(dir)).map(d => d.sectionId), []);
  // A 4-stick ECC lot 49% under with $33 profit does alert.
  save("16GB DDR4 ECC RDIMM", [...[18, 19, 20, 21, 22].map(p => L("Samsung 16GB DDR4 2400 ECC REG RDIMM", p)), L("Lot of 4 Hynix 16GB DDR4 2133 ECC Registered RDIMM", 40)]);
  const deals = await findGreatDeals(dir);
  assert.deepEqual(deals.map(d => d.sectionId), ["eccram"]);
  assert.ok(deals[0].underPct >= 45 && deals[0].profit >= 20, JSON.stringify(deals[0]));
});

test("price target: any RX 580 8GB at $65 or less alerts, ahead of other deals and outside the family limits", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { modelPath } = await import("../api/_lib/snapshots.js");
  const { findGreatDeals, sendAlerts } = await import("./deal-alerts.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fs-target-"));
  mkdirSync(join(dir, "models"));
  let n = 0;
  const L = (t, p) => ({ id: t + p, title: t, totalPrice: p, itemPrice: p, condition: "used", url: "https://www.ebay.com/itm/" + (300000000000 + n++), source: "eBay", marketplace: "ebay", sellerFeedback: 99.8 });
  writeFileSync(join(dir, modelPath("RX 580 8GB")), JSON.stringify({ searchedAt: new Date().toISOString(), results: [70, 72, 75, 78, 80].map(p => L("Sapphire Pulse RX 580 8GB", p)).concat([L("XFX RX 580 8GB GTS", 58), L("MSI RX 580 8GB Armor", 60), L("RX 580 8GB", 66), L("RX 580 8GB cheap", 12)]) }));
  const deals = await findGreatDeals(dir);
  const targets = deals.filter(d => d.target);
  assert.deepEqual(targets.map(d => d.price), [58, 60], "$66 is over the target, $12 is bait");
  assert.equal(deals.filter(d => d.price === 58).length, 1, "alerted once, not also as a GPU deal");
  const posts = [];
  const noon = new Date("2026-10-13T16:00:00Z");
  const recent = Array.from({ length: 10 }, () => ({ f: "target", at: noon.toISOString() }));
  const r = await sendAlerts(deals, { topic: "t", fetchImpl: async (u, o) => { posts.push(o); return { ok: true }; }, now: noon, recent });
  assert.equal(r.sent.filter(k => targets.some(t => t.key === k)).length, 2);
  assert.equal(posts[0].headers.Title, "Tier 2: RX 580 8GB $58", "your own targets are at least tier 2");
  assert.equal(posts[0].headers.Priority, "high");
  assert.match(posts[0].body, /under your \$65 target · used market ~\$70/);
});

test("price target: the 16GB ECC target is off (no ECC alerts)", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { modelPath } = await import("../api/_lib/snapshots.js");
  const { findGreatDeals } = await import("./deal-alerts.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fs-ecc-"));
  mkdirSync(join(dir, "models"));
  let n = 0;
  const L = (t, p) => ({ id: t + p, title: t, totalPrice: p, itemPrice: p, condition: "used", url: "https://www.ebay.com/itm/" + (400000000000 + n++), source: "eBay", marketplace: "ebay", sellerFeedback: 99.8 });
  writeFileSync(join(dir, modelPath("16GB (2x8GB) DDR4 ECC 2400")), JSON.stringify({ results: [
    L("Samsung 16GB (2x8GB) DDR4 2400MHz PC4-19200 ECC Registered RDIMM", 32),
    L("2x 8GB PC4-2400T DDR4 ECC REG Hynix", 26),
    L("Kingston 16GB 2x8GB DDR4 2666 ECC REG", 38),
    L("Lot of 2 8GB 1Rx8 PC4-2133P ECC REG", 20),
    L("4x 8GB PC4-2400T DDR4 ECC REG", 35),
    L("2x 8GB PC4-2400T DDR4 ECC REG", 44),
    L("Micron 2x8GB DDR4 2400 ECC RDIMM", 18),
    L("Lot of 4 Samsung 4GB PC4-2400T ECC REG RDIMM", 22),
    L("4x 4GB DDR4 2133 ECC REG", 15)
  ] }));
  const t = (await findGreatDeals(dir)).filter(d => d.target === 40).map(d => d.price).sort((a, b) => a - b);
  assert.deepEqual(t, [], "ECC alerts are off");
  assert.deepEqual((await findGreatDeals(dir)).filter(d => /ecc/i.test(d.title)), []);
});

test("SSDs: NVMe 500GB ≤ $40, 1TB ≤ $90, 2TB ≤ $180; SATA under $50; per drive for lots; 2 a batch, 6 a day", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { modelPath } = await import("../api/_lib/snapshots.js");
  const { findGreatDeals, sendAlerts, ssdInterface } = await import("./deal-alerts.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fs-ssd-"));
  mkdirSync(join(dir, "models"));
  let n = 0;
  const L = (t, p) => ({ id: t + p, title: t, totalPrice: p, itemPrice: p, condition: "used", url: "https://www.ebay.com/itm/" + (500000000000 + n++), source: "eBay", marketplace: "ebay", sellerFeedback: 99.8 });
  writeFileSync(join(dir, modelPath("500GB SSD")), JSON.stringify({ results: [
    L("Samsung 860 EVO 500GB SATA SSD", 45), L("Crucial MX500 500GB SATA SSD", 50),
    L("WD Blue SN570 500GB NVMe SSD", 40), L("WD Blue SN580 500GB NVMe M.2 SSD", 41),
    L("Kingston 240GB SATA SSD", 12), L("Samsung 870 EVO 500GB SSD", 5),
    L("500GB SATA 2.5 Hard Drive HDD VARIOUS BRANDS NOT SSD", 20), L("0% LIFE - Sabrent 500GB Rocket Nvme PCIe 4.0 M.2 SSD", 30)
  ] }));
  writeFileSync(join(dir, modelPath("1TB SSD")), JSON.stringify({ results: [
    L("WD Black SN770 1TB NVMe SSD", 89), L("Samsung 980 1TB NVMe SSD", 95), L("Samsung 970 EVO Plus 1TB M.2", 85),
    L("Crucial MX500 1TB SATA SSD", 49), L("Samsung 870 EVO 1TB 2.5 SATA SSD", 60)
  ] }));
  writeFileSync(join(dir, modelPath("2TB NVMe SSD")), JSON.stringify({ results: [L("Samsung 990 Pro 2TB NVMe SSD", 179), L("Crucial P3 2TB NVMe SSD", 185), L("Samsung 990 Pro 4TB NVMe SSD", 150)] }));
  writeFileSync(join(dir, modelPath("SSD lot")), JSON.stringify({ results: [L("Lot of 5 Crucial 500GB SSD", 200), L("Lot of 4 512GB NVMe SSD", 180), L("Lot of 4 WD 1TB NVMe SSD", 340)] }));
  const t = (await findGreatDeals(dir)).filter(d => d.sectionId === "ssd");
  assert.deepEqual(t.map(d => d.title + " $" + d.price).sort(), [
    "Crucial MX500 1TB SATA SSD $49", "Lot of 4 WD 1TB NVMe SSD $340", "Lot of 5 Crucial 500GB SSD $200",
    "Samsung 860 EVO 500GB SATA SSD $45", "Samsung 970 EVO Plus 1TB M.2 $85", "Samsung 990 Pro 2TB NVMe SSD $179",
    "WD Black SN770 1TB NVMe SSD $89", "WD Blue SN570 500GB NVMe SSD $40"
  ].sort(), "over the limit, 240GB/4TB, $5 bait, HDDs and 0%-life drives are out");
  assert.equal(ssdInterface("Samsung 970 EVO Plus 1TB M.2"), "nvme");
  assert.equal(ssdInterface("WD Blue 1TB M.2 SATA SSD"), "sata");
  const lot = t.find(d => d.count === 5);
  assert.equal(lot.perUnit, 40);
  assert.equal(lot.model, "500GB SATA SSD x5");
  const posts = [];
  const noon = new Date("2026-10-13T16:00:00Z");
  const r = await sendAlerts(t, { topic: "x", fetchImpl: async (u, o) => { posts.push(o); return { ok: true }; }, now: noon });
  assert.equal(r.sent.length, 2, "2 SSDs per batch");
  await sendAlerts([lot], { topic: "x", fetchImpl: async (u, o) => { posts.push(o); return { ok: true }; }, now: noon });
  assert.equal(posts.at(-1).headers.Title, "Tier 5: 500GB SATA SSD x5 $200");
  assert.match(posts.at(-1).body, /^\$200 incl\. shipping = \$40 per drive · under \$50 per drive\n/);
  const full = Array.from({ length: 6 }, () => ({ f: "ssd", at: "2026-10-13T15:00:00Z" }));
  assert.equal((await sendAlerts(t, { topic: "x", fetchImpl: async () => ({ ok: true }), now: noon, recent: full })).sent.length, 0, "6 a day");
});

// ---- Dec 2026 alert rules ---------------------------------------------------
const alertDir = async (prefix, models) => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { modelPath } = await import("../api/_lib/snapshots.js");
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, "models"));
  for (const [name, results] of Object.entries(models)) writeFileSync(join(dir, modelPath(name)), JSON.stringify({ searchedAt: new Date().toISOString(), results }));
  return dir;
};
let alertN = 0;
const AL = (t, p, c = "used", extra = {}) => ({ id: t + p + alertN, title: t, totalPrice: p, itemPrice: p, condition: c, url: "https://www.ebay.com/itm/" + (700000000000 + alertN++), source: "eBay", marketplace: "ebay", sellerFeedback: 99.8, ...extra });

test("motherboards: AM4 only (never Intel), any AM4 board only under $70", async () => {
  const { findGreatDeals, isIntelBoard } = await import("./deal-alerts.mjs");
  const dir = await alertDir("fs-mobo-", {
    "B550 AM4 motherboard": [...[120, 125, 130, 135, 140].map(p => AL("MSI B550 Tomahawk AM4 ATX Motherboard", p)), AL("ASUS Prime B550M-A AM4 Motherboard", 69.99), AL("Gigabyte B550 Aorus Elite AM4 Motherboard", 85)],
    "X570 AM4 motherboard": [...[190, 195, 200, 205, 210].map(p => AL("Asus TUF X570-Plus AM4 Motherboard", p)), AL("Asus Prime X570-P AM4 ATX Motherboard", 95), AL("MSI X570-A Pro AM4 Motherboard", 68)],
    "B450 AM4 motherboard": [...[100, 104, 108, 112, 116].map(p => AL("MSI B450 Tomahawk Max AM4 Motherboard", p)), AL("MSI B450 Tomahawk Max II AM4 Motherboard", 55)],
    "X470 AM4 motherboard": [...[150, 155, 160, 165, 170].map(p => AL("MSI X470 Gaming Plus AM4 Motherboard", p)), AL("Asus Prime X470-Pro AM4 Motherboard", 100)],
    "B760 LGA1700 motherboard": [...[120, 125, 130, 135, 140].map(p => AL("MSI PRO B760-P WIFI LGA1700 Motherboard", p)), AL("MSI PRO B760M-E LGA1700 Motherboard", 45)]
  });
  const prices = (await findGreatDeals(dir)).filter(d => d.sectionId === "mobo").map(d => d.price).sort((a, b) => a - b);
  assert.deepEqual(prices, [55, 69.99], "$68 X570 is over $65; $85 B550, $95 X570 and $100 X470 are over $70; the $45 B760 is Intel");
  assert.equal(isIntelBoard("ASRock B450M Pro4 AM4", "B450 AM4 motherboard"), false);
  assert.equal(isIntelBoard("Intel B460 board AM4 listing", "B450 AM4 motherboard"), true);
  assert.equal(isIntelBoard("HUANANZHI X99 F8D", "X99 LGA 2011-3 motherboard"), true);
});

test("GPUs: no RX 5500 XT; junk listings (laptop chips, read description, local pickup) never alert", async () => {
  const { findGreatDeals, isJunk } = await import("./deal-alerts.mjs");
  const dir = await alertDir("fs-gpu-", {
    "RX 5500 XT 8GB": [...[230, 240, 245, 250, 255].map(p => AL("Sapphire RX 5500 XT 8GB", p)), AL("MSI RX 5500 XT 8GB Gaming X", 110)],
    "GTX 1660 Ti": [...[180, 190, 195, 200, 210].map(p => AL("EVGA GTX 1660 Ti 6GB", p)), AL("Genuine Nvidia GTX 1660Ti Video Card 6GB VRam N18E-G0-A1", 90), AL("Zotac GTX 1660 Ti 6GB", 120)]
  });
  const deals = await findGreatDeals(dir);
  // The $180 EVGA is 35% under the 1660 Ti's $279 launch MSRP and at its resale value: an MSRP deal (Dec 19 2026).
  assert.deepEqual(deals.map(d => d.title).sort(), ["EVGA GTX 1660 Ti 6GB", "Zotac GTX 1660 Ti 6GB"]);
  for (const t of ["RX 5500 XT 8GB GIGABYTE (READ DESCRIPTION)", "Local Pickup Only! Dell RTX 4060 Ti 8GB", "AMD Ryzen 9 5950X [DELL/ALIENWARE PSB LOCKED]", "RTX 3070 for parts not working"]) assert.equal(isJunk(t), true, t);
  assert.equal(isJunk("EVGA RTX 3070 XC3 Ultra 8GB tested working"), false);
});

test("PSUs: 750W only under $45", async () => {
  const { findGreatDeals } = await import("./deal-alerts.mjs");
  const dir = await alertDir("fs-psu750-", {
    "750W PSU": [...[90, 93, 95, 98, 100].map(p => AL("Corsair RM750e 750W 80+ Gold Power Supply", p, "new")), AL("EVGA 750 GT 750 Watt 80+ Gold Power Supply", 44.99, "new"), AL("MSI MAG A750GL 750W 80+ Gold Power Supply", 49.99, "new")]
  });
  const got = (await findGreatDeals(dir)).filter(d => d.family === "psu").map(d => d.price).sort((a, b) => a - b);
  assert.deepEqual(got, [44.99], "the $49.99 750W is over $45 even though it's well under resale");
});

test("tiers: 5 tiers by how far under resale (or your limit), tier 1 = urgent", async () => {
  const { tierOf, alertMessage } = await import("./deal-alerts.mjs");
  const t = (underPct, extra = {}) => tierOf({ market: 100, underPct, itemProfit: 20, ...extra });
  assert.deepEqual([50, 40, 32, 27, 21].map(p => t(p)), [1, 2, 3, 4, 5]);
  assert.equal(t(22, { great: true }), 1, "great deals (40%+ under and $40+ profit) are tier 1");
  assert.equal(t(22, { itemProfit: 65 }), 2, "$60+ profit is at least tier 2");
  assert.equal(t(22, { target: true }), 2, "your price targets are at least tier 2");
  assert.equal(tierOf({ limitPct: 31 }), 3, "no resale value known: % under your price limit");
  const pri = u => alertMessage({ model: "X", price: 50, market: 100, underPct: u, itemProfit: 20, url: "https://www.ebay.com/itm/1", title: "X" }).headers.Priority;
  assert.deepEqual([50, 40, 32, 27, 21].map(pri), ["urgent", "high", "default", "default", "low"]);
});

test("PSUs: 650W only under $32", async () => {
  const { findGreatDeals } = await import("./deal-alerts.mjs");
  const dir = await alertDir("fs-psu-", {
    "650W PSU": [...[75, 78, 80, 82, 85].map(p => AL("EVGA 650 BQ 650W 80+ Bronze Power Supply", p, "new")), AL("Montech BETA 650 Watt 80 Plus Bronze Power Supply", 41.98, "new"), AL("Thermaltake Smart 650W 80+ White Power Supply", 31.99, "new")],
    "550W PSU": [...[60, 62, 64, 66, 68].map(p => AL("Corsair CV550 550W 80+ Bronze Power Supply", p, "new")), AL("Rosewill VNW 550W 80+ White Power Supply", 35.97, "new")]
  });
  const got = (await findGreatDeals(dir)).filter(d => d.family === "psu").map(d => d.price).sort((a, b) => a - b);
  assert.deepEqual(got, [31.99], "the $41.98 650W is over $32; the $35.97 550W only makes ~$5 after fees and $15 shipping");
});

test("CPUs: AM4 Ryzen under $100, no Ryzen 3, no Ryzen 5 1600, no Intel", async () => {
  const { findGreatDeals } = await import("./deal-alerts.mjs");
  const dir = await alertDir("fs-cpu-", {
    "Ryzen 7 5700X": [...[130, 135, 140, 145, 150, 155].map(p => AL("AMD Ryzen 7 5700X 8-Core", p)), AL("AMD Ryzen 7 5700X CPU", 95), AL("AMD Ryzen 7 5700X tray", 101)],
    "Ryzen 5 1600": [...[50, 55, 60, 62, 65].map(p => AL("AMD Ryzen 5 1600 6-Core", p)), AL("AMD Ryzen 5 1600 AF", 30)],
    "Ryzen 3 3300X": [...[90, 95, 100, 105, 110].map(p => AL("AMD Ryzen 3 3300X", p)), AL("AMD Ryzen 3 3300X CPU", 50)],
    "i5-12400F": [...[90, 95, 100, 105, 110].map(p => AL("Intel Core i5-12400F", p)), AL("Intel Core i5-12400F CPU", 55)]
  });
  const deals = (await findGreatDeals(dir)).filter(d => d.family === "cpu");
  assert.deepEqual(deals.map(d => d.price), [95], "$101 is over $100; 1600, Ryzen 3 and Intel never alert");
});

test("bulk RAM: 4+ desktop DDR4 sticks, not under 3000MHz, under $59 per 16GB; 2-stick kits and assorted lots don't count", async () => {
  const { findGreatDeals, ramLotInfo } = await import("./deal-alerts.mjs");
  // Used 8GB sticks ~$40 each (singles and 2×8GB kits), 16GB ~$70.
  const dir = await alertDir("fs-ram-", {
    "8GB DDR4 3200": [38, 39, 40, 41, 42].map(p => AL("Corsair Vengeance 8GB DDR4 3200 Desktop RAM", p)),
    "16GB DDR4 3200": [...[78, 80, 82].map(p => AL("G.Skill 16GB (2x8GB) DDR4 3200", p)), AL("Micron 16GB (2x8GB) DDR4 3200MHz bulk", 54)],
    "32GB DDR4 3200": [136, 140, 144, 148, 150].map(p => AL("Crucial 32GB (2x16GB) DDR4 3200", p)),
    "8GB DDR4 RAM lot": [AL("Lot of 8 Mixed Brand 8GB DDR4 3200 Desktop RAM", 200), AL("Lot of 8 Mixed Brand 8GB DDR4 2666 Desktop RAM", 150), AL("Lot of 4 8GB PC4-2400T DDR4 Desktop", 70), AL("Lot of 4 Kingston 8GB DDR4 3200 Desktop", 125), AL("Variety DDR4 DIMM Desktop RAM Assorted Mixed Lot, 4-8GB", 73), AL("Lot of 6 Samsung 8GB DDR4 SODIMM laptop", 60)],
    "16GB DDR4 RAM lot": [AL("Lot of 4 SK Hynix 16GB DDR4 3200 desktop RAM", 110), AL("Lot of 4 Crucial 16GB DDR4 Desktop RAM", 100)]
  });
  const deals = (await findGreatDeals(dir)).filter(d => d.family === "ram");
  assert.deepEqual(deals.map(d => d.model).sort(), ["4x16GB DDR4 lot", "4x16GB DDR4 lot", "8x8GB DDR4 lot"], "$62.50 per 16GB is over; 2666 / 2400 lots are under 3000MHz; 2-stick 'bulk' kit, assorted lot and laptop RAM are out");
  const lot = deals.find(d => d.count === 8);
  assert.equal(lot.perUnit, 50, "$200 for 8 sticks = $50 per 2 sticks");
  assert.equal(lot.unitLabel, " per 2 sticks");
  assert.equal(lot.limit, "under $59 per 2 sticks", "$59 per 16GB = $59 per 2x8GB");
  assert.equal(lot.market, 78, "35th percentile of ~$38–42 8GB sticks, per 2 sticks");
  assert.equal(deals.find(d => d.price === 110).perUnit, 55, "$110 for 4x16GB = $55 per 2 sticks");
  assert.equal(deals.find(d => d.price === 110).limit, "under $118 per 2 sticks", "2x16GB = 32GB");
  assert.equal(deals.find(d => d.price === 110).note, null);
  assert.equal(deals.find(d => d.price === 100).note, "Speed not listed: check it is 3000MHz+", "no speed listed: still alerts, with a note");
  assert.deepEqual(ramLotInfo("Kingston 32GB (4x8GB) DDR4-2666"), { sticks: 4, size: 8, gb: 32 });
  assert.deepEqual(ramLotInfo("Lot of 3 32GB (2x16GB) DDR4 3200 kits"), { sticks: 6, size: 16, gb: 96 });
  assert.equal(ramLotInfo("Lot of 4 8GB DDR4 ECC REG server RAM"), null);
  assert.equal(ramLotInfo("Lot of 4 Micron 8GB DDR4 3200MHz 260 Pin Memory"), null, "260-pin = laptop SODIMM");
  const { ddr4Speeds, fastEnoughRam } = await import("./deal-alerts.mjs");
  assert.deepEqual(ddr4Speeds("4x 16GB PC4-25600 DDR4"), [3200], "PC4-25600 module code = 3200MHz");
  assert.equal(fastEnoughRam("Lot of 4 8GB PC4-3200AA"), true);
  assert.equal(fastEnoughRam("8x8GB DDR4 3600 MT/s"), true);
  assert.equal(fastEnoughRam("Lot of 8 Mixed 8GB DDR4 2666 3200"), false, "mixed speeds");
  assert.equal(fastEnoughRam("Lot of 4 8GB DDR4 desktop"), true, "no speed stated: could be 3000MHz+, still alerts");
  // Live eBay title, Dec 14 2026: JEDEC letter suffixes (2400T, 2133P) were read as "no speed".
  assert.deepEqual(ddr4Speeds("LOT OF 21 SAMSUNG 8GB PC4 DDR4 2400T 2133p DESKTOP Memory"), [2400, 2133]);
  assert.equal(fastEnoughRam("LOT OF 21 SAMSUNG 8GB PC4 DDR4 2400T 2133p DESKTOP Memory"), false);
  assert.equal(fastEnoughRam("Lot of 4 8GB DDR4 3200AA desktop"), true);
  assert.deepEqual(ddr4Speeds("Ryzen 5 2400G with 4x8GB DDR4"), [], "a CPU model is not a RAM speed");
});

test("ntfy: 'Listed 12/6 7:44pm (N min ago)' from eBay's listing date; plain-ASCII titles", async () => {
  const { alertMessage, listedAgo } = await import("./deal-alerts.mjs");
  const now = new Date("2026-12-06T20:00:00Z");
  assert.equal(listedAgo("2026-12-06T19:48:00Z", now), "Listed 12/6 2:48pm (12 min ago)", "date and time in Eastern, plus how long ago");
  assert.equal(listedAgo("2026-12-06T17:00:00Z", now), "Listed 12/6 12:00pm (3 h ago)");
  assert.equal(listedAgo("2026-12-01T05:30:00Z", now), "Listed 12/1 12:30am (6 days ago)");
  assert.equal(listedAgo(null, now), null);
  const m = alertMessage({ model: "8x8GB DDR4 lot", price: 200, perUnit: 50, count: 8, unitLabel: " per 2 sticks", limit: "under $59 per 2 sticks", market: 80, underPct: 38, title: "Lot of 8 8GB DDR4", url: "https://www.ebay.com/itm/1", freshness: "2026-12-06T19:48:00Z", great: false }, now);
  assert.equal(m.headers.Title, "Tier 2: 8x8GB DDR4 lot $200");
  assert.equal(m.body, "$200 incl. shipping = $50 per 2 sticks · under $59 per 2 sticks · resale ~$80 per 2 sticks (38% under)\nListed 12/6 2:48pm (12 min ago)\nLot of 8 8GB DDR4");
});

test("deal watcher: GPUs, bulk RAM and CPUs every cycle; 12 more searches take turns, 4 a cycle", async () => {
  const { watchTypesFor, WATCH_TYPES, WATCH_CORE } = await import("./build-snapshots.mjs");
  const seen = new Set();
  for (let i = 0; i < 3; i++) { const t = watchTypesFor(i); assert.equal(t.length, 7); assert.deepEqual(t.slice(0, 3), WATCH_CORE); t.forEach(x => seen.add(x)); }
  assert.deepEqual([...seen].sort(), Object.keys(WATCH_TYPES).sort(), "every type within 3 cycles (9 min)");
  assert.equal(watchTypesFor(0, 2).length, 5, "over the daily cap: 2 rotating searches");
  const { readFileSync } = await import("node:fs");
  const api = readFileSync(new URL("../api/deals/search.js", import.meta.url), "utf8");
  for (const t of Object.keys(WATCH_TYPES)) assert.match(api, new RegExp("\\b" + t + ": \\["), "the site knows watch type " + t);
  const { evaluateListing } = await import("../api/_lib/matching.js");
  assert.equal(evaluateListing({ title: "Lot of 4 SK Hynix 16GB DDR4 3200 desktop RAM", query: "16GB DDR4 RAM lot", category: "RAM / Memory" }).ok, true);
  assert.equal(evaluateListing({ title: "Lot of 4 Kingston 8GB DDR4 3200", query: "16GB DDR4 RAM lot", category: "RAM / Memory" }).ok, false);
  assert.equal(evaluateListing({ title: "Lot of 4 Kingston 8GB DDR4 3200", query: "8GB DDR4 RAM lot", category: "RAM / Memory" }).ok, true);
});

test("alerts: re-alert only on a 10%+ price drop; risky sellers skipped; resale = 35th percentile", async () => {
  const { sendAlerts, riskySeller, resaleValue, keepPrices } = await import("./deal-alerts.mjs");
  const noon = new Date("2026-10-13T16:00:00Z");
  const d = { key: "https://www.ebay.com/itm/1", family: "gpu", url: "https://www.ebay.com/itm/1", title: "RTX 3070", model: "RTX 3070", price: 250, market: 330, underPct: 24, itemProfit: 25, score: 40 };
  const posts = [];
  const f = async (u, o) => { posts.push(o); return { ok: true }; };
  const first = await sendAlerts([d], { topic: "t", fetchImpl: f, now: noon });
  assert.deepEqual(first.prices, { [d.url]: 250 });
  const opts = { topic: "t", fetchImpl: f, now: noon, alerted: first.sent, alertedPrices: first.prices };
  assert.equal((await sendAlerts([{ ...d, price: 235 }], opts)).sent.length, 0, "6% lower isn't a real drop");
  const drop = await sendAlerts([{ ...d, price: 220 }], opts);
  assert.equal(drop.sent.length, 1);
  assert.equal(posts.at(-1).headers.Title, "Tier 5: RTX 3070 $220 (price drop)");
  assert.match(posts.at(-1).body, /Price drop: was \$250 when first alerted/);
  assert.deepEqual(keepPrices({ a: 1, b: 2 }, ["b"]), { b: 2 });
  assert.equal(riskySeller({ marketplace: "ebay", sellerFeedback: 92, totalPrice: 40 }), true);
  assert.equal(riskySeller({ marketplace: "ebay", sellerFeedback: null, totalPrice: 300 }), true, "no feedback on a $300 item");
  assert.equal(riskySeller({ marketplace: "ebay", sellerFeedback: 100, sellerScore: 2, totalPrice: 300 }), true);
  assert.equal(riskySeller({ marketplace: "ebay", sellerFeedback: null, totalPrice: 40 }), false);
  assert.equal(riskySeller({ marketplace: "ebay", sellerFeedback: 99.5, sellerScore: 800, totalPrice: 300 }), false);
  assert.equal(resaleValue([100, 110, 120, 130, 140, 150]), 110);
  assert.equal(resaleValue([100, 110]), null, "needs 5 comps");
});

test("alerts: live-checks only what could be sent (fewer eBay calls)", async () => {
  const { sendAlerts } = await import("./deal-alerts.mjs");
  const D = (f, n) => ({ key: f + n, family: f, sectionId: f, url: "https://www.ebay.com/itm/" + (900000000000 + n + (f === "gpu" ? 500 : 0)), title: f + n, price: 50, market: 80, underPct: 30, itemProfit: 15 });
  const deals = [...Array.from({ length: 20 }, (_, i) => D("ssd", i)), ...Array.from({ length: 20 }, (_, i) => D("gpu", i))];
  let checked = 0;
  const verify = async urls => { checked += urls.length; return new Map(urls.map(u => [u, 50])); };
  const r = await sendAlerts(deals, { topic: "t", fetchImpl: async () => ({ ok: true }), now: new Date("2026-10-13T16:00:00Z"), verify });
  assert.equal(checked, 10, "SSDs: 2 a batch x2 = 4 checks, GPUs: 3 x2 = 6 (was up to 40)");
  assert.equal(r.sent.length, 5);
});

test("GPUs: no single-fan cards when the title shows it; unknown fan count still alerts", async () => {
  const { singleFanGpu } = await import("./deal-alerts.mjs");
  for (const t of ["MSI GeForce RTX 3060 AERO ITX 12G", "ASUS Phoenix GTX 1660 Super", "EVGA RTX 2060 KO Single-Fan", "Sapphire Pulse RX 6600 ITX", "RTX 2080 Founders blower", "Zotac GTX 1650 OC 1 Fan", "XFX RX 580 8GB one fan"]) assert.equal(singleFanGpu(t), true, t);
  for (const t of ["MSI RTX 3060 Ventus 2X 12G", "Gigabyte RTX 3070 Gaming OC triple fan", "ZOTAC RTX 5060 8GB", "Sapphire Pulse RX 580 8GB"]) assert.equal(singleFanGpu(t), false, t);
});

test("GPUs: a single-fan card far under resale doesn't alert; a dual-fan one does", async () => {
  const { findGreatDeals } = await import("./deal-alerts.mjs");
  const dir = await alertDir("fs-fan-", {
    "RTX 3060 12GB": [...[200, 205, 210, 215, 220].map(p => AL("MSI RTX 3060 Ventus 2X 12GB", p)), AL("MSI RTX 3060 AERO ITX 12GB", 140), AL("MSI RTX 3060 Ventus 2X 12GB OC", 141)]
  });
  const got = (await findGreatDeals(dir)).filter(d => d.family === "gpu" || d.family === "rtx").map(d => d.price).sort((a, b) => a - b);
  assert.deepEqual(got, [141, 200], "the $200 Ventus 2X is 39% under the $329 launch MSRP and at resale (Dec 19 2026)");
});

test("ntfy: 'Sold prices' button opens eBay sold listings for the part", async () => {
  const { alertMessage } = await import("./deal-alerts.mjs");
  const m = alertMessage({ model: "RTX 3060 12GB", price: 150, market: 210, underPct: 29, itemProfit: 20, url: "https://www.ebay.com/itm/1", title: "MSI RTX 3060" });
  assert.equal(m.headers.Actions, "view, Sold prices, https://www.ebay.com/sch/i.html?_nkw=RTX%203060%2012GB&LH_Sold=1&LH_Complete=1");
  const ram = alertMessage({ model: "8x8GB DDR4 lot", soldQuery: "8GB DDR4 desktop RAM", price: 200, url: "https://www.ebay.com/itm/2", title: "x" });
  assert.match(ram.headers.Actions, /_nkw=8GB%20DDR4%20desktop%20RAM&/);
  const ssd = alertMessage({ model: "500GB SATA SSD x5", price: 200, url: "https://www.ebay.com/itm/3", title: "x" });
  assert.match(ssd.headers.Actions, /_nkw=500GB%20SATA%20SSD&/, "per-drive search, not the lot size");
  assert.ok(/^[\x20-\x7e]*$/.test(m.headers.Actions), "ASCII header");
});

test("CPUs: APUs that say 'Radeon Graphics' are still just a CPU; CPU + graphics card bundles aren't", async () => {
  const { findGreatDeals } = await import("./deal-alerts.mjs");
  const dir = await alertDir("fs-apu-", {
    "Ryzen 5 5600G": [...[100, 105, 110, 115, 120].map(p => AL("AMD Ryzen 5 5600G with Radeon Graphics", p)), AL("AMD Ryzen 5 5600G 6-Core with Radeon Graphics", 60), AL("AMD Ryzen 5 5600G + Radeon RX 580 8GB", 62)]
  });
  const got = (await findGreatDeals(dir)).filter(d => d.family === "cpu").map(d => d.price);
  assert.deepEqual(got, [60]);
});

test("GPU matching: old GeForce / Radeon HD cards never priced as RX cards", async () => {
  const { evaluateListing } = await import("../api/_lib/matching.js");
  const ok = (t, q) => evaluateListing({ title: t, query: q, category: "GPU" }).ok;
  for (const [t, q] of [["NVIDIA GeForce 6600 GT 128MB AGP", "RX 6600"], ["GeForce 6600 256MB PCIe", "RX 6600"], ["nVidia GeForce 6800 Ultra", "RX 6800"], ["GeForce 7600 GT", "RX 7600"], ["Radeon HD 7600", "RX 7600"], ["6600 GT 256MB", "RX 6600"]]) assert.equal(ok(t, q), false, t);
  for (const [t, q] of [["AMD Radeon RX 6600 8GB", "RX 6600"], ["XFX 6600 8GB Swft", "RX 6600"], ["Sapphire Pulse RX 7600 8GB GDDR6", "RX 7600"], ["PowerColor Hellhound RX 6800 16GB", "RX 6800"]]) assert.equal(ok(t, q), true, t);
});

test("motherboards: X570 only at $65 or less", async () => {
  const { findGreatDeals } = await import("./deal-alerts.mjs");
  const dir = await alertDir("fs-x570-", {
    "X570 AM4 motherboard": [...[115, 120, 125, 130, 135].map(p => AL("ASRock X570 Phantom Gaming 4 AM4 Motherboard", p)), AL("Gigabyte X570 UD AM4 Motherboard", 64), AL("MSI X570-A Pro AM4 Motherboard", 67)]
  });
  assert.deepEqual((await findGreatDeals(dir)).filter(d => d.sectionId === "mobo").map(d => d.price), [64], "$67 X570 is over $65 (other AM4 boards: under $70)");
});

// ---- Production incident Dec 2026: silent alert failures --------------------
test("alert delivery: no topic, ntfy failures, live-check outage and quiet hours never count as sent", async () => {
  const { sendAlerts } = await import("./deal-alerts.mjs");
  const D = (n, url = "https://www.ebay.com/itm/" + (400000000000 + n)) => ({ key: url, url, family: "gpu", sectionId: "gpu", model: "RTX 5060", section: "GPUs", title: "RTX 5060 8GB " + n, price: 200 + n, market: 400, underPct: 45, itemProfit: 120, profit: 120, marketKind: "used" });
  const noon = new Date("2026-12-14T17:00:00Z");
  const ok = async () => ({ ok: true });
  // 1. Missing topic: nothing sent, error reported (was a fake { ok: true }).
  const noTopic = await sendAlerts([D(1)], { topic: "", fetchImpl: ok, now: noon });
  assert.deepEqual(noTopic.sent, []);
  assert.equal(noTopic.error, "no ntfy topic");
  // 2. ntfy 503 then 200: one retry, sent once.
  let calls = 0;
  const flaky = async () => (++calls === 1 ? { ok: false, status: 503 } : { ok: true });
  const retried = await sendAlerts([D(2)], { topic: "t", fetchImpl: flaky, now: noon });
  assert.equal(retried.sent.length, 1); assert.equal(calls, 2);
  // 3. ntfy down: not sent, counted as failed, so the next pass retries it.
  const down = await sendAlerts([D(3)], { topic: "t", fetchImpl: async () => { throw new Error("ECONNRESET"); }, now: noon });
  assert.deepEqual(down.sent, []); assert.equal(down.failed, 1);
  // 4. ntfy 400 (bad request): no pointless retry.
  calls = 0;
  const bad = await sendAlerts([D(4)], { topic: "t", fetchImpl: async () => (calls++, { ok: false, status: 400 }), now: noon });
  assert.equal(calls, 1); assert.equal(bad.failed, 1);
  // 5. Live check itself fails: eBay deals deferred (not dropped as "sold"), others still go.
  const other = { ...D(5), key: "https://www.amazon.com/dp/B000000005", url: "https://www.amazon.com/dp/B000000005" };
  const outage = await sendAlerts([D(6), other], { topic: "t", fetchImpl: ok, now: noon, verify: async () => { throw new Error("eBay live check failed: 500"); } });
  assert.deepEqual(outage.sent, [other.key]);
  assert.equal(outage.deferred, 1); assert.match(outage.verifyError, /live check failed/);
  // 6. Quiet hours (4am ET), then 8:05am ET: held, then sent (DST-aware time zone).
  const night = await sendAlerts([D(7)], { topic: "t", fetchImpl: ok, now: new Date("2026-12-14T09:00:00Z") });
  assert.equal(night.quiet, true); assert.deepEqual(night.sent, []);
  const morning = await sendAlerts([D(7)], { topic: "t", alerted: night.sent, fetchImpl: ok, now: new Date("2026-12-14T13:05:00Z") });
  assert.equal(morning.sent.length, 1);
  const summerNight = await sendAlerts([D(8)], { topic: "t", fetchImpl: ok, now: new Date("2026-07-14T08:30:00Z") });
  assert.equal(summerNight.quiet, true, "4:30am EDT is quiet too");
  // 7. Price drop of 10%+ on an alerted listing alerts again.
  const d9 = D(9);
  const drop = await sendAlerts([{ ...d9, price: 180 }], { topic: "t", alerted: [d9.key], alertedPrices: { [d9.key]: 209 }, fetchImpl: ok, now: noon });
  assert.equal(drop.sent.length, 1);
});

test("refresh chain guard: a stale queued run never blocks; running or fresh queued runs do", async () => {
  const { readFileSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const yml = readFileSync(new URL("../.github/workflows/snapshots.yml", import.meta.url), "utf8");
  const filter = yml.match(/others=\$\(echo "\$runs" \| jq --argjson me \$\{\{ github\.run_id \}\} '([^']+)'\)/)?.[1];
  assert.ok(filter, "guard filter found in snapshots.yml");
  const ago = h => new Date(Date.now() - h * 3600e3).toISOString().replace(/\.\d+Z$/, "Z");
  const others = runs => { try { return Number(execFileSync("jq", ["--argjson", "me", "1", filter], { input: JSON.stringify(runs) }).toString().trim()); } catch (e) { return e.code === "ENOENT" ? null : Promise.reject(e); } };
  const r = (id, status, h) => ({ databaseId: id, status, createdAt: ago(h) });
  const base = [r(1, "in_progress", 0.5)]; // this run
  const n = others([...base, r(47899754186, "queued", 24 * 7)]);
  if (n === null) return; // jq not installed locally (CI has it)
  assert.equal(n, 0, "week-old queued run (Dec 7 incident) is ignored");
  assert.equal(others([...base, r(2, "in_progress", 5)]), 1, "a long-running scan still blocks a duplicate");
  assert.equal(others([...base, r(3, "queued", 0.2)]), 1, "a just-queued scan blocks a duplicate");
  assert.equal(others([...base, r(4, "completed", 0.1), r(5, "pending", 4)]), 0, "completed and stale pending runs don't block");
});

test("scanner health: offline / delayed / degraded / healthy from saved state, never from the site loading", async () => {
  const { scannerHealth } = await import("../api/_lib/health.js");
  const now = new Date("2026-12-14T17:00:00Z");
  const at = min => new Date(now - min * 60000).toISOString();
  assert.equal(scannerHealth({}, now).status, "offline");
  assert.equal(scannerHealth({ updatedAt: at(13 * 60), runs: [{ at: at(13 * 60), watched: 50 }] }, now).status, "offline", "Dec 13: 13 h without a scan");
  assert.equal(scannerHealth({ updatedAt: at(120), lastWatchOkAt: at(120), runs: [] }, now).status, "delayed");
  assert.equal(scannerHealth({ updatedAt: at(10), lastWatchOkAt: at(5), runs: [{ at: at(10), alertFailures: 2 }] }, now).status, "degraded", "ntfy failures");
  const ok = scannerHealth({ updatedAt: at(10), lastWatchOkAt: at(5), runs: [{ at: at(10), watched: 40, watchNew: 12, watchAlerts: 1, errors: ["newegg x: HTTP 403 for https://a"] }] }, now);
  assert.equal(ok.status, "healthy");
  assert.equal(ok.last24h.newListings, 12); assert.equal(ok.last24h.alerts, 1);
  assert.equal(ok.errors[0].error, "newegg x: HTTP 403");
});

test("GPUs $120-$250: judged against launch MSRP, 3-fan first, never above the used market (Natalie, Dec 19 2026)", async () => {
  const { gpuFans, flipperSection } = await import("../api/_lib/flipper.js");
  assert.equal(gpuFans("MSI GeForce RTX 2060 Gaming Z Trio 6GB"), 3);
  assert.equal(gpuFans("Gigabyte GTX 1660 Super Windforce 3X OC"), 3);
  assert.equal(gpuFans("EVGA GTX 1080 Ti FTW3 11GB"), 3);
  assert.equal(gpuFans("Sapphire RX 5700 XT triple fan"), 3);
  assert.equal(gpuFans("ASUS Dual GTX 1660 Super OC"), 2);
  assert.equal(gpuFans("MSI RTX 2060 Ventus 2X 6G"), 2);
  assert.equal(gpuFans("Zotac GTX 1660 Twin Fan"), 2);
  assert.equal(gpuFans("ASUS Phoenix GTX 1660 Super"), 1);
  assert.equal(gpuFans("EVGA RTX 2060 6GB"), null);
  assert.equal(gpuFans("MSI GTX 1080Ti 11GB GDDR5X Dual Slot"), null, "dual slot is not dual fan");
  assert.equal(gpuFans("MSI GeForce GTX 1070 Ti Aero 8G"), 1, "MSI Aero is a blower");
  assert.equal(gpuFans("EVGA GTX 1080 Ti FTW3 Hybrid"), null, "water-cooled, not 3 fans");
  const { findGreatDeals, alertMessage, tierOf } = await import("./deal-alerts.mjs");
  const used = (t, ps) => ps.map(p => AL(t, p));
  const dir = await alertDir("fs-gpumsrp-", {
    // MSRP $349; resale (35th pct) $210
    "RTX 2060": [...used("EVGA RTX 2060 6GB", [210, 215, 220, 225, 230, 235]), AL("MSI RTX 2060 Ventus 2X 6G", 175), AL("MSI RTX 2060 Gaming Z Trio 6GB", 180), AL("ASUS RTX 2060 Phoenix 6GB", 130), AL("EVGA RTX 2060 6GB", 110)],
    // MSRP $379, used ~$130: a $200 card is 47% under MSRP but over its used price
    "GTX 1070": [...used("EVGA GTX 1070 8GB", [125, 128, 130, 132, 135]), AL("MSI GTX 1070 Gaming X dual fan", 200)],
    // MSRP $229: $170 is only 26% under, not a deal
    "GTX 1660 Super": [...used("ASUS GTX 1660 Super", [165, 170, 175, 180, 185]), AL("Zotac GTX 1660 Super twin fan", 170)]
  });
  const sec = await flipperSection("gpumsrp", async p => { try { return JSON.parse((await import("node:fs")).readFileSync((await import("node:path")).join(dir, p), "utf8")); } catch { return null; } });
  assert.deepEqual(sec.listings.filter(x => x.model === "RTX 2060").map(x => x.totalPrice).slice(0, 2), [180, 175], "3-fan $180 ranks above 2-fan $175");
  assert.ok(!sec.listings.some(x => /Phoenix/.test(x.title)), "no single-fan");
  assert.ok(!sec.listings.some(x => x.totalPrice < 120), "under the $120 floor");
  assert.ok(!sec.listings.some(x => x.totalPrice === 200), "GTX 1070 at $200: 47% under MSRP but over its used market");
  assert.ok(!sec.listings.some(x => x.model === "GTX 1660 Super" && x.totalPrice === 170), "under 30% off MSRP");
  const gpus = (await findGreatDeals(dir)).filter(d => d.family === "gpu" || d.family === "rtx");
  const trio = gpus.find(d => d.price === 180);
  assert.ok(trio && trio.sectionId === "gpumsrp" && trio.market === 349 && trio.underPct === 48);
  assert.ok(!gpus.some(d => d.price === 200), "GTX 1070 over used market never alerts");
  assert.equal(tierOf(trio), 4, "48% under MSRP = tier 4");
  const m = alertMessage(trio);
  assert.match(m.body, /launch MSRP ~\$349 \(48% under\)/);
  assert.match(m.body, /3 fans · used resale ~\$\d+/);
  assert.equal(new Set(gpus.map(d => d.key)).size, gpus.length, "each listing alerts once");
});

test("RTX GPUs rank first; crashing / Alienware Area-51m / ASUS Turbo cards never alert (Dec 25 2026)", async () => {
  const { isJunk, singleFanGpu, findGreatDeals } = await import("./deal-alerts.mjs");
  for (const t of ["Zotac NVIDIA RTX 3070 OC 8GB ******CRASHING ISSUE", "RTX 3060 crashes in games", "Genuine Alienware Area 51M Nvidia RTX 2060 6GB Video Card", "RTX 2070 DGFF card", "GTX 1080 black screen"]) assert.equal(isJunk(t, "gpu"), true, t);
  assert.equal(singleFanGpu("ASUS Turbo RTX 2070 Super EVO"), true);
  const dir = await alertDir("fs-rtx-", {
    "RTX 2060": [...[210, 215, 220, 225, 230, 235].map(p => AL("EVGA RTX 2060 6GB", p)), AL("MSI RTX 2060 Ventus 2X 6G", 175)],
    "GTX 1070 Ti": [...[230, 232, 235, 238, 240].map(p => AL("EVGA GTX 1070 Ti 8GB", p)), AL("MSI GTX 1070 Ti Gaming dual fan", 140)]
  });
  const deals = await findGreatDeals(dir);
  assert.equal(deals.find(d => d.price === 175)?.family, "rtx", "RTX cards have their own family and limits");
  assert.equal(deals.find(d => d.price === 140)?.family, "gpu");
  const { sendAlerts } = await import("./deal-alerts.mjs");
  const many = Array.from({ length: 6 }, (_, i) => ({ key: "g" + i, family: "gpu", url: "https://www.ebay.com/itm/" + (950000000000 + i), title: "GTX " + i, model: "GTX 1070 Ti", price: 140, market: 449, underPct: 69, marketKind: "msrp", score: 72 }))
    .concat(Array.from({ length: 2 }, (_, i) => ({ key: "r" + i, family: "rtx", url: "https://www.ebay.com/itm/" + (960000000000 + i), title: "RTX " + i, model: "RTX 2060", price: 175, market: 349, underPct: 50, marketKind: "msrp", score: 53 })));
  const r = await sendAlerts(many, { topic: "t", fetchImpl: async () => ({ ok: true }), now: new Date("2026-12-25T17:00:00Z") });
  assert.deepEqual(r.sent.filter(k => k.startsWith("r")).sort(), ["r0", "r1"], "GTX deals don't crowd out RTX ones");
});

test("deal watcher: while eBay says 429, one probe search per cycle instead of 7 (Dec 25 2026)", async () => {
  const { watchTypesFor, watchTypesNow, isRateLimited } = await import("./build-snapshots.mjs");
  assert.equal(watchTypesNow(watchTypesFor(0), true).length, 1);
  assert.equal(watchTypesNow(watchTypesFor(0), false).length, 7);
  assert.equal(isRateLimited("eBay search failed: rate-limited (HTTP 429): Too many requests."), true);
  assert.equal(isRateLimited("eBay search failed: request failed (HTTP 500)"), false);
});

test("deal watcher: the GPU search covers eBay's whole graphics card category, newest 200 (Dec 26 2026)", async () => {
  const { searchEbay } = await import("../api/_lib/market.js");
  const { WATCH_TYPES } = await import("./build-snapshots.mjs");
  assert.ok(!["gpu2", "gpu3", "gpu4", "gpu5"].some(t => t in WATCH_TYPES), "keyword GPU searches are covered by the category search");
  const original = globalThis.fetch, saved = { id: process.env.EBAY_CLIENT_ID, secret: process.env.EBAY_CLIENT_SECRET };
  process.env.EBAY_CLIENT_ID = "test-id"; process.env.EBAY_CLIENT_SECRET = "test-only-secret";
  const urls = [];
  globalThis.fetch = async url => { urls.push(String(url)); return { ok: true, status: 200, json: async () => String(url).includes("oauth2") ? { access_token: "t", expires_in: 7200 } : { itemSummaries: [] } }; };
  try {
    await searchEbay({ query: "", category: "GPU", condition: "any", sort: "newlyListed", limit: 200 });
    const search = urls.filter(u => u.includes("item_summary/search"));
    assert.equal(search.length, 1, "no keyword: no retry without the category");
    const p = new URL(search[0]).searchParams;
    assert.equal(p.get("q"), null);
    assert.equal(p.get("category_ids"), "27386");
    assert.equal(p.get("limit"), "200");
    assert.equal(p.get("sort"), "newlyListed");
  } finally { globalThis.fetch = original; process.env.EBAY_CLIENT_ID = saved.id ?? ""; process.env.EBAY_CLIENT_SECRET = saved.secret ?? ""; if (saved.id === undefined) delete process.env.EBAY_CLIENT_ID; if (saved.secret === undefined) delete process.env.EBAY_CLIENT_SECRET; }
});
