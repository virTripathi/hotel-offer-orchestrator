import { setTimeout as delay } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { logger } from '../observability/logger.js';

export function createRedisClient(redisUrl: string, role: string): Redis {
  const redis = new Redis(redisUrl, {
    connectTimeout: 3000,
    commandTimeout: 1500,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: true,
    retryStrategy: (times) => Math.min(times * 200, 2000),
  });

  redis.on('error', (err) => {
    logger.error(`${role} Redis client error`, { error: err });
  });

  return redis;
}

export async function closeRedisClient(
  redis: Pick<Redis, 'quit' | 'disconnect'>,
  timeoutMs = 1000,
): Promise<void> {
  try {
    await Promise.race([
      redis.quit(),
      delay(timeoutMs).then(() => {
        throw new Error('Redis quit timed out');
      }),
    ]);
  } catch {
    redis.disconnect();
  }
}

export function isRedisUnavailableError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const name = err.name ?? '';
  const msg = err.message ?? '';
  return (
    name === 'MaxRetriesPerRequestError' ||
    msg.includes('Command timed out') ||
    msg.includes('Connection is closed') ||
    msg.includes('Connection is in closing state') ||
    msg.includes("Stream isn't writeable") ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('ECONNRESET') ||
    msg.includes('ENOTFOUND') ||
    msg.includes('EAI_AGAIN') ||
    msg.includes('EHOSTUNREACH') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('READONLY')
  );
}
