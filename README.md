# Live Fleet Dispatch Console

Real-time delivery dispatch system built with TypeScript, Fastify, Socket.IO, PostgreSQL + PostGIS, OSRM, MapLibre GL, and Gemini 3.5 Flash-Lite (with Groq backup and deterministic fallback).

## Repo Layout

- `/web` — Dispatcher map console (`/dispatch`) and Driver mobile web app (`/driver`)
- `/backend` — Fastify API, Socket.IO realtime server, PostGIS queries, AI tools, concurrency test
- `/simulator` — Seeded driver simulator, AI vs nearest-driver comparison script, scale test

## Quick Start

1. Copy `.env.example` to `.env` and optionally add `GEMINI_API_KEY` (and/or `GROQ_API_KEY`). The app also works without keys using its deterministic fallback.
2. Start everything with seed data:

```bash
docker compose up --build
```

- Dispatcher console: `http://localhost:5173/dispatch`
- Driver mobile app: `http://localhost:5173/driver`
- Backend API: `http://localhost:4000/api/health`

Note: On first boot, the `osrm` container downloads the New Delhi OSM extract (~30 MB) and builds the routing graph. The backend and simulator fall back to road-factor estimates while OSRM finishes initializing.

## Simulator & Test Commands

Run these from the repo root once `docker compose up` is running:

```bash
# 50 drivers at 1x speed (normal shift, deterministic seed)
npm run sim:normal

# 50 drivers at 10x speed (full shift in minutes)
npm run sim:fast

# 36-order AI suggestions vs nearest-driver comparison
npm run sim:compare

# Scale test (ramps driver count and measures p50/p95/p99 latency)
npm run sim:scale

# Automated concurrency test (20 simultaneous assigns for one driver -> exactly 1 succeeds)
npm run test:concurrency
```

## Reproducing Demo Features

1. **Live Map & Zones**: Open `/dispatch` and run `npm run sim:normal`. All 50 drivers stream GPS at 1 Hz and move smoothly across the 4 New Delhi delivery zones.
2. **Driver Route & 30-Min Trail**: Click any driver dot on the map to render their active OSRM route and last 30 minutes of GPS history.
3. **Order Lifecycle & Takeover**: Open `/driver` in a second tab, pick `DRV-01`, click **Take Over**. Create or assign an order to `DRV-01` from `/dispatch`. Accept within 30 seconds in `/driver`, then mark **Picked Up** and **Delivered**.
4. **Concurrent Assignment Lock**: Run `npm run test:concurrency`. Sends 20 parallel `POST /api/orders/:id/assign` requests for `DRV-01`; asserts 1 HTTP 200 and 19 HTTP 409 responses.
5. **AI Ops Copilot**: In `/dispatch`, ask `"Which drivers in North Zone will miss their deadline?"`. The backend executes live PostGIS/SQL tools and answers only from returned rows.
6. **AI Dispatch Suggestions**: Click **AI Top 3 Suggestions** on any `created` order to rank idle drivers by ETA, deadline slack, and zone affinity.
7. **Voice Note -> Incident -> ETA Update**: In `/driver`, click **Record Voice** (Chrome Web Speech API) or type a delay note and click **Send Incident**. The incident appears in `/dispatch` and active/nearby order ETAs update automatically.
8. **Offline Mode (Phase 3)**: In `/driver` while taken over, enable Chrome DevTools **Offline** mode. GPS pings and status updates queue in `localStorage` and sync in chronological order when back online.
9. **Dispatcher Reconnect (Phase 3)**: Disconnect/reconnect the `/dispatch` tab; Socket.IO emits `dispatcher:sync` with the last seen event `seq` so no order events are missed.

## Measured Results

Measured locally on Docker Desktop (PostgreSQL 16 + PostGIS 3.4, Fastify + Socket.IO, Node 22):

### 1. Update Latency & Scale Limit (`npm run sim:scale`)

| Drivers (1 Hz) | p50 | p95 | p99 | Notes |
|---|---|---|---|---|
| 50 | 72 ms | 153 ms | 154 ms | Well under the 2000 ms target |
| 100 | 112 ms | 750 ms | 753 ms | All pings ingested cleanly |
| 200 | 197 ms | 765 ms | 794 ms | Stable |
| 400 | 285 ms | 348 ms | 1953 ms | Sample backlog begins (Postgres pool saturation) |
| 800 | 893 ms | 1741 ms | 1761 ms | Heavy write queuing (~29% of pings processed in window) |

**What broke first**: Around **400 drivers/sec** (800 SQL writes/sec across `drivers` upsert + `driver_locations` insert), the 25-connection Postgres pool begins queuing writes and dropping throughput, pushing p99 to ~2 s. Batching `driver_locations` inserts (e.g. flushing every 500 ms) would push this limit much higher.

### 2. AI Dispatch vs. Nearest-Driver (`npm run sim:compare`, 36 seeded orders)

| Strategy | Orders | On-Time | On-Time % | Total Distance | Avg ETA |
|---|---|---|---|---|---|
| Nearest Driver | 36 | 7 | 19.4% | 636.5 km | 45.6 min |
| AI Dispatch | 36 | 8 | 22.2% | 668.7 km | 40.1 min |

**Why AI performed better**: The nearest-driver rule greedily assigns the closest driver by straight-line distance even if that driver already has queued work, which inflates average ETA (45.6 min vs. 40.1 min). AI scoring trades a small amount of extra travel distance (+5%) to pick less-loaded drivers with better deadline slack, improving on-time rate and cutting average ETA by 5.5 minutes.

### 3. Concurrent Assignment Safety (`npm run test:concurrency`)

- `src/assign.test.ts`: **1 passed** (362 ms) — 20 simultaneous `POST /api/orders/:id/assign` requests for `DRV-01` produced **1 × HTTP 200** and **19 × HTTP 409**.
