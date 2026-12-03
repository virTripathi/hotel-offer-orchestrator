# Hotel Offer Orchestrator

A TypeScript/Node.js backend service that aggregates overlapping hotel offers from two mock suppliers in parallel via **Temporal.io**, deduplicates hotels by selecting the best-priced offer per hotel name, persists the deduplicated results in **Redis**, and performs price-range filtering natively inside Redis (`ZRANGEBYSCORE` + `HMGET`).

## Architecture

```text
Client
  │
  ├── GET /api/hotels?city=delhi
  │     └── Express API ──▶ Temporal Client ──▶ Temporal Server ──▶ Temporal Worker
  │                                                                   ├── Activity: fetchSupplierHotels(Supplier A) ──┐ (parallel)
  │                                                                   ├── Activity: fetchSupplierHotels(Supplier B) ──┘
  │                                                                   ├── Deduplicate & pick best offer per hotel name
  │                                                                   └── Activity: saveHotelsToCache ──▶ Redis (Sorted Set + Hash)
  │
  ├── GET /api/hotels?city=delhi&minPrice=5000&maxPrice=6000
  │     └── Express API ──▶ Redis ZRANGEBYSCORE + HMGET (auto-warms via Temporal once on cold cache miss)
  │
  └── GET /health
        └── Probes Redis PING, Temporal system info, Supplier A, and Supplier B in parallel
```

### Components

- **Express API (`src/server.ts`, `src/app.ts`)**: Validates query parameters with Zod, dispatches unfiltered city requests to Temporal, serves price-filtered queries natively from Redis (`Cache-Aside`), hosts the mock supplier endpoints, and exposes `/health`.
- **Temporal Worker (`src/worker.ts`, `src/temporal/workflows.ts`, `src/temporal/activities.ts`)**: Runs the deterministic `aggregateHotelsWorkflow` (`Promise.allSettled` parallel fan-out, bounded retry policies, replay-safe workflow logging) and I/O activities (`fetchSupplierHotels`, `saveHotelsToCache`). Production builds pre-bundle workflow code into `dist/temporal/workflow-bundle.js`.
- **Deduplication Domain (`src/domain/deduplicate.ts`)**: Normalizes hotel names (`trim().toLowerCase()`), selects the lowest price per hotel, breaks exact price ties by higher `commissionPct` then `Supplier A`, and strips internal supplier fields (`hotelId`, `city`).
- **Redis Cache (`src/redis/hotelCache.ts`)**: Stores per-city price indexes (`hotels:price_index:{city}` Sorted Set), serialized offers (`hotels:data:{city}` Hash), and metadata (`hotels:meta:{city}`) atomically via `MULTI/EXEC` with configurable TTL.

## Prerequisites

- **Docker & Docker Compose** (recommended for full-stack execution with Temporal & Redis)
- **Node.js 22+** and **npm** (for local development and running tests)

## Quick Start (Docker Compose)

Build and start Temporal (`7233`, Web UI `8233`), Redis (`6379`), the Express API (`3000`), and the Temporal Worker:

```bash
docker compose up -d --build
docker compose ps
```

- **API Base URL**: `http://localhost:3000`
- **Temporal Web UI**: `http://localhost:8233`

Follow logs or stop containers:

```bash
docker compose logs -f api worker
docker compose down
```

### Standalone Docker Image

The multi-stage [`Dockerfile`](./Dockerfile) builds one production image (`NODE_ENV=production`, non-root `node` user) that runs either the API server (default) or the Temporal Worker:

```bash
docker build -t hotel-offer-orchestrator:latest .

# Run API server (requires reachable Redis and Temporal)
docker run --rm -p 3000:3000 --env-file .env hotel-offer-orchestrator:latest

# Run Temporal worker (override/disable image HTTP healthcheck and enable worker heartbeat file)
docker run --rm --env-file .env \
  -e WORKER_HEALTH_FILE=/tmp/worker.healthy \
  --health-cmd='node -e "const fs=require(\"node:fs\");const s=fs.statSync(\"/tmp/worker.healthy\");process.exit(Date.now()-s.mtimeMs<15000?0:1)"' \
  --health-interval=5s --health-timeout=3s --health-retries=6 \
  hotel-offer-orchestrator:latest node dist/worker.js
```

## Production Deployment Guidelines

This repository runs as **two separate Node.js processes** (`api` and `worker`) backed by **Temporal** and **Redis**:

