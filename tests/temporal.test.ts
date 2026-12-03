import { fileURLToPath } from 'node:url';
import { ApplicationFailure, Client, ServiceError, WorkflowFailedError } from '@temporalio/client';
import { MockActivityEnvironment, TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ServiceUnavailableError } from '../src/middleware/errorHandler.js';
import { generateTraceId, runWithTraceContext } from '../src/observability/traceContext.js';
import type { RedisHotelCache } from '../src/redis/hotelCache.js';
import { createHotelActivities } from '../src/temporal/activities.js';
import { createTemporalOfferClientFromClient } from '../src/temporal/client.js';
import { connectWithRetry } from '../src/temporal/connect.js';
import {
  createTracingActivityInterceptor,
  createTracingClientInterceptors,
} from '../src/temporal/interceptors.js';
import { resolveWorkflowRegistration } from '../src/temporal/worker.js';
import { aggregateHotelsWorkflow } from '../src/temporal/workflows.js';
import type { HotelOffer, SupplierHotel, SupplierName } from '../src/types.js';

const workflowsPath = fileURLToPath(new URL('../src/temporal/workflows.ts', import.meta.url));
const workflowInterceptorModules = [
  fileURLToPath(new URL('../src/temporal/workflowInterceptors.ts', import.meta.url)),
];

function makeCacheStub() {
  return {
    saveCityOffers: vi.fn<RedisHotelCache['saveCityOffers']>().mockResolvedValue(undefined),
  } as unknown as RedisHotelCache;
}

