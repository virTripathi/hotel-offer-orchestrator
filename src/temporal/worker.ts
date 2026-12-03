import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import { Redis } from 'ioredis';
import type { AppConfig } from '../config.js';
import { RedisHotelCache } from '../redis/hotelCache.js';
import { createHotelActivities } from './activities.js';
import { connectWithRetry } from './connect.js';

function resolveWorkflowRegistration():
  | { workflowBundle: { codePath: string } }
  | { workflowsPath: string } {
  const isTsRuntime = import.meta.url.endsWith('.ts');
  if (!isTsRuntime) {
    const bundlePath = fileURLToPath(new URL('./workflow-bundle.js', import.meta.url));
    if (existsSync(bundlePath)) {
      return { workflowBundle: { codePath: bundlePath } };
    }
  }
  return {
    workflowsPath: fileURLToPath(
      new URL(isTsRuntime ? './workflows.ts' : './workflows.js', import.meta.url),
    ),
  };
}

export async function startWorker(cfg: AppConfig): Promise<void> {
  const redis = new Redis(cfg.redisUrl);
  redis.on('error', (err) => {
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Worker Redis client error',
        error: err.message,
      }),
    );
  });

  const cache = new RedisHotelCache(redis, cfg.redisCacheTtlSeconds);
  const connection = await connectWithRetry(
    () => NativeConnection.connect({ address: cfg.temporalAddress }),
    'Temporal NativeConnection',
  );

  const worker = await Worker.create({
    connection,
    namespace: cfg.temporalNamespace,
    taskQueue: cfg.temporalTaskQueue,
    ...resolveWorkflowRegistration(),
    activities: createHotelActivities({
      supplierABaseUrl: cfg.supplierABaseUrl,
      supplierBBaseUrl: cfg.supplierBBaseUrl,
      timeoutMs: cfg.supplierTimeoutMs,
      cache,
    }),
  });

  const shutdown = () => {
    worker.shutdown();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  console.info(
    JSON.stringify({
      level: 'info',
      message: 'Temporal worker started',
      taskQueue: cfg.temporalTaskQueue,
      namespace: cfg.temporalNamespace,
    }),
  );

  try {
    await worker.run();
  } finally {
    await connection.close();
    await redis.quit().catch(() => redis.disconnect());
  }
}
