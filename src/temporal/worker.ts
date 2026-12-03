import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { NativeConnection, Runtime, Worker } from '@temporalio/worker';
import type { AppConfig } from '../config.js';
import { logger } from '../observability/logger.js';
import { closeRedisClient, createRedisClient } from '../redis/client.js';
import { RedisHotelCache } from '../redis/hotelCache.js';
import { createHotelActivities } from './activities.js';
import { connectWithRetry } from './connect.js';
import { createTracingActivityInterceptor } from './interceptors.js';
import { createTemporalWorkerLogger } from './workerLogger.js';

export function resolveWorkflowRegistration():
  | { workflowBundle: { codePath: string } }
  | { workflowsPath: string; workflowInterceptorModules: string[] } {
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
    workflowInterceptorModules: [
      fileURLToPath(
        new URL(
          isTsRuntime ? './workflowInterceptors.ts' : './workflowInterceptors.js',
          import.meta.url,
        ),
      ),
    ],
  };
}

export async function startWorker(
  cfg: AppConfig,
  healthFilePath = cfg.workerHealthFile,
): Promise<void> {
  logger.configure({ level: cfg.logLevel, service: 'worker' });

  if (!Runtime._instance) {
    Runtime.install({
      logger: createTemporalWorkerLogger(cfg.logLevel),
      telemetryOptions: { logging: { console: { format: 'json' } } },
    });
  }

  const redis = createRedisClient(cfg.redisUrl, 'Worker');
  let connection: NativeConnection | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let shutdownHandler: (() => void) | undefined;

  try {
    const cache = new RedisHotelCache(redis, cfg.redisCacheTtlSeconds);
    connection = await connectWithRetry(
      () => NativeConnection.connect({ address: cfg.temporalAddress }),
      'Temporal NativeConnection',
    );

    const registration = resolveWorkflowRegistration();
    const worker = await Worker.create({
      connection,
      namespace: cfg.temporalNamespace,
      taskQueue: cfg.temporalTaskQueue,
      shutdownGraceTime: '5s',
      ...('workflowBundle' in registration
        ? { workflowBundle: registration.workflowBundle }
        : { workflowsPath: registration.workflowsPath }),
      interceptors: {
        ...('workflowInterceptorModules' in registration
          ? { workflowModules: registration.workflowInterceptorModules }
          : {}),
        activity: [createTracingActivityInterceptor],
      },
      activities: createHotelActivities({
        supplierABaseUrl: cfg.supplierABaseUrl,
        supplierBBaseUrl: cfg.supplierBBaseUrl,
        timeoutMs: cfg.supplierTimeoutMs,
        cache,
      }),
    });

    shutdownHandler = () => {
      if (worker.getState() === 'RUNNING') {
        worker.shutdown();
      }
    };
    process.once('SIGINT', shutdownHandler);
    process.once('SIGTERM', shutdownHandler);

    if (healthFilePath) {
      const touchHeartbeat = () => {
        if (worker.getState() === 'RUNNING') {
          void writeFile(healthFilePath, String(Date.now()), 'utf8').catch(() => undefined);
        }
      };
      touchHeartbeat();
      heartbeatTimer = setInterval(touchHeartbeat, 4000);
      heartbeatTimer.unref();
    }

    logger.info('Temporal worker started', {
      taskQueue: cfg.temporalTaskQueue,
      namespace: cfg.temporalNamespace,
    });

    await worker.run();
  } finally {
    if (shutdownHandler) {
      process.off('SIGINT', shutdownHandler);
      process.off('SIGTERM', shutdownHandler);
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
    if (healthFilePath) {
      await rm(healthFilePath, { force: true }).catch(() => undefined);
    }
    await connection?.close().catch(() => undefined);
    await closeRedisClient(redis);
  }
}
