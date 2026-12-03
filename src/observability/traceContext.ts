import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export const TRACE_HEADER = 'x-tracing-id';
export const TRACE_RESPONSE_HEADER = 'X-Tracing-Id';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const traceStorage = new AsyncLocalStorage<{ traceId: string }>();

export function generateTraceId(): string {
  return randomUUID();
}

export function isValidUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_RE.test(value.trim());
}

export function runWithTraceContext<T>(traceId: string, fn: () => T): T {
  return traceStorage.run({ traceId }, fn);
}

export function getTraceId(): string | undefined {
  return traceStorage.getStore()?.traceId;
}