```text
Internet / Clients
  │
  ▼ (HTTPS + Reverse Proxy / WAF)
API Service(s)  [node dist/server.js, PORT=3000]
  ├──► Redis (cache-aside ZRANGEBYSCORE + HMGET + Lua EVAL)
  ├──► Temporal Frontend (gRPC, TEMPORAL_ADDRESS)
  └──► /health probes (Redis + Temporal/pollers + Supplier A/B)
           ▲
           │ (Private network HTTP if using built-in mocks)
Worker Service(s) [node dist/worker.js]
  ├──► Temporal Frontend (long-polls TEMPORAL_TASK_QUEUE)
  ├──► Supplier A & Supplier B HTTP endpoints
  └──► Redis (atomic MULTI/EXEC cache writes)
```

### 1. Required Services & Process Topology

- **API Server (`npm run start:api` / `node dist/server.js`)**: Serves `GET /api/hotels`, `GET /health`, and (if enabled) mock supplier routes. Listens on `PORT` (default `3000`).
- **Temporal Worker (`npm run start:worker` / `node dist/worker.js`)**: Does **not** open an HTTP port. Loads the pre-compiled workflow bundle (`dist/temporal/workflow-bundle.js` created by `npm run build`) and polls `TEMPORAL_TASK_QUEUE`.
- **Temporal Server**: `docker-compose.yml` uses `temporal server start-dev` strictly for local development (in-memory, single-process). In production, deploy a persistent Temporal Cluster (self-hosted with PostgreSQL/MySQL visibility & persistence) reachable at `TEMPORAL_ADDRESS`.
  - *Transport note*: `Connection.connect` (`src/temporal/client.ts`) and `NativeConnection.connect` (`src/temporal/worker.ts`) use plaintext gRPC with `{ address }`. Run Temporal on an isolated private network/VPC or place an mTLS sidecar/tunnel (e.g., Envoy) in front of `TEMPORAL_ADDRESS` if connecting across untrusted networks or to Temporal Cloud.
- **Redis 7+**: Configure `REDIS_URL` with `rediss://` (TLS) and authentication in production.
  - *Topology note*: `RedisHotelCache` executes multi-key `MULTI/EXEC` and Lua `EVAL` across `hotels:price_index:{city}`, `hotels:data:{city}`, and `hotels:meta:{city}`. Use standalone, primary/replica, or Redis Sentinel rather than sharded Redis Cluster. Set `maxmemory-policy volatile-lru` so Redis safely evicts only TTL-bearing cache keys under memory pressure.

### 2. Container & Platform Health Checks

- **API container**: Expose `PORT`. Note that the `Dockerfile` `HEALTHCHECK` probes `http://localhost:3000/health` — if your platform injects a different `PORT` (e.g., `8080`), configure the platform's HTTP health check to target `/health` on `$PORT` and ensure `SUPPLIER_A_BASE_URL` / `SUPPLIER_B_BASE_URL` reflect `$PORT` if using the built-in mock endpoints.
- **Worker container**: Because the worker has no HTTP server, override the image's default `HEALTHCHECK` (or pass `--no-healthcheck`) and set `WORKER_HEALTH_FILE=/tmp/worker.healthy` with a file-freshness probe (as shown in `docker-compose.yml`).
- **`/health` probe semantics**: `GET /health` is a **deep dependency check** that returns:
  - `200` (`status: "ok"`) when Redis, Temporal, worker pollers, and both suppliers are up
  - `200` (`status: "degraded"`) when one supplier is down or `pollers === 0`
  - `503` (`status: "down"`) when Redis, Temporal, or **both** suppliers are unreachable
  Use `/health` as a **readiness / traffic health check** with conservative failure thresholds rather than a strict liveness kill trigger, so a downstream supplier outage does not restart healthy API instances.

### 3. Security & Reverse Proxy Configuration

- **Disable mock control endpoints in production**: `Dockerfile` sets `NODE_ENV=production`, which sets `ENABLE_SUPPLIER_CONTROL=false` by default. Never set `ENABLE_SUPPLIER_CONTROL=true` on a public deployment without also setting a strong `SUPPLIER_CONTROL_TOKEN` (`Authorization: Bearer <token>`).
- **Rate limiting behind a proxy / load balancer**: `createRateLimiter` hashes `req.ip` in per-process memory and Express does not enable `trust proxy` by default. When running behind Nginx, an ALB, Cloudflare, or a PaaS router:
  - Enforce per-client rate limiting at your edge proxy / WAF, and set `RATE_LIMIT_MAX_REQUESTS=0` (or raise the threshold) on the Node API so multiple clients behind the same proxy IP do not share one rate-limit bucket.
