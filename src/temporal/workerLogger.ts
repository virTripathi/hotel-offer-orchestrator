import { DefaultLogger, type LogEntry, type LogLevel as TemporalLogLevel } from '@temporalio/worker';
import { logger, type LogLevel } from '../observability/logger.js';

const TEMPORAL_LEVEL_MAP: Record<TemporalLogLevel, LogLevel> = {
  TRACE: 'debug',
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
};

const TO_TEMPORAL_LEVEL: Record<LogLevel, TemporalLogLevel> = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
};

export function createTemporalWorkerLogger(level: LogLevel): DefaultLogger {
  return new DefaultLogger(TO_TEMPORAL_LEVEL[level], (entry: LogEntry) => {
    const mappedLevel = TEMPORAL_LEVEL_MAP[entry.level] ?? 'info';
    const ms = Number(entry.timestampNanos / 1_000_000n);
    const iso = Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
    const meta = entry.meta ? ({ ...entry.meta } as Record<string, unknown>) : undefined;
    logger.emit(mappedLevel, entry.message, meta, iso);
  });
}
