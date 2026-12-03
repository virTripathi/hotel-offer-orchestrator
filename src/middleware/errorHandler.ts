import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from '../observability/logger.js';
import { isRedisUnavailableError } from '../redis/client.js';

export class AppError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(message, 'VALIDATION_ERROR', 400);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Unauthorized') {
    super(message, 'UNAUTHORIZED', 401);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message: string, code = 'SERVICE_UNAVAILABLE') {
    super(message, code, 503);
  }
}

export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void handler(req, res, next).catch(next);
  };
}

function hasHttpStatus(err: unknown, statusCode: number): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (('status' in err && err.status === statusCode) ||
      ('statusCode' in err && err.statusCode === statusCode))
  );
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({ error: { code: err.code, message: err.message } });
    return;
  }
  if (err instanceof ZodError) {
    const message = err.issues.map((i) => i.message).join('; ');
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message } });
    return;
  }
  if (err instanceof SyntaxError && hasHttpStatus(err, 400)) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid JSON request body' } });
    return;
  }
  if (hasHttpStatus(err, 413)) {
    res
      .status(413)
      .json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds size limit' } });
    return;
  }
  if (isRedisUnavailableError(err)) {
    logger.warn('Redis unavailable while handling request', { error: err });
    res
      .status(503)
      .json({ error: { code: 'REDIS_UNAVAILABLE', message: 'Redis cache service is unavailable' } });
    return;
  }
  logger.error('Unhandled request error', { error: err });
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
};
