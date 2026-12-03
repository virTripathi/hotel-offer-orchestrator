import { config } from './config.js';
import { logger } from './observability/logger.js';
import { startWorker } from './temporal/worker.js';

logger.configure({ level: config.logLevel, service: 'worker' });

startWorker(config).catch((err) => {
  logger.error('Worker fatal error', { error: err });
  process.exit(1);
});
