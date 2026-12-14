// Scanner health from the builder's state.json (saved on the `data` branch).
// Status is based on successful eBay searches and saved results, never on
// whether a workflow exists or the site loads.
const QUIET = { from: 3, to: 8, tz: "America/New_York" };
export const quietNow = (date = new Date()) => {
  const h = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: QUIET.tz }).format(date));
  return h >= QUIET.from && h < QUIET.to;
};

export function scannerHealth(state, now = new Date()) {
  const ms = now.getTime();
  const age = iso => (iso && Number.isFinite(Date.parse(iso)) ? Math.round((ms - Date.parse(iso)) / 60000) : null);
  const runs = state?.runs || [];
  const day = runs.filter(r => age(r.at) !== null && age(r.at) <= 24 * 60);
  const hour = runs.filter(r => age(r.at) !== null && age(r.at) <= 60);
  const sum = (rs, k) => rs.reduce((n, r) => n + (Number(r[k]) || 0), 0);
  const lastWatchOkAt = state?.lastWatchOkAt || runs.find(r => r.watched > 0)?.at || null;
  const dataAge = age(state?.updatedAt), watchAge = age(lastWatchOkAt);
  const reasons = [];
  let status = "healthy";
  // The refresh chain publishes every ~50-75 min; the watcher runs ~45 of them.
  if (dataAge === null || dataAge > 180) { status = "offline"; reasons.push(dataAge === null ? "no saved scan data" : `no saved scan for ${Math.round(dataAge / 6) / 10} h`); }
  else if (dataAge > 100) { status = "delayed"; reasons.push(`last saved scan ${dataAge} min ago`); }
  if (status === "healthy" && (watchAge === null || watchAge > 120)) { status = "degraded"; reasons.push(watchAge === null ? "no successful eBay watch search recorded" : `last successful eBay watch search ${watchAge} min ago`); }
  const recent = runs.slice(0, 3);
  const failures = { watch: sum(recent, "watchErrors"), liveCheck: sum(recent, "verifyFailures"), ntfy: sum(recent, "alertFailures") };
  if (status === "healthy" && (failures.ntfy > 0 || failures.liveCheck > 0 || failures.watch >= 5)) { status = "degraded"; reasons.push(`recent failures: ${failures.watch} eBay searches, ${failures.liveCheck} live checks, ${failures.ntfy} notifications`); }
  const errors = {};
  for (const r of day) for (const e of r.errors || []) { const k = String(e).replace(/ for https?:\S+/, "").replace(/\d{9,}/g, "#").slice(0, 70); errors[k] = (errors[k] || 0) + 1; }
  const byType = {};
  for (const r of day) for (const [t, m] of Object.entries(r.watchByType || {})) { const b = (byType[t] ||= { seen: 0, matched: 0, alerts: 0 }); b.seen += m.seen || 0; b.matched += m.matched || 0; b.alerts += m.alerts || 0; }
  const fam = k => { const o = {}; for (const r of day) for (const [f, n] of Object.entries(r[k] || {})) o[f] = (o[f] || 0) + n; return o; };
  return {
    status, reasons, quietHours: quietNow(now), checkedAt: now.toISOString(),
    lastScanAt: state?.updatedAt || null, lastScanAgeMin: dataAge,
    lastWatchOkAt, lastWatchAgeMin: watchAge,
    lastNewListingAt: state?.lastNewListingAt || null, lastAlertAt: state?.lastAlertAt || null,
    version: runs.find(r => r.sha)?.sha || null,
    lastHour: { scans: hour.length, newListings: sum(hour, "watchNew"), seen: sum(hour, "watched") },
    last24h: { scans: day.length, seen: sum(day, "watched"), newListings: sum(day, "watchNew"), alerts: sum(day, "alerts") + sum(day, "watchAlerts"), deferred: sum(day, "alertsDeferred"), quietHeld: sum(day, "alertsQuiet"), watchCalls: sum(day, "watchCalls"), checkCalls: sum(day, "checkCalls"), credits: sum(day, "credits") },
    failures, errors: Object.entries(errors).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([error, count]) => ({ error, count })),
    byType, dealsByFamily: fam("dealsByFamily"), alertsByFamily: fam("alertsByFamily"),
    runs: runs.slice(0, 8).map(r => ({ at: r.at, job: r.job || null, watched: r.watched || 0, watchNew: r.watchNew || 0, alerts: (r.alerts || 0) + (r.watchAlerts || 0), errors: (r.errors || []).length }))
  };
}