describe('Temporal Activities (MockActivityEnvironment)', () => {
  it('fetches and filters hotels by city on HTTP 200', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          { hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 },
          { hotelId: 'a6', name: 'Trident', price: 6800, city: 'mumbai', commissionPct: 11 },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const activities = createHotelActivities({
      supplierABaseUrl: 'http://supplier-a',
      supplierBBaseUrl: 'http://supplier-b',
      timeoutMs: 1000,
      cache: makeCacheStub(),
      fetchFn: mockFetch,
    });

    const env = new MockActivityEnvironment();
    const res = await env.run(activities.fetchSupplierHotels, {
      supplier: 'Supplier A',
      city: 'Delhi',
    });

    expect(res).toEqual([
      { hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 },
    ]);
  });

  it('classifies HTTP 503/429/network as retryable and 400/malformed/bad-schema as non-retryable', async () => {
    const cache = makeCacheStub();
    const makeActs = (fetchFn: typeof fetch) =>
      createHotelActivities({
        supplierABaseUrl: 'http://supplier-a',
        supplierBBaseUrl: 'http://supplier-b',
        timeoutMs: 1000,
        cache,
        fetchFn,
      });

    const env = new MockActivityEnvironment();

    await expect(
      env.run(makeActs(async () => new Response('down', { status: 503 })).fetchSupplierHotels, {
        supplier: 'Supplier A',
        city: 'delhi',
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ApplicationFailure && !err.nonRetryable);

    await expect(
      env.run(makeActs(async () => new Response('rate limit', { status: 429 })).fetchSupplierHotels, {
        supplier: 'Supplier A',
        city: 'delhi',
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ApplicationFailure && !err.nonRetryable);

    await expect(
      env.run(
        makeActs(async () => new Response(JSON.stringify([{ invalid: true }]), { status: 200 }))
          .fetchSupplierHotels,
        { supplier: 'Supplier B', city: 'delhi' },
      ),
    ).rejects.toSatisfy((err: unknown) => err instanceof ApplicationFailure && err.nonRetryable);

    await expect(
      env.run(
        makeActs(async () => {
          throw new Error('ECONNREFUSED');
        }).fetchSupplierHotels,
        { supplier: 'Supplier A', city: 'delhi' },
      ),
    ).rejects.toSatisfy((err: unknown) => err instanceof ApplicationFailure && !err.nonRetryable);

    await expect(
      env.run(makeActs(async () => new Response('bad request', { status: 400 })).fetchSupplierHotels, {
        supplier: 'Supplier A',
        city: 'delhi',
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ApplicationFailure && err.nonRetryable);

    await expect(
      env.run(
        makeActs(async () => new Response('{not-json', { status: 200 })).fetchSupplierHotels,
        { supplier: 'Supplier A', city: 'delhi' },
      ),
    ).rejects.toSatisfy((err: unknown) => err instanceof ApplicationFailure && err.nonRetryable);
  });

  it('connectWithRetry retries transient errors and throws on exhaustion', async () => {
    let calls = 0;
    const result = await connectWithRetry(
      async () => {
        calls += 1;
        if (calls < 2) throw new Error('booting');
        return 'connected';
      },
      'test-conn',
      3,
      5,
    );
    expect(result).toBe('connected');
    expect(calls).toBe(2);

    await expect(
      connectWithRetry(
        async () => {
          throw new Error('offline');
        },
        'test-conn',
        2,
        5,
      ),
    ).rejects.toThrow('offline');
  });

  it('persists offers via saveHotelsToCache activity', async () => {
    const cache = makeCacheStub();
    const activities = createHotelActivities({
      supplierABaseUrl: 'http://supplier-a',
      supplierBBaseUrl: 'http://supplier-b',
      timeoutMs: 1000,
      cache,
    });

    const env = new MockActivityEnvironment();
    const offers: HotelOffer[] = [
      { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
    ];
    await env.run(activities.saveHotelsToCache, {
      city: 'delhi',
      offers,
      degradedSuppliers: [],
    });

    expect(cache.saveCityOffers).toHaveBeenCalledWith('delhi', offers, []);

    const failingCache = {
      saveCityOffers: vi.fn<RedisHotelCache['saveCityOffers']>().mockRejectedValue(new Error('READONLY')),
    } as unknown as RedisHotelCache;
    const failingActivities = createHotelActivities({
      supplierABaseUrl: 'http://supplier-a',
      supplierBBaseUrl: 'http://supplier-b',
      timeoutMs: 1000,
      cache: failingCache,
    });
    await expect(
      env.run(failingActivities.saveHotelsToCache, {
        city: 'delhi',
        offers,
        degradedSuppliers: [],
      }),
    ).rejects.toThrow('READONLY');
  });

  it('maps Temporal client workflow, service, and workerHealthCheck failures cleanly', async () => {
    const closeFn = vi.fn().mockResolvedValue(undefined);
    const execute = vi.fn();
    const getSystemInfo = vi.fn();
    const describeTaskQueue = vi.fn();

    const offerClient = createTemporalOfferClientFromClient(
      {
        workflow: { execute } as never,
        workflowService: { getSystemInfo, describeTaskQueue } as never,
      },
      { temporalTaskQueue: 'hotel-offers', temporalNamespace: 'default' },
      closeFn,
    );

    execute.mockRejectedValueOnce(
      new WorkflowFailedError(
        'workflow failed',
        ApplicationFailure.nonRetryable(
          'All hotel suppliers are unavailable',
          'AllSuppliersUnavailableError',
        ),
        0,
      ),
    );
    await expect(offerClient.aggregateHotels('delhi')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ServiceUnavailableError && err.code === 'ALL_SUPPLIERS_UNAVAILABLE',
    );

    execute.mockRejectedValueOnce(
      new WorkflowFailedError('workflow failed', new Error('redis down'), 0),
    );
    await expect(offerClient.aggregateHotels('delhi')).rejects.toSatisfy(
      (err: unknown) => err instanceof ServiceUnavailableError && err.code === 'WORKFLOW_FAILED',
    );

    execute.mockRejectedValueOnce(new ServiceError('gRPC unavailable'));
    await expect(offerClient.aggregateHotels('delhi')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ServiceUnavailableError && err.code === 'TEMPORAL_UNAVAILABLE',
    );

    getSystemInfo.mockResolvedValueOnce({});
    describeTaskQueue.mockResolvedValueOnce({ pollers: [{ identity: 'worker-1' }] });
    expect(await offerClient.workerHealthCheck?.()).toEqual({ temporalUp: true, pollerCount: 1 });

    getSystemInfo.mockResolvedValueOnce({});
    describeTaskQueue.mockResolvedValueOnce({ pollers: [] });
    expect(await offerClient.workerHealthCheck?.()).toEqual({ temporalUp: true, pollerCount: 0 });

    getSystemInfo.mockRejectedValueOnce(new Error('offline'));
    expect(await offerClient.healthCheck()).toBe(false);

    await offerClient.close?.();
    expect(closeFn).toHaveBeenCalledTimes(1);
  });

  it('resolves workflow registration path and interceptor module cleanly', () => {
    const reg = resolveWorkflowRegistration();
    expect(
      'workflowsPath' in reg &&
        reg.workflowsPath.endsWith('workflows.ts') &&
        reg.workflowInterceptorModules.some((m) => m.endsWith('workflowInterceptors.ts')),
    ).toBe(true);
  });
});

describe('Temporal Workflow Orchestration (TestWorkflowEnvironment)', () => {
  let testEnv: TestWorkflowEnvironment;

  beforeAll(async () => {
    testEnv = await TestWorkflowEnvironment.createLocal({
      server: { startupTimeout: '30s' },
    });
  }, 60_000);

  afterAll(async () => {
    await testEnv?.teardown();
  });

  it('calls both suppliers in parallel, deduplicates offers, saves to Redis, and replays deterministically', async () => {
    const saveHotelsToCache = vi.fn().mockResolvedValue(undefined);
    const supplierAData: SupplierHotel[] = [
      { hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 },
      { hotelId: 'a2', name: 'Radison', price: 5900, city: 'delhi', commissionPct: 13 },
      { hotelId: 'a4', name: 'Oberoi', price: 7000, city: 'delhi', commissionPct: 12 },
    ];
    const supplierBData: SupplierHotel[] = [
      { hotelId: 'b1', name: 'Holtin', price: 5340, city: 'delhi', commissionPct: 20 },
      { hotelId: 'b2', name: 'Radison', price: 6200, city: 'delhi', commissionPct: 11 },
      { hotelId: 'b4', name: 'Oberoi', price: 7000, city: 'delhi', commissionPct: 18 },
    ];

    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'test-happy',
      workflowsPath,
      maxCachedWorkflows: 0,
      activities: {
        fetchSupplierHotels: async ({ supplier }: { supplier: SupplierName }) =>
          supplier === 'Supplier A' ? supplierAData : supplierBData,
        saveHotelsToCache,
      },
    });

    const result = await worker.runUntil(() =>
      testEnv.client.workflow.execute(aggregateHotelsWorkflow, {
        taskQueue: 'test-happy',
        workflowId: 'wf-happy-1',
        args: [{ city: 'Delhi' }],
      }),
    );

    expect(result).toEqual({
      city: 'delhi',
      degradedSuppliers: [],
      offers: [
        { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
        { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
        { name: 'Oberoi', price: 7000, supplier: 'Supplier B', commissionPct: 18 },
      ],
    });
    expect(saveHotelsToCache).toHaveBeenCalledTimes(1);
    expect(saveHotelsToCache).toHaveBeenCalledWith({
      city: 'delhi',
      offers: result.offers,
      degradedSuppliers: [],
    });

    const seenTraceHeaders: Array<string | null> = [];
    const tracedClient = new Client({
      connection: testEnv.connection,
      namespace: testEnv.namespace ?? 'default',
      interceptors: createTracingClientInterceptors(),
    });
    const tracedActivities = createHotelActivities({
      supplierABaseUrl: 'http://supplier-a',
      supplierBBaseUrl: 'http://supplier-b',
      timeoutMs: 1000,
      cache: {
        saveCityOffers: vi.fn().mockResolvedValue(undefined),
      } as unknown as RedisHotelCache,
      fetchFn: async (input, init) => {
        const headerVal = new Headers(init?.headers).get('x-tracing-id');
        seenTraceHeaders.push(headerVal);
        const url = String(input);
        const hotels = url.includes('supplier-a') ? supplierAData : supplierBData;
        return new Response(JSON.stringify(hotels), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const tracedWorker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'test-traced-happy',
      workflowsPath,
      maxCachedWorkflows: 0,
      interceptors: {
        workflowModules: workflowInterceptorModules,
        activity: [createTracingActivityInterceptor],
      },
      activities: tracedActivities,
    });

    const traceId = generateTraceId();
    const tracedResult = await tracedWorker.runUntil(() =>
      runWithTraceContext(traceId, () =>
        tracedClient.workflow.execute(aggregateHotelsWorkflow, {
          taskQueue: 'test-traced-happy',
          workflowId: 'wf-traced-1',
          args: [{ city: 'Delhi' }],
        }),
      ),
    );
    expect(tracedResult.offers).toHaveLength(3);
    expect(seenTraceHeaders).toEqual([traceId, traceId]);

    const history = await testEnv.client.workflow.getHandle('wf-happy-1').fetchHistory();
    await expect(Worker.runReplayHistory({ workflowsPath }, history)).resolves.toBeUndefined();

    const tracedHistory = await tracedClient.workflow.getHandle('wf-traced-1').fetchHistory();
    await expect(
      Worker.runReplayHistory({ workflowsPath, workflowInterceptorModules }, tracedHistory),
    ).resolves.toBeUndefined();
  }, 30_000);

  it('degrades gracefully when one supplier fails and persists surviving offers', async () => {
    const saveHotelsToCache = vi.fn().mockResolvedValue(undefined);
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'test-degraded',
      workflowsPath,
      maxCachedWorkflows: 0,
      activities: {
        fetchSupplierHotels: async ({ supplier }: { supplier: SupplierName }) => {
          if (supplier === 'Supplier A') {
            throw ApplicationFailure.nonRetryable('Supplier A down', 'ValidationError');
          }
          return [
            { hotelId: 'b1', name: 'Holtin', price: 5340, city: 'delhi', commissionPct: 20 },
          ];
        },
        saveHotelsToCache,
      },
    });

    const result = await worker.runUntil(() =>
      testEnv.client.workflow.execute(aggregateHotelsWorkflow, {
        taskQueue: 'test-degraded',
        workflowId: 'wf-degraded-1',
        args: [{ city: 'delhi' }],
      }),
    );

    expect(result).toEqual({
      city: 'delhi',
      degradedSuppliers: ['Supplier A'],
      offers: [{ name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 }],
    });
    expect(saveHotelsToCache).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('returns live aggregated offers even when saveHotelsToCache fails (Redis outage)', async () => {
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'test-redis-down',
      workflowsPath,
      maxCachedWorkflows: 0,
      activities: {
        fetchSupplierHotels: async ({ supplier }: { supplier: SupplierName }) =>
          supplier === 'Supplier A'
            ? [{ hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 }]
            : [{ hotelId: 'b1', name: 'Holtin', price: 5340, city: 'delhi', commissionPct: 20 }],
        saveHotelsToCache: async () => {
          throw ApplicationFailure.nonRetryable('Redis unreachable', 'RedisDown');
        },
      },
    });

    const result = await worker.runUntil(() =>
      testEnv.client.workflow.execute(aggregateHotelsWorkflow, {
        taskQueue: 'test-redis-down',
        workflowId: 'wf-redis-down-1',
        args: [{ city: 'delhi' }],
      }),
    );

    expect(result).toEqual({
      city: 'delhi',
      degradedSuppliers: [],
      offers: [{ name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 }],
    });
  }, 30_000);

  it('fails with AllSuppliersUnavailableError when both suppliers fail without overwriting cache', async () => {
    const saveHotelsToCache = vi.fn().mockResolvedValue(undefined);
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'test-all-down',
      workflowsPath,
      maxCachedWorkflows: 0,
      activities: {
        fetchSupplierHotels: async ({ supplier }: { supplier: SupplierName }) => {
          throw ApplicationFailure.nonRetryable(`${supplier} down`, 'ValidationError');
        },
        saveHotelsToCache,
      },
    });

    await worker.runUntil(async () => {
      await expect(
        testEnv.client.workflow.execute(aggregateHotelsWorkflow, {
          taskQueue: 'test-all-down',
          workflowId: 'wf-all-down-1',
          args: [{ city: 'delhi' }],
        }),
      ).rejects.toThrow(WorkflowFailedError);
    });

    expect(saveHotelsToCache).not.toHaveBeenCalled();
  }, 30_000);

  it('caches empty result cleanly when city has no listings', async () => {
    const saveHotelsToCache = vi.fn().mockResolvedValue(undefined);
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: 'test-empty',
      workflowsPath,
      maxCachedWorkflows: 0,
      activities: {
        fetchSupplierHotels: async () => [],
        saveHotelsToCache,
      },
    });

    const result = await worker.runUntil(() =>
      testEnv.client.workflow.execute(aggregateHotelsWorkflow, {
        taskQueue: 'test-empty',
        workflowId: 'wf-empty-1',
        args: [{ city: 'atlantis' }],
      }),
    );

    expect(result).toEqual({ city: 'atlantis', degradedSuppliers: [], offers: [] });
    expect(saveHotelsToCache).toHaveBeenCalledWith({
      city: 'atlantis',
      offers: [],
      degradedSuppliers: [],
    });
  }, 30_000);
});
