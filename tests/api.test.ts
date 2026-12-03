import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { ServiceUnavailableError } from '../src/middleware/errorHandler.js';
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
    ...overrides?.orchestrator,
  };

  const hotelService = new HotelService({ cache, orchestrator });
  const app = createApp({
    supplierState: new MockSupplierState(false, false),
    hotelService,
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
  it('validates city and price range parameters strictly with 400 errors', async () => {
    const { app } = createTestHarness();

    expect((await request(app).get('/api/hotels')).status).toBe(400);
    expect((await request(app).get('/api/hotels?city=%20%20')).status).toBe(400);
    expect((await request(app).get('/api/hotels?city=delhi&minPrice=-1')).status).toBe(400);
    expect((await request(app).get('/api/hotels?city=delhi&minPrice=abc')).status).toBe(400);
    expect((await request(app).get('/api/hotels?city=delhi&maxPrice=')).status).toBe(400);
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

    const res = await request(app).get('/api/hotels?city=Delhi');

    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('BYPASS');
    expect(res.headers['x-degraded-suppliers']).toBe('Supplier A');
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

  it('warms Redis once via Temporal on filtered cache MISS then filters inside Redis', async () => {
    const filterByPrice = vi
      .fn()
      .mockResolvedValueOnce({ hit: false })
      .mockResolvedValueOnce({
        hit: true,
        offers: [DELHI_OFFERS[1]!],
        degradedSuppliers: [],
      });

    const { app, orchestrator } = createTestHarness({ cache: { filterByPrice } });

    const res = await request(app).get('/api/hotels?city=delhi&minPrice=5300&maxPrice=5500');

    expect(res.status).toBe(200);
    expect(res.headers['x-cache']).toBe('MISS');
    expect(res.body).toEqual([DELHI_OFFERS[1]]);
    expect(orchestrator.aggregateHotels).toHaveBeenCalledTimes(1);
    expect(filterByPrice).toHaveBeenCalledTimes(2);
  });

  it('returns 503 when all suppliers fail during Temporal orchestration', async () => {
    const { app } = createTestHarness({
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

    const res = await request(app).get('/api/hotels?city=delhi');

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('ALL_SUPPLIERS_UNAVAILABLE');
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

  it('returns JSON 404 for unknown routes, 400 for malformed JSON, and 500 for unexpected errors', async () => {
    const { app } = createTestHarness({
      orchestrator: {
        aggregateHotels: vi.fn().mockRejectedValue(new Error('unexpected failure')),
      },
    });

    const notFound = await request(app).get('/unknown-route');
    expect(notFound.status).toBe(404);
    expect(notFound.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Route not found' } });

    const badJson = await request(app)
      .post('/api/suppliers/supplierA/status')
      .set('Content-Type', 'application/json')
      .send('{invalid-json');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.code).toBe('VALIDATION_ERROR');

    const internalErr = await request(app).get('/api/hotels?city=delhi');
    expect(internalErr.status).toBe(500);
    expect(internalErr.body).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  });
});

describe('GET /health', () => {
  it('returns 200 ok when Redis, Temporal, and both suppliers are healthy', async () => {
    const { app } = createTestHarness();
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      dependencies: {
        redis: { status: 'up' },
        temporal: { status: 'up' },
      },
      suppliers: {
        supplierA: { status: 'up', statusCode: 200 },
        supplierB: { status: 'up', statusCode: 200 },
      },
    });
  });

  it('returns 200 degraded when one supplier is down', async () => {
    const { app } = createTestHarness({
      fetchFn: async (input) => {
        const url = String(input);
        return url.includes('supplier-a')
          ? new Response('down', { status: 503 })
          : new Response('[]', { status: 200 });
      },
    });

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.suppliers.supplierA.status).toBe('down');
    expect(res.body.suppliers.supplierB.status).toBe('up');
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
