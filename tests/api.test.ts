import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { ServiceUnavailableError } from '../src/middleware/errorHandler.js';
import { isValidUuidV4 } from '../src/observability/traceContext.js';
import type { RedisHotelCache } from '../src/redis/hotelCache.js';
import { HotelService } from '../src/services/hotelService.js';
import { MockSupplierState } from '../src/suppliers/mockRouter.js';
import type { TemporalOfferClient } from '../src/temporal/client.js';
import type { HotelOffer } from '../src/types.js';

const DELHI_OFFERS: HotelOffer[] = [
  { name: 'Meridian', price: 4500, supplier: 'Supplier A', commissionPct: 10 },
  { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
  { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
];

function createTestHarness(overrides?: {
  cache?: Partial<RedisHotelCache>;
  orchestrator?: Partial<TemporalOfferClient>;
  fetchFn?: typeof fetch;
  rateLimit?: { windowMs: number; maxRequests: number };
}) {
  const cache = {
    saveCityOffers: vi.fn().mockResolvedValue(undefined),
    filterByPrice: vi.fn().mockResolvedValue({ hit: false }),
    ping: vi.fn().mockResolvedValue({ ok: true, latencyMs: 2 }),
    ...overrides?.cache,
  } as unknown as RedisHotelCache;

  const orchestrator: TemporalOfferClient = {
    aggregateHotels: vi.fn().mockResolvedValue({
      city: 'delhi',
      offers: DELHI_OFFERS,
      degradedSuppliers: [],
    }),
    healthCheck: vi.fn().mockResolvedValue(true),
    workerHealthCheck: vi.fn().mockResolvedValue({ temporalUp: true, pollerCount: 1 }),
    ...overrides?.orchestrator,
  };

  const hotelService = new HotelService({ cache, orchestrator });
  const app = createApp({
    supplierState: new MockSupplierState(false, false),
    hotelService,
    ...(overrides?.rateLimit ? { rateLimit: overrides.rateLimit } : {}),
    healthDeps: {
      cache,
      orchestrator,
      supplierABaseUrl: 'http://supplier-a',
      supplierBBaseUrl: 'http://supplier-b',
      fetchFn:
        overrides?.fetchFn ??
        (async () => new Response('[]', { status: 200 })),
    },
  });

  return { app, cache, orchestrator };
}

describe('GET /api/hotels', () => {
  it('validates city and price range parameters strictly with clear 400 messages', async () => {
    const { app } = createTestHarness();

    expect((await request(app).get('/api/hotels')).status).toBe(400);
    expect((await request(app).get('/api/hotels?city=%20%20')).status).toBe(400);
    expect((await request(app).get('/api/hotels?city=delhi:inject*test')).status).toBe(400);

    const neg = await request(app).get('/api/hotels?city=delhi&minPrice=-1');
    expect(neg.status).toBe(400);
    expect(neg.body.error.message).toContain('non-negative number');

    const hex = await request(app).get('/api/hotels?city=delhi&minPrice=0x1700');
    expect(hex.status).toBe(400);
    expect(hex.body.error.message).toContain('non-negative number');

    const emptyMax = await request(app).get('/api/hotels?city=delhi&maxPrice=');
    expect(emptyMax.status).toBe(400);
    expect(emptyMax.body.error.message).toContain('cannot be empty');

    expect((await request(app).get('/api/hotels?city=delhi&minPrice=abc')).status).toBe(400);
    expect((await request(app).get('/api/hotels?city=delhi&minPrice=7000&maxPrice=5000')).status).toBe(
      400,
    );
  });

  it('orchestrates unfiltered city queries via Temporal and returns raw DTO array', async () => {
    const { app, orchestrator } = createTestHarness({
      orchestrator: {
        aggregateHotels: vi.fn().mockResolvedValue({
          city: 'delhi',
          offers: [DELHI_OFFERS[1]!],
          degradedSuppliers: ['Supplier A'],
        }),
      },
    });

    const res = await request(app)
      .get('/api/hotels?city=Delhi')
      .set('X-Tracing-Id', 'spoofed-client-id');

    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('BYPASS');
    expect(res.headers['x-degraded-suppliers']).toBe('Supplier A');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(isValidUuidV4(res.headers['x-tracing-id'])).toBe(true);
    expect(res.headers['x-tracing-id']).not.toBe('spoofed-client-id');
    expect(res.body).toEqual([DELHI_OFFERS[1]]);
    expect(orchestrator.aggregateHotels).toHaveBeenCalledWith('delhi');
  });

  it('serves filtered queries directly from Redis on cache HIT without calling Temporal', async () => {
    const filtered = [DELHI_OFFERS[1]!, DELHI_OFFERS[2]!];
    const { app, cache, orchestrator } = createTestHarness({
      cache: {
        filterByPrice: vi.fn().mockResolvedValue({
          hit: true,
          offers: filtered,
          degradedSuppliers: [],
        }),
      },
    });

    const res = await request(app).get('/api/hotels?city=delhi&minPrice=5000&maxPrice=6000');

    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('HIT');
    expect(res.body).toEqual(filtered);
    expect(cache.filterByPrice).toHaveBeenCalledWith('delhi', 5000, 6000);
    expect(orchestrator.aggregateHotels).not.toHaveBeenCalled();
  });

  it('warms Redis once via Temporal on filtered cache MISS and coalesces concurrent misses', async () => {
    const filterByPrice = vi
      .fn()
      .mockResolvedValueOnce({ hit: false })
      .mockResolvedValueOnce({ hit: false })
      .mockResolvedValue({
        hit: true,
        offers: [DELHI_OFFERS[1]!],
        degradedSuppliers: [],
      });

    let resolveAgg!: (v: { city: string; offers: HotelOffer[]; degradedSuppliers: [] }) => void;
    const aggPromise = new Promise<{ city: string; offers: HotelOffer[]; degradedSuppliers: [] }>(
      (resolve) => {
        resolveAgg = resolve;
      },
    );
    const aggregateHotels = vi.fn(() => aggPromise);

    const { app } = createTestHarness({
      cache: { filterByPrice },
      orchestrator: { aggregateHotels },
    });

    const both = Promise.all([
      request(app).get('/api/hotels?city=delhi&minPrice=5300&maxPrice=5500'),
      request(app).get('/api/hotels?city=delhi&minPrice=5300&maxPrice=5500'),
    ]);
    await vi.waitFor(() => expect(filterByPrice).toHaveBeenCalledTimes(2));
    resolveAgg({ city: 'delhi', offers: DELHI_OFFERS, degradedSuppliers: [] });

    const [res1, res2] = await both;
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.headers['x-cache']).toBe('MISS');
    expect(res2.headers['x-cache']).toBe('MISS');
    expect(aggregateHotels).toHaveBeenCalledTimes(1);
  });

  it('falls back to aggregated result filtering if Redis misses immediately after orchestration', async () => {
    const filterByPrice = vi.fn().mockResolvedValue({ hit: false });
    const { app } = createTestHarness({ cache: { filterByPrice } });

    const res = await request(app).get('/api/hotels?city=delhi&minPrice=5000&maxPrice=6000');
    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('MISS');
    expect(res.body).toEqual([DELHI_OFFERS[1], DELHI_OFFERS[2]]);
  });

  it('returns 503 when all suppliers fail or Redis is unavailable', async () => {
    const allDown = createTestHarness({
      orchestrator: {
        aggregateHotels: vi
          .fn()
          .mockRejectedValue(
            new ServiceUnavailableError(
              'All hotel suppliers are unavailable',
              'ALL_SUPPLIERS_UNAVAILABLE',
            ),
          ),
      },
    });
    const res = await request(allDown.app).get('/api/hotels?city=delhi');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('ALL_SUPPLIERS_UNAVAILABLE');

    const redisErr = createTestHarness({
      cache: {
        filterByPrice: vi.fn().mockRejectedValue(new Error('Command timed out')),
      },
    });
    const resRedis = await request(redisErr.app).get('/api/hotels?city=delhi&minPrice=5000');
    expect(resRedis.status).toBe(503);
    expect(resRedis.body.error.code).toBe('REDIS_UNAVAILABLE');
  });

  it('supports single-bound minPrice or maxPrice queries through Redis', async () => {
    const filterByPrice = vi.fn().mockResolvedValue({
      hit: true,
      offers: [DELHI_OFFERS[2]!],
      degradedSuppliers: [],
    });
    const { app } = createTestHarness({ cache: { filterByPrice } });

    const minRes = await request(app).get('/api/hotels?city=delhi&minPrice=5500');
    expect(minRes.status).toBe(200);
    expect(filterByPrice).toHaveBeenCalledWith('delhi', 5500, undefined);

    const maxRes = await request(app).get('/api/hotels?city=delhi&maxPrice=6000');
    expect(maxRes.status).toBe(200);
    expect(filterByPrice).toHaveBeenCalledWith('delhi', undefined, 6000);
  });

  it('enforces per-IP rate limiting and bounds tracked client map capacity', async () => {
    const { app } = createTestHarness({ rateLimit: { windowMs: 60_000, maxRequests: 2 } });

    expect((await request(app).get('/api/hotels?city=delhi')).status).toBe(200);
    expect((await request(app).get('/api/hotels?city=delhi')).status).toBe(200);
    const limited = await request(app).get('/api/hotels?city=delhi');
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMIT_EXCEEDED');

    const { createRateLimiter } = await import('../src/middleware/security.js');
    const bounded = createRateLimiter({
      windowMs: 60_000,
      maxRequests: 1,
      maxTrackedClients: 1,
    });
    const runWithIp = (ip: string) => {
      let status = 200;
      let nextCalled = false;
      bounded(
        { ip, socket: {} } as never,
        {
          setHeader: () => undefined,
          status(code: number) {
            status = code;
            return this;
          },
          json: () => undefined,
        } as never,
        () => {
          nextCalled = true;
        },
      );
      return { status, nextCalled };
    };

    expect(runWithIp('10.0.0.1')).toEqual({ status: 200, nextCalled: true });
    expect(runWithIp('10.0.0.1')).toEqual({ status: 429, nextCalled: false });
    expect(runWithIp('10.0.0.2')).toEqual({ status: 200, nextCalled: true });
    // First IP was evicted by maxTrackedClients=1 cap, so it starts a fresh entry without OOM growth.
    expect(runWithIp('10.0.0.1')).toEqual({ status: 200, nextCalled: true });
  });

  it('returns JSON 404 for unknown routes, 400 for malformed JSON, 413 for oversized body, and 500 for unexpected errors', async () => {
    const { app } = createTestHarness({
      orchestrator: {
        aggregateHotels: vi.fn().mockRejectedValue(new Error('unexpected failure')),
      },
    });

    const notFound = await request(app).get('/unknown-route');
    expect(notFound.status).toBe(404);
    expect(isValidUuidV4(notFound.headers['x-tracing-id'])).toBe(true);
    expect(notFound.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Route not found' } });

    const badJson = await request(app)
      .post('/api/suppliers/supplierA/status')
      .set('Content-Type', 'application/json')
      .send('{invalid-json');
    expect(badJson.status).toBe(400);
    expect(isValidUuidV4(badJson.headers['x-tracing-id'])).toBe(true);
    expect(badJson.body.error.code).toBe('VALIDATION_ERROR');

    const tooLarge = await request(app)
      .post('/api/suppliers/supplierA/status')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ healthy: true, pad: 'a'.repeat(20_000) }));
    expect(tooLarge.status).toBe(413);
    expect(isValidUuidV4(tooLarge.headers['x-tracing-id'])).toBe(true);
    expect(tooLarge.body.error.code).toBe('PAYLOAD_TOO_LARGE');

    const internalErr = await request(app).get('/api/hotels?city=delhi');
    expect(internalErr.status).toBe(500);
    expect(isValidUuidV4(internalErr.headers['x-tracing-id'])).toBe(true);
    expect(internalErr.body).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  });
});

