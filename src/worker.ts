import { config } from './config.js';
import { startWorker } from './temporal/worker.js';

startWorker(config).catch((err) => {
  console.error(
    JSON.stringify({
      level: 'error',
      message: 'Worker fatal error',
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
});
