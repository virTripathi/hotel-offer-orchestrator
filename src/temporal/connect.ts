import { setTimeout as delay } from 'node:timers/promises';
import { logger } from '../observability/logger.js';

export async function connectWithRetry<T>(
  connectFn: () => Promise<T>,
  label: string,
  maxAttempts = 10,
  initialWaitMs = 500,
): Promise<T> {
  let waitMs = initialWaitMs;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await connectFn();
    } catch (err) {
      if (attempt === maxAttempts) {
        throw err;
      }
      logger.warn(`Retrying ${label}`, { attempt, error: err });
      await delay(waitMs);
      waitMs = Math.min(waitMs * 2, 5000);
    }
  }
  throw new Error(`Exhausted retries for ${label}`);
}
