import type { NextFunction, Request, Response } from 'express';
import { logger } from '../observability/logger.js';
import {
  generateTraceId,
  isValidUuidV4,
  runWithTraceContext,
  TRACE_HEADER,
  TRACE_RESPONSE_HEADER,
} from '../observability/traceContext.js';

export function tracingMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startNs = process.hrtime.bigint();
  // Always generate a fresh server-side trace ID; never adopt arbitrary client strings.
  const traceId = generateTraceId();
  const inboundTrace = req.get(TRACE_HEADER);
  const parentTraceId = isValidUuidV4(inboundTrace) ? inboundTrace.trim() : undefined;

  res.setHeader(TRACE_RESPONSE_HEADER, traceId);

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    const cacheStatus = res.getHeader('X-Cache');
    logger.info('HTTP request completed', {
      traceId,
      ...(parentTraceId ? { parentTraceId } : {}),
      method: req.method,
      path: req.path,
      statusCode: res.statusCode,
      durationMs: Math.round(durationMs * 100) / 100,
      ...(typeof cacheStatus === 'string' ? { cacheStatus } : {}),
    });
  });

  runWithTraceContext(traceId, next);
}