describe('GET /health', () => {
  it('returns 200 ok when Redis, Temporal, worker pollers, and both suppliers are healthy', async () => {
    const { app } = createTestHarness();
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      dependencies: {
        redis: { status: 'up' },
        temporal: { status: 'up' },
        worker: { status: 'up', pollers: 1 },
      },
      suppliers: {
        supplierA: { status: 'up', statusCode: 200 },
        supplierB: { status: 'up', statusCode: 200 },
      },
    });
  });

  it('returns 200 degraded when one supplier is down or zero workers are polling', async () => {
    const supplierDegraded = createTestHarness({
      fetchFn: async (input) => {
        const url = String(input);
        return url.includes('supplier-a')
          ? new Response('down', { status: 503 })
          : new Response('[]', { status: 200 });
      },
    });

    const res = await request(supplierDegraded.app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.suppliers.supplierA.status).toBe('down');
    expect(res.body.suppliers.supplierB.status).toBe('up');

    const workerDown = createTestHarness({
      orchestrator: {
        workerHealthCheck: vi.fn().mockResolvedValue({ temporalUp: true, pollerCount: 0 }),
      },
    });
    const resWorker = await request(workerDown.app).get('/health');
    expect(resWorker.status).toBe(200);
    expect(resWorker.body.status).toBe('degraded');
    expect(resWorker.body.dependencies.worker).toEqual({ status: 'down', pollers: 0 });
  });

  it('returns 503 down when both suppliers fail or core dependencies are unreachable', async () => {
    const bothDown = createTestHarness({
      fetchFn: async () => new Response('down', { status: 503 }),
    });
    const resSuppliers = await request(bothDown.app).get('/health');
    expect(resSuppliers.status).toBe(503);
    expect(resSuppliers.body.status).toBe('down');

    const redisDown = createTestHarness({
      cache: { ping: vi.fn().mockResolvedValue({ ok: false, latencyMs: 5 }) },
    });
    const resRedis = await request(redisDown.app).get('/health');
    expect(resRedis.status).toBe(503);
    expect(resRedis.body.status).toBe('down');
  });
});
