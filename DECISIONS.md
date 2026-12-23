# Technical Decisions

## 1. Stack: TypeScript Everywhere (React + Vite, Fastify + Socket.IO, Node Simulator)
- **Options considered**: Python FastAPI backend + React web; Go backend + React web; full TypeScript.
- **Choice**: TypeScript across `/web`, `/backend`, and `/simulator`.
- **Trade-off**: Sharing types and Socket.IO client/server conventions speeds up a 48-hour build and handles high WebSocket fan-out cleanly. Python would have stronger native GIS libraries (`shapely`), but PostGIS already handles all spatial queries in SQL.

## 2. Maps & Routing: MapLibre GL + OpenFreeMap + Local OSRM
- **Options considered**: Leaflet + OSM raster tiles; Valhalla; GraphHopper; public OSRM demo.
- **Choice**: MapLibre GL with OpenFreeMap vector tiles and a local OSRM container using the BBBike New Delhi extract.
- **Trade-off**: Leaflet is simpler at 50 markers, but MapLibre renders all drivers in a single WebGL GeoJSON source so the map does not bottleneck first during the Phase 3 scale test. Local OSRM avoids public demo rate limits (1 req/s) and gives sub-10ms car routes.

## 3. Realtime Transport: Socket.IO over WebSockets (Skipping MQTT for v1)
- **Options considered**: Mosquitto MQTT broker + WebSocket bridge; raw `ws`; Socket.IO.
- **Choice**: Socket.IO.
- **Trade-off**: Both the dispatcher console and driver app run in browsers. Adding an MQTT broker would add another moving part without improving browser UX. Socket.IO gives built-in reconnection and event framing; adding an explicit `events` table with monotonic `seq` numbers guarantees no missed order events on reconnect.

## 4. Concurrent Assignment Locking: Postgres `SELECT ... FOR UPDATE`
- **Options considered**: Redis distributed lock; optimistic version column; Postgres row lock.
- **Choice**: Single Postgres transaction locking the `drivers` row (`FOR UPDATE`) and `orders` row (`FOR UPDATE`).
- **Trade-off**: Zero extra infrastructure (no Redis required) and strictly serializes competing dispatchers. Verified by `backend/src/assign.test.ts` (20 parallel requests -> 1 succeeds, 19 get HTTP 409).

## 5. AI Provider & Grounding: Gemini 3.5 Flash-Lite + Groq Backup + Tool-Only Data
- **Options considered**: Gemini 3.8 Flash (~20 RPD free); Groq only (~100 RPD free); local Ollama (heavy RAM/download in Docker).
- **Choice**: Gemini 3.5 Flash-Lite primary (~500 RPD free), Groq `openai/gpt-oss-20b` backup, plus a deterministic fallback if both rate-limit or no API key is set.
- **Trade-off**: The LLM never sees raw fleet dumps. Copilot queries must call backend SQL/PostGIS tools, and dispatch suggestions rank drivers in code first so the model only explains real numbers. This prevents hallucinated driver IDs or ETAs.

## 6. Offline Queue & Event Replay (Phase 3)
- **Driver offline**: `localStorage` queues GPS pings and status transitions with ISO timestamps when `navigator.onLine` is false, then replays GPS as a sorted batch (`driver:gps_batch`) and status updates sequentially on reconnect.
- **Dispatcher reconnect**: Every order/incident mutation writes to `events (seq BIGSERIAL)`. Dispatchers track `lastSeq` and request `dispatcher:sync` on reconnect.
