import express from "express";
import { createClient } from "db-vendo-client";
import { profile as dbnavProfile } from "db-vendo-client/p/dbnav/index.js";

const app = express();
const PORT = process.env.PORT || 10000;
const client = createClient(dbnavProfile, "dock-transit-dashboard");

const cache = new Map();
const CACHE_TTL_MS = 45_000;

app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "bayern-transit-db-api" });
});

async function resolveStationId(query) {
  const trimmed = String(query || "").trim();
  if (!trimmed) return null;
  if (/^\d{6,9}$/.test(trimmed)) return trimmed;

  const locations = await client.locations(trimmed, { results: 1 });
  const match = Array.isArray(locations)
    ? locations.find((loc) => loc?.station?.id || loc?.id)
    : null;

  return match?.station?.id || match?.id || null;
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
    const [fromId, toId] = await Promise.all([
      resolveStationId(fromQuery),
      resolveStationId(toQuery),
    ]);

    if (!fromId || !toId) {
      return res.status(404).json({
        error: "Could not resolve origin or destination station",
        from: fromQuery,
        to: toQuery,
        fromId,
        toId,
      });
    }

    const result = await client.journeys(fromId, toId, {
      results: 6,
      remarks: true,
      stopovers: false,
    });

    const journeys = Array.isArray(result?.journeys) ? result.journeys : [];

    const trains = journeys.map((journey) => {
      const legs = Array.isArray(journey.legs) ? journey.legs : [];
      const firstLeg = legs[0] || {};
      const lastLeg = legs[legs.length - 1] || firstLeg;

      const delayMinutes =
        typeof firstLeg.departureDelay === "number"
          ? Math.round(firstLeg.departureDelay / 60)
          : 0;

      const remarks = (Array.isArray(firstLeg.remarks) ? firstLeg.remarks : [])
        .map((r) => r?.text || r?.summary)
        .filter(Boolean);

      return {
        line: firstLeg.line?.name || "DB",
        mode: firstLeg.line?.mode || "train",
        from: firstLeg.origin?.name || fromQuery,
        to: lastLeg.destination?.name || toQuery,
        plannedDeparture: firstLeg.plannedDeparture || null,
        liveDeparture: firstLeg.departure || firstLeg.plannedDeparture || null,
        plannedArrival: lastLeg.plannedArrival || null,
        liveArrival: lastLeg.arrival || lastLeg.plannedArrival || null,
        delayMinutes,
        platform: firstLeg.plannedPlatform || null,
        livePlatform: firstLeg.platform || firstLeg.plannedPlatform || null,
        cancelled: Boolean(firstLeg.cancelled),
        transfers: Math.max(0, legs.length - 1),
        remarks,
      };
    });

    const payload = {
      updatedAt: new Date().toISOString(),
      from: fromQuery,
      to: toQuery,
      count: trains.length,
      trains,
    };

    cache.set(cacheKey, { ts: Date.now(), data: payload });
    return res.json(payload);
  } catch (err) {
    return res.status(502).json({
      error: "Upstream DB fetch failed",
      from: fromQuery,
      to: toQuery,
      message: err?.message || "Unknown error",
    });
  }
});

app.listen(PORT, () => {
  console.log(`Bayern Transit DB API running on port ${PORT}`);
});
