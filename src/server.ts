import { Redis } from 'ioredis';
import { createApp } from './app.js';
import { config } from './config.js';
import { RedisHotelCache } from './redis/hotelCache.js';
import { HotelService } from './services/hotelService.js';
import { MockSupplierState } from './suppliers/mockRouter.js';
import { createTemporalOfferClient } from './temporal/client.js';

async function main(): Promise<void> {
  const redis = new Redis(config.redisUrl);
  redis.on('error', (err) => {
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'API Redis client error',
        error: err.message,
      }),
    );
  });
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
  });

  const server = app.listen(config.port, () => {
    console.info(JSON.stringify({ level: 'info', message: 'API server listening', port: config.port }));
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close();
    try {
      await orchestrator.close?.();
    } finally {
      await redis.quit().catch(() => redis.disconnect());
      process.exit(0);
    }
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      level: 'error',
      message: 'API server fatal error',
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
});
