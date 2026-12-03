import { redactLogData, redactString } from './redaction.js';
import { getTraceId } from './traceContext.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

class CentralizedLogger {
  private minLevel: LogLevel = 'info';
  private service = 'hotel-offer-orchestrator';

  configure(options: { level?: LogLevel; service?: string }): void {
    if (options.level) {
      this.minLevel = options.level;
    }
    if (options.service) {
      this.service = options.service;
    }
  }

  private shouldLog(level: LogLevel): boolean {
    return LEVEL_RANK[level] >= LEVEL_RANK[this.minLevel];
  }

  emit(
    level: LogLevel,
    message: string,
    fields?: Record<string, unknown>,
    timestamp?: string,
  ): void {
    if (!this.shouldLog(level)) {
      return;
    }

    const sanitizedFields = fields
      ? (redactLogData(fields) as Record<string, unknown>)
      : undefined;
    const contextTraceId = getTraceId();
    const traceId =
      typeof sanitizedFields?.['traceId'] === 'string'
        ? sanitizedFields['traceId']
        : contextTraceId;

    const payload: Record<string, unknown> = {
      ...(sanitizedFields ?? {}),
      timestamp: timestamp ?? new Date().toISOString(),
      level,
      service: this.service,
      ...(traceId ? { traceId } : {}),
      message: redactString(message),
    };

    const line = JSON.stringify(payload);
    if (level === 'warn' || level === 'error') {
      console.error(line);
    } else {
      console.info(line);
    }
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.emit('debug', message, fields);
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.emit('info', message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.emit('warn', message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.emit('error', message, fields);
  }
}

export const logger = new CentralizedLogger();
