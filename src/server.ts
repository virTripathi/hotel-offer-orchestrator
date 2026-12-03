import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from './app.js';
import { config } from './config.js';
import { logger } from './observability/logger.js';
import { closeRedisClient, createRedisClient } from './redis/client.js';
import { RedisHotelCache } from './redis/hotelCache.js';
import { HotelService } from './services/hotelService.js';
import { MockSupplierState } from './suppliers/mockRouter.js';
import { createTemporalOfferClient } from './temporal/client.js';

async function main(): Promise<void> {
  logger.configure({ level: config.logLevel, service: 'api' });

  const redis = createRedisClient(config.redisUrl, 'API');
  const cache = new RedisHotelCache(redis, config.redisCacheTtlSeconds);
  const orchestrator = await createTemporalOfferClient(config);

  const app = createApp({
    supplierState: new MockSupplierState(config.supplierADown, config.supplierBDown),
    hotelService: new HotelService({ cache, orchestrator }),
    healthDeps: {
      cache,
      orchestrator,
      supplierABaseUrl: config.supplierABaseUrl,
      supplierBBaseUrl: config.supplierBBaseUrl,
    },
    supplierRouterOptions: {
      enableControl: config.enableSupplierControl,
      ...(config.supplierControlToken !== undefined
        ? { controlToken: config.supplierControlToken }
        : {}),
    },
    rateLimit: {
      windowMs: config.rateLimitWindowMs,
      maxRequests: config.rateLimitMaxRequests,
    },
  });

  const server = app.listen(config.port, () => {
    logger.info('API server listening', { port: config.port });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;

    await Promise.race([
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
      delay(5000),
    ]);

    try {
      await orchestrator.close?.();
    } finally {
      await closeRedisClient(redis);
      process.exit(0);
    }
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  logger.error('API server fatal error', { error: err });
  process.exit(1);
});
