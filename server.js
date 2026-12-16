import express from "express";

const app = express();
const PORT = process.env.PORT || 10000;
const cache = new Map();
const CACHE_TTL_MS = 30_000;

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/", (req, res) => {
  res.json({
    status: "ok",
    service: "bayern-transit-db-api",
    usage: "/api/trains?from=Pfaffenhofen (Ilm)&to=München Hbf"
  });
});

app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "bayern-transit-db-api" });
});

async function resolveTransitousStop(query) {
  const trimmed = String(query || "").trim();
  if (!trimmed) return null;
  const url = `https://api.transitous.org/api/v1/geocode?text=${encodeURIComponent(trimmed)}&type=STOP`;
  const res = await fetch(url, {
    headers: { "User-Agent": "BayernTransitDock/3.14" }
  });
  if (!res.ok) throw new Error(`Transitous geocode HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data) ? data : (data.results || []);
  return list.find((item) => item && item.id) || null;
}

async function fetchTransitousTrains(fromQuery, toQuery) {
  const [fromStop, toStop] = await Promise.all([
    resolveTransitousStop(fromQuery),
    resolveTransitousStop(toQuery)
  ]);

  if (!fromStop?.id || !toStop?.id) {
    throw new Error(`Could not resolve stops for "${fromQuery}" -> "${toQuery}"`);
  }

  const nowIso = encodeURIComponent(new Date().toISOString());
  const modes = "HIGHSPEED,LONG_DISTANCE,REGIONAL_FAST,REGIONAL,SUBURBAN,RAIL";
  const url = `https://api.transitous.org/api/v6/plan?fromPlace=${encodeURIComponent(fromStop.id)}&toPlace=${encodeURIComponent(toStop.id)}&time=${nowIso}&transitModes=${modes}&numItineraries=6&maxPreTransitTime=0&maxPostTransitTime=0`;

  const res = await fetch(url, {
    headers: { "User-Agent": "BayernTransitDock/3.14" }
  });
  if (!res.ok) throw new Error(`Transitous plan HTTP ${res.status}`);
  const data = await res.json();

  return (data.itineraries || [])
    .map((it) => {
      const legs = (it.legs || []).filter((l) => l.mode && l.mode !== "WALK");
      if (!legs.length) return null;
      const first = legs[0];
      const last = legs[legs.length - 1];

      const plannedDeparture = first.scheduledStartTime || first.startTime || null;
      const liveDeparture = first.startTime || first.scheduledStartTime || null;
      const plannedArrival = last.scheduledEndTime || last.endTime || null;
      const liveArrival = last.endTime || last.scheduledEndTime || null;

      const delayMinutes =
        plannedDeparture && liveDeparture
          ? Math.max(0, Math.round((new Date(liveDeparture) - new Date(plannedDeparture)) / 60000))
          : 0;

      const remarks = (first.alerts || [])
        .map((a) => a.headerText || a.descriptionText)
        .filter(Boolean);

      return {
        line: legs.map((l) => l.routeShortName || l.displayName || l.mode).filter(Boolean).join(" → ") || "DB",
        mode: first.mode || "RAIL",
        from: first.from?.name || fromStop.name || fromQuery,
        to: last.to?.name || toStop.name || toQuery,
        plannedDeparture,
        liveDeparture,
        plannedArrival,
        liveArrival,
        delayMinutes,
        platform: first.from?.scheduledTrack || null,
        livePlatform: first.from?.track || first.from?.scheduledTrack || null,
        cancelled: Boolean(first.cancelled),
        transfers: Math.max(0, legs.length - 1),
        remarks
      };
    })
    .filter(Boolean);
}

app.get("/api/trains", async (req, res) => {
  const fromQuery = String(req.query.from || "Pfaffenhofen (Ilm)").trim();
  const toQuery = String(req.query.to || "München Hbf").trim();
  const cacheKey = `${fromQuery.toLowerCase()}->${toQuery.toLowerCase()}`;

  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return res.json(cached.data);
  }

  try {
    const trains = await fetchTransitousTrains(fromQuery, toQuery);
    const payload = {
      updatedAt: new Date().toISOString(),
      source: "Transitous",
      from: fromQuery,
      to: toQuery,
      count: trains.length,
      trains
    };
    cache.set(cacheKey, { ts: Date.now(), data: payload });
    return res.json(payload);
  } catch (err) {
    const detail = err?.cause?.message || err?.message || String(err);
    return res.status(502).json({
      error: "Upstream DB fetch failed",
      from: fromQuery,
      to: toQuery,
      message: detail
    });
  }
});

app.listen(PORT, () => {
  console.log(`Bayern Transit DB API running on port ${PORT}`);
});
