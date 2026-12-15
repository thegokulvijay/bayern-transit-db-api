import express from "express";

const app = express();
const PORT = process.env.PORT || 3000;
const CACHE_TTL_MS = 22000; // 22s server cache so 25s client polling stays fresh & rate-limit safe
const cache = new Map();

// Allow requests from GitHub Pages, local files, and Android WebView APKs
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/", (_req, res) => {
  res.json({
    service: "Bayern Transit Dock DB API",
    status: "online",
    endpoints: ["/api/trains?from=8004789&to=8000261&regionalOnly=1"]
  });
});

function extractDelayReason(legs) {
  const keywords = /verspätung|störung|signal|weiche|bauarbeiten|person|notarzt|polizei|streik|unwetter|witterung|delay|disruption|construction|technical|repairs|late/i;
  for (const leg of legs) {
    const remarks = Array.isArray(leg.remarks) ? leg.remarks : [];
    const prioritized = remarks.find(
      (r) => (r.type === "status" || r.type === "warning" || r.type === "hint") && (r.summary || r.text)
    );
    if (prioritized) {
      return (prioritized.summary || prioritized.text || "").trim();
    }
    const keywordMatch = remarks.find((r) => keywords.test(`${r.summary || ""} ${r.text || ""}`));
    if (keywordMatch) {
      return (keywordMatch.summary || keywordMatch.text || "").trim();
    }
  }
  return null;
}

async function fetchFromDbRest(from, to, regionalOnly) {
  const nowIso = encodeURIComponent(new Date().toISOString());
  const products = regionalOnly
    ? "nationalExpress=false&national=false&regional=true&suburban=true&bus=false"
    : "nationalExpress=true&national=true&regional=true&suburban=true&bus=false";

  const url = `https://v6.db.transport.rest/journeys?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&departure=${nowIso}&${products}&results=8&remarks=true`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8500);
  const response = await fetch(url, {
    signal: controller.signal,
    headers: { "User-Agent": "BayernTransitDock/3.14" }
  });
  clearTimeout(timer);

  if (!response.ok) {
    throw new Error(`DB REST HTTP ${response.status}`);
  }
  const data = await response.json();
  const nowCutoff = Date.now() - 60000;

  return (data.journeys || [])
    .map((j) => {
      const legs = (j.legs || []).filter((l) => !l.walking);
      if (!legs.length) return null;
      const first = legs[0];
      const last = legs[legs.length - 1];

      const plannedDep = first.plannedDeparture || first.departure;
      const actualDep = first.departure || first.plannedDeparture;
      const plannedArr = last.plannedArrival || last.arrival;
      const actualArr = last.arrival || last.plannedArrival;
      if (!actualDep || new Date(actualDep).getTime() < nowCutoff) return null;

      const calcDelay = first.departureDelay != null
        ? Math.round(first.departureDelay / 60)
        : Math.round((new Date(actualDep) - new Date(plannedDep)) / 60000);

      return {
        line: legs.map((l) => l.line?.name).filter(Boolean).join(" → ") || "DB",
        plannedDep,
        actualDep,
        plannedArr,
        actualArr,
        delayMin: Math.max(0, calcDelay),
        platform: first.departurePlatform || first.plannedDeparturePlatform || "—",
        transfers: Math.max(0, legs.length - 1),
        delayReason: extractDelayReason(legs)
      };
    })
    .filter(Boolean);
}

async function fetchFromTransitous(fromName, toName, regionalOnly) {
  const geo = async (q) => {
    const r = await fetch(`https://api.transitous.org/api/v1/geocode?text=${encodeURIComponent(q)}&type=STOP`);
    if (!r.ok) return null;
    const arr = await r.json();
    return (Array.isArray(arr) ? arr : arr.results || []).find((x) => x && x.id);
  };
  const [fStop, tStop] = await Promise.all([geo(fromName), geo(toName)]);
  if (!fStop || !tStop) return [];

  const modes = regionalOnly
    ? "REGIONAL_FAST,REGIONAL,SUBURBAN,RAIL"
    : "HIGHSPEED,LONG_DISTANCE,REGIONAL_FAST,REGIONAL,SUBURBAN,RAIL";
  const url = `https://api.transitous.org/api/v6/plan?fromPlace=${encodeURIComponent(fStop.id)}&toPlace=${encodeURIComponent(tStop.id)}&time=${encodeURIComponent(new Date().toISOString())}&transitModes=${modes}&numItineraries=8&maxPreTransitTime=0&maxPostTransitTime=0`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Transitous HTTP ${r.status}`);
  const data = await r.json();

  return (data.itineraries || [])
    .map((it) => {
      const legs = (it.legs || []).filter((l) => l.mode && l.mode !== "WALK");
      if (!legs.length) return null;
      const first = legs[0];
      const last = legs[legs.length - 1];
      const plannedDep = first.scheduledStartTime || first.startTime;
      const actualDep = first.startTime || first.scheduledStartTime;
      const plannedArr = last.scheduledEndTime || last.endTime;
      const actualArr = last.endTime || last.scheduledEndTime;
      const delayMin = Math.max(0, Math.round((new Date(actualDep) - new Date(plannedDep)) / 60000));
      const alertText = (first.alerts || []).map((a) => a.headerText || a.descriptionText).filter(Boolean)[0] || null;

      return {
        line: legs.map((l) => l.routeShortName || l.displayName || l.mode).filter(Boolean).join(" → "),
        plannedDep,
        actualDep,
        plannedArr,
        actualArr,
        delayMin,
        platform: first.from?.track || first.from?.scheduledTrack || "—",
        transfers: Math.max(0, legs.length - 1),
        delayReason: alertText
      };
    })
    .filter(Boolean);
}

app.get("/api/trains", async (req, res) => {
  const from = String(req.query.from || "8004789").trim();
  const to = String(req.query.to || "8000261").trim();
  const fromName = String(req.query.fromName || "Pfaffenhofen(Ilm)").trim();
  const toName = String(req.query.toName || "München Hbf").trim();
  const regionalOnly = String(req.query.regionalOnly || "1") === "1";

  const cacheKey = `${from}->${to}|${regionalOnly ? "REG" : "ALL"}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return res.json({
      cached: true,
      sourceLabel: cached.sourceLabel,
      updatedAt: cached.ts,
      trains: cached.trains
    });
  }

  try {
    let trains = [];
    let sourceLabel = "DB REST";
    try {
      trains = await fetchFromDbRest(from, to, regionalOnly);
    } catch (_e) {
      trains = [];
    }

    if (!trains.length) {
      trains = await fetchFromTransitous(fromName, toName, regionalOnly);
      sourceLabel = "DELFI";
    }

    const ts = Date.now();
    cache.set(cacheKey, { ts, trains, sourceLabel });
    return res.json({
      cached: false,
      sourceLabel,
      updatedAt: ts,
      trains
    });
  } catch (err) {
    if (cached) {
      return res.json({
        cached: true,
        stale: true,
        sourceLabel: cached.sourceLabel,
        error: err.message,
        updatedAt: cached.ts,
        trains: cached.trains
      });
    }
    return res.status(502).json({ error: err.message, trains: [] });
  }
});

app.listen(PORT, () => {
  console.log(`Bayern Transit DB API running on port ${PORT}`);
});