- **Network isolation**: Never expose Redis (`6379`), Temporal gRPC (`7233`), or Temporal Web UI (`8233`) publicly. Expose only the API service behind a TLS-terminating reverse proxy.

### 4. Scaling, Timeouts & Graceful Shutdown

- **Horizontal scaling**:
  - Workers scale horizontally without coordination — add replicas pointing to the same `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE`, `TEMPORAL_TASK_QUEUE`, and `REDIS_URL`.
  - API replicas scale horizontally when pointing to external suppliers. If using the built-in mock supplier routes (`/supplierA/hotels`, `/supplierB/hotels`), keep `api` at **1 replica** because `MockSupplierState` is stored in-process memory.
- **Timeout alignment**:
  - Supplier fetch timeout (`SUPPLIER_TIMEOUT_MS`, max `5000ms`) < activity `scheduleToCloseTimeout` (`15s`) + cache write (`3s`) < workflow `workflowExecutionTimeout` (`22s`) < API `server.requestTimeout` (`30s`).
  - Set upstream reverse proxy / load balancer read timeouts to at least **35s** so 22s workflow timeouts return structured JSON `503` responses instead of proxy `504` errors.
- **Graceful shutdown**:
  - On `SIGINT`/`SIGTERM`, the API drains active HTTP connections (up to `5s`) before closing Temporal and Redis connections, and the Worker drains active tasks (`shutdownGraceTime: 5s`), removes `WORKER_HEALTH_FILE`, and closes Redis/Temporal. Configure container `stop_grace_period` to at least **10s**.
- **Observability**: Logs are emitted as structured JSON (`stdout` for `debug`/`info`, `stderr` for `warn`/`error`) with UUID v4 `traceId` propagation (`X-Tracing-Id`) and automatic credential/PII redaction (`src/observability/redaction.ts`). Collect container `stdout`/`stderr` directly with your log driver.

## Local Development (Without Containerizing Node)

1. Start Temporal and Redis via Docker Compose:

   ```bash
   docker compose up -d temporal redis
   ```

2. Install dependencies and configure environment variables:

   ```bash
   npm install
   cp .env.example .env
   ```

3. Run the API server and Temporal worker in separate terminals:

   ```bash
   npm run dev:api
   ```

   ```bash
   npm run dev:worker
   ```

   Or compile with TypeScript + pre-bundle workflows and run production output:

   ```bash
   npm run build
   npm run start:api
   npm run start:worker
   ```

## Environment Variables

Defaults are loaded and validated with Zod in [`src/config.ts`](./src/config.ts) (see [`.env.example`](./.env.example)):

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | *(unset)* (`production` in Docker) | Environment mode; disables `ENABLE_SUPPLIER_CONTROL` by default when `production` |
| `PORT` | `3000` | HTTP server port |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URI (`redis://` or `rediss://`) |
| `REDIS_CACHE_TTL_SECONDS` | `300` | TTL (in seconds) for cached city hotel data (degraded responses capped at `15s`) |
| `TEMPORAL_ADDRESS` | `localhost:7233` | Temporal gRPC frontend address |
| `TEMPORAL_NAMESPACE` | `default` | Temporal namespace |
| `TEMPORAL_TASK_QUEUE` | `hotel-offers` | Temporal task queue shared by client & worker |
| `SUPPLIER_A_BASE_URL` | `http://localhost:3000/supplierA` | Base URL for Supplier A (`http://api:3000/supplierA` in Compose worker) |
| `SUPPLIER_B_BASE_URL` | `http://localhost:3000/supplierB` | Base URL for Supplier B (`http://api:3000/supplierB` in Compose worker) |
| `SUPPLIER_A_DOWN` | `false` | Initial simulated outage state for Supplier A |
| `SUPPLIER_B_DOWN` | `false` | Initial simulated outage state for Supplier B |
| `SUPPLIER_TIMEOUT_MS` | `2000` | HTTP timeout (ms, max `5000`) per supplier request inside Temporal activity |
| `ENABLE_SUPPLIER_CONTROL` | `true` (dev) / `false` (`NODE_ENV=production`) | Enables `POST /api/suppliers/:supplier/status` outage toggle endpoint |
| `SUPPLIER_CONTROL_TOKEN` | *(unset)* | Optional bearer token required by `POST /api/suppliers/:supplier/status` when set |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Sliding window duration (ms) for `/api/hotels` rate limiting |
| `RATE_LIMIT_MAX_REQUESTS` | `120` | Max requests per IP per window on `/api/hotels` (`0` disables) |
| `LOG_LEVEL` | `info` | Centralized JSON log threshold (`debug`, `info`, `warn`, `error`) |
| `WORKER_HEALTH_FILE` | *(unset)* (`/tmp/worker.healthy` in Compose) | Optional heartbeat file path touched every 4s while the Temporal worker is running |

