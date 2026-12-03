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

The multi-stage [`Dockerfile`](./Dockerfile) builds one production image that runs either the API server (default) or the Temporal Worker:

```bash
docker build -t hotel-offer-orchestrator:latest .

# Run API server (requires reachable Redis and Temporal)
docker run --rm -p 3000:3000 --env-file .env hotel-offer-orchestrator:latest

# Run Temporal worker
docker run --rm --env-file .env hotel-offer-orchestrator:latest node dist/worker.js
```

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
| `PORT` | `3000` | HTTP server port |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URI |
| `REDIS_CACHE_TTL_SECONDS` | `300` | TTL (in seconds) for cached city hotel data |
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
│   ├── app.ts                    # Express app wiring & JSON 404/error boundaries
│   ├── config.ts                 # Zod-validated environment configuration
│   ├── server.ts                 # API server entrypoint & graceful shutdown
│   ├── worker.ts                 # Temporal worker entrypoint
│   ├── types.ts                  # Shared domain & DTO interfaces
│   ├── domain/deduplicate.ts     # Offer deduplication & tie-breaking logic
│   ├── middleware/errorHandler.ts
│   ├── redis/hotelCache.ts       # Sorted Set + Hash Redis cache & ZRANGEBYSCORE filtering
│   ├── routes/
│   │   ├── health.ts             # /health probe (Redis, Temporal, Supplier A & B)
│   │   └── hotels.ts             # GET /api/hotels route
│   ├── services/hotelService.ts  # Cache-aside orchestration & Redis filtering service
│   ├── suppliers/
│   │   ├── mockData.ts           # Overlapping hotel datasets
│   │   └── mockRouter.ts         # /supplierA/hotels, /supplierB/hotels, status toggle
│   ├── temporal/
│   │   ├── activities.ts         # fetchSupplierHotels & saveHotelsToCache activities
│   │   ├── bundle.ts             # Pre-builds workflow-bundle.js for production
│   │   ├── client.ts             # Temporal client wrapper & error mapping
│   │   ├── connect.ts            # Connection retry with exponential backoff
│   │   ├── worker.ts             # Temporal worker bootstrap
│   │   └── workflows.ts          # aggregateHotelsWorkflow definition
│   └── validators/hotelsQuery.ts # Zod query parameter validation
└── tests/
    ├── api.test.ts
    ├── config.test.ts
    ├── deduplicate.test.ts
    ├── hotelCache.test.ts
    ├── mockSuppliers.test.ts
    └── temporal.test.ts
```
