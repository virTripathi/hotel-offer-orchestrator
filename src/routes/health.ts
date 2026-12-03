import { Router } from 'express';
import { asyncHandler } from '../middleware/errorHandler.js';
import { getTraceId, TRACE_HEADER } from '../observability/traceContext.js';
import type { RedisHotelCache } from '../redis/hotelCache.js';
import type { TemporalOfferClient, TemporalHealthStatus } from '../temporal/client.js';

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
  const traceId = getTraceId();
  try {
    const res = await fetchImpl(`${url}/hotels`, {
      signal: AbortSignal.timeout(1500),
      ...(traceId ? { headers: { [TRACE_HEADER]: traceId } } : {}),
    });
    await res.body?.cancel().catch(() => undefined);
    return {
      status: res.ok ? 'up' : 'down',
      statusCode: res.status,
      latencyMs: Date.now() - start,
    };
  } catch {
    return { status: 'down', latencyMs: Date.now() - start };
  }
}

async function checkTemporal(orchestrator: TemporalOfferClient): Promise<TemporalHealthStatus> {
  if (orchestrator.workerHealthCheck) {
    return orchestrator.workerHealthCheck();
  }
  const ok = await orchestrator.healthCheck();
  return { temporalUp: ok, pollerCount: null };
}

export function createHealthRouter(deps: HealthDependencies): Router {
  const router = Router();
  const fetchImpl = deps.fetchFn ?? fetch;

  router.get(
    '/health',
    asyncHandler(async (_req, res) => {
      const [redisPing, temporalHealth, supplierA, supplierB] = await Promise.all([
        deps.cache.ping(),
        checkTemporal(deps.orchestrator),
        probeSupplier(deps.supplierABaseUrl, fetchImpl),
        probeSupplier(deps.supplierBBaseUrl, fetchImpl),
      ]);

      const coreDown = !redisPing.ok || !temporalHealth.temporalUp;
      const bothSuppliersDown = supplierA.status === 'down' && supplierB.status === 'down';
      const anySupplierDown = supplierA.status === 'down' || supplierB.status === 'down';
      const workerDown = temporalHealth.pollerCount === 0;

      const overallStatus =
        coreDown || bothSuppliersDown ? 'down' : anySupplierDown || workerDown ? 'degraded' : 'ok';
      const httpStatus = overallStatus === 'down' ? 503 : 200;

      res.status(httpStatus).json({
        status: overallStatus,
        dependencies: {
          redis: { status: redisPing.ok ? 'up' : 'down', latencyMs: redisPing.latencyMs },
          temporal: { status: temporalHealth.temporalUp ? 'up' : 'down' },
          ...(temporalHealth.pollerCount !== null
            ? {
                worker: {
                  status: temporalHealth.pollerCount > 0 ? 'up' : 'down',
                  pollers: temporalHealth.pollerCount,
                },
              }
            : {}),
        },
        suppliers: { supplierA, supplierB },
      });
    }),
  );

  return router;
}