## API Endpoints

### `GET /api/hotels?city=<city>`

Triggers `aggregateHotelsWorkflow` on Temporal to query Supplier A and Supplier B in parallel, deduplicates by hotel name (cheapest price wins), stores the deduplicated list in Redis, and returns the offers sorted by ascending price.

Response headers:
- `X-Cache: BYPASS`
- `X-Degraded-Suppliers: Supplier A` (present only when one supplier failed and the workflow degraded gracefully)

Example response:

```json
[
  { "name": "Meridian", "price": 4500, "supplier": "Supplier A", "commissionPct": 10 },
  { "name": "Holtin", "price": 5340, "supplier": "Supplier B", "commissionPct": 20 },
  { "name": "ITC Maurya", "price": 5600, "supplier": "Supplier B", "commissionPct": 16 },
  { "name": "Radison", "price": 5900, "supplier": "Supplier A", "commissionPct": 13 },
  { "name": "Oberoi", "price": 7000, "supplier": "Supplier B", "commissionPct": 18 },
  { "name": "Taj Palace", "price": 8500, "supplier": "Supplier A", "commissionPct": 15 }
]
```

### `GET /api/hotels?city=<city>&minPrice=<min>&maxPrice=<max>`

Filters offers directly inside Redis using `ZRANGEBYSCORE` on `hotels:price_index:{city}` followed by `HMGET` on `hotels:data:{city}`. Either or both of `minPrice` and `maxPrice` may be provided.

- On cache hit: returns `X-Cache: HIT` directly from Redis without invoking Temporal.
- On cold cache miss: warms Redis once via Temporal, then executes the price-range query inside Redis (`X-Cache: MISS`).

### `GET /supplierA/hotels` & `GET /supplierB/hotels`

Mock supplier endpoints returning static JSON arrays (with optional `?city=` filtering) containing overlapping hotel names for meaningful price comparison:

```json
[
  {
    "hotelId": "a1",
    "name": "Holtin",
    "price": 6000,
    "city": "delhi",
    "commissionPct": 10
  }
]
```

### `POST /api/suppliers/:supplier/status`

Runtime outage simulation endpoint for `supplierA` or `supplierB`:

```bash
curl -s -X POST http://localhost:3000/api/suppliers/supplierA/status \
  -H "Content-Type: application/json" \
  -d '{"healthy": false}'
```

### `GET /health`

Probes Redis, Temporal (including active task-queue worker pollers), Supplier A, and Supplier B in parallel:
- `200` with `status: "ok"` when all dependencies, worker pollers, and suppliers are up
- `200` with `status: "degraded"` when one supplier is down or no Temporal workers are polling
- `503` with `status: "down"` when Redis, Temporal, or both suppliers are down

```json
{
  "status": "ok",
  "dependencies": {
    "redis": { "status": "up", "latencyMs": 2 },
    "temporal": { "status": "up" },
    "worker": { "status": "up", "pollers": 1 }
  },
  "suppliers": {
    "supplierA": { "status": "up", "statusCode": 200, "latencyMs": 5 },
    "supplierB": { "status": "up", "statusCode": 200, "latencyMs": 5 }
  }
}
```

### Error Responses

Validation, routing, and upstream outage errors return structured JSON:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "city query parameter is required"
  }
}
```

## Quick Verification (`curl`)

```bash
# 1. Health baseline
curl -s http://localhost:3000/health

# 2. Aggregate & deduplicate offers for Delhi via Temporal
curl -s "http://localhost:3000/api/hotels?city=delhi"

# 3. Filter inside Redis (verify X-Cache: HIT)
curl -i -s "http://localhost:3000/api/hotels?city=delhi&minPrice=5000&maxPrice=6000"

# 4. City with no results
curl -s "http://localhost:3000/api/hotels?city=atlantis"

