import { readSnapshot } from "./_lib/snapshots.js";
import { scannerHealth } from "./_lib/health.js";

// GET /api/analytics: the analytics summary the background builder saves
// after each refresh (analytics.json). Saved data only — no API credits.
export default async function handler(req, res) {
  // GET /api/analytics?health=1: live scanner health from state.json.
  if ((req.query || {}).health) {
    const state = await readSnapshot("state.json");
    res.setHeader?.("Cache-Control", "public, s-maxage=60, stale-while-revalidate=120");
    if (!state) return res.status(200).json({ status: "unverified", reasons: ["could not read state.json from the data branch"] });
    return res.status(200).json(scannerHealth(state));
  }
  const data = await readSnapshot("analytics.json");
  if (!data) {
    res.setHeader?.("Cache-Control", "no-store");
    return res.status(200).json({ available: false, message: "Analytics appear after the next background update." });
  }
  res.setHeader?.("Cache-Control", "public, s-maxage=300, stale-while-revalidate=3600");
  res.status(200).json({ available: true, ...data });
}
