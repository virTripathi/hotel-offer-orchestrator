import { Router } from 'express';
import { asyncHandler } from '../middleware/errorHandler.js';
import type { RedisHotelCache } from '../redis/hotelCache.js';
import type { TemporalOfferClient } from '../temporal/client.js';

export interface HealthDependencies {
  cache: RedisHotelCache;
  orchestrator: TemporalOfferClient;
  supplierABaseUrl: string;
  supplierBBaseUrl: string;
  fetchFn?: typeof fetch;
}

interface SupplierProbeResult {
  status: 'up' | 'down';
  statusCode?: number;
  latencyMs: number;
}

async function probeSupplier(url: string, fetchImpl: typeof fetch): Promise<SupplierProbeResult> {
  const start = Date.now();
  try {
    const res = await fetchImpl(`${url}/hotels`, { signal: AbortSignal.timeout(1500) });
    return {
      status: res.ok ? 'up' : 'down',
      statusCode: res.status,
      latencyMs: Date.now() - start,
    };
  } catch {
    return { status: 'down', latencyMs: Date.now() - start };
  }
}

export function createHealthRouter(deps: HealthDependencies): Router {
  const router = Router();
  const fetchImpl = deps.fetchFn ?? fetch;

  router.get(
    '/health',
    asyncHandler(async (_req, res) => {
      const [redisPing, temporalOk, supplierA, supplierB] = await Promise.all([
        deps.cache.ping(),
        deps.orchestrator.healthCheck(),
        probeSupplier(deps.supplierABaseUrl, fetchImpl),
        probeSupplier(deps.supplierBBaseUrl, fetchImpl),
      ]);

      const coreDown = !redisPing.ok || !temporalOk;
      const bothSuppliersDown = supplierA.status === 'down' && supplierB.status === 'down';
      const anySupplierDown = supplierA.status === 'down' || supplierB.status === 'down';

      const overallStatus = coreDown || bothSuppliersDown ? 'down' : anySupplierDown ? 'degraded' : 'ok';
      const httpStatus = overallStatus === 'down' ? 503 : 200;

      res.status(httpStatus).json({
        status: overallStatus,
        dependencies: {
          redis: { status: redisPing.ok ? 'up' : 'down', latencyMs: redisPing.latencyMs },
          temporal: { status: temporalOk ? 'up' : 'down' },
        },
        suppliers: { supplierA, supplierB },
      });
    }),
  );

  return router;
}