# 5. Simulate Supplier A outage and verify /health + graceful degradation
curl -s -X POST http://localhost:3000/api/suppliers/supplierA/status \
  -H "Content-Type: application/json" \
  -d '{"healthy": false}'
curl -s http://localhost:3000/health
curl -i -s "http://localhost:3000/api/hotels?city=delhi"

# 6. Restore Supplier A and refresh cache
curl -s -X POST http://localhost:3000/api/suppliers/supplierA/status \
  -H "Content-Type: application/json" \
  -d '{"healthy": true}'
curl -s "http://localhost:3000/api/hotels?city=delhi"
```

## Testing & Postman Collection

Run TypeScript typechecking, production build, and the Vitest suite (unit, Express API, Redis cache, and Temporal `TestWorkflowEnvironment` integration tests):

```bash
npm run typecheck
npm run build
npm test
npm run test:coverage
```

### Postman Collection

Import [`postman_collection.json`](./postman_collection.json) into Postman and run it sequentially against `http://localhost:3000` (`{{baseUrl}}`). It covers:
1. Health check baseline (`/health`)
2. Mock Supplier A and Supplier B catalog endpoints
3. Parallel orchestration and deduplication for `city=delhi`
4. Redis price filtering (`5000`–`6000`, `X-Cache: HIT`) and empty price range
5. City with no results (`city=atlantis`)
6. Query validation errors (missing `city`, `minPrice > maxPrice`)
7. Simulated Supplier A outage, degraded `/health`, graceful degradation (`X-Degraded-Suppliers: Supplier A`), supplier restoration, and recovery verification

## Project Structure

```text
.
├── Dockerfile
├── docker-compose.yml
├── .env.example
├── postman_collection.json
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── src
│   ├── app.ts                            # Express app wiring & JSON 404/error boundaries
│   ├── config.ts                         # Zod-validated environment configuration
│   ├── server.ts                         # API server entrypoint & graceful shutdown
│   ├── worker.ts                         # Temporal worker entrypoint
│   ├── types.ts                          # Shared domain & DTO interfaces
│   ├── domain/deduplicate.ts             # Offer deduplication & tie-breaking logic
│   ├── middleware/
│   │   ├── errorHandler.ts               # Typed JSON error mapping
│   │   ├── security.ts                   # Security response headers & per-IP rate limiter
│   │   └── tracing.ts                    # Server-generated UUID v4 trace middleware
│   ├── observability/
│   │   ├── logger.ts                     # Centralized structured JSON logger
│   │   ├── redaction.ts                  # Credential, token & PII log redaction
│   │   └── traceContext.ts               # AsyncLocalStorage trace correlation
│   ├── redis/
│   │   ├── client.ts                     # Redis client factory, shutdown & error helpers
│   │   └── hotelCache.ts                 # Sorted Set + Hash Redis cache & Lua ZRANGEBYSCORE filter
│   ├── routes/
│   │   ├── health.ts                     # /health probe (Redis, Temporal/pollers, Supplier A & B)
│   │   └── hotels.ts                     # GET /api/hotels route
│   ├── services/hotelService.ts          # Cache-aside orchestration, coalescing & filtering
│   ├── suppliers/
│   │   ├── mockData.ts                   # Overlapping hotel datasets
│   │   └── mockRouter.ts                 # /supplierA/hotels, /supplierB/hotels, status toggle
│   ├── temporal/
│   │   ├── activities.ts                 # fetchSupplierHotels & saveHotelsToCache activities
│   │   ├── bundle.ts                     # Pre-builds workflow-bundle.js for production
│   │   ├── client.ts                     # Temporal client wrapper & error mapping
│   │   ├── connect.ts                    # Connection retry with exponential backoff
│   │   ├── interceptors.ts               # Temporal client & activity trace propagators
│   │   ├── worker.ts                     # Temporal worker bootstrap & heartbeat file
│   │   ├── workerLogger.ts               # Temporal SDK -> centralized logger adapter
│   │   ├── workflowInterceptors.ts       # Deterministic workflow trace propagator
│   │   └── workflows.ts                  # aggregateHotelsWorkflow definition
│   └── validators/hotelsQuery.ts         # Zod query parameter validation
└── tests/
    ├── api.test.ts
    ├── config.test.ts
    ├── deduplicate.test.ts
    ├── hotelCache.test.ts
    ├── mockSuppliers.test.ts
    ├── observability.test.ts
    └── temporal.test.ts
```
