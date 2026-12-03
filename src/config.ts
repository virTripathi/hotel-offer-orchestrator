import { z } from 'zod';

const intFromEnv = (fallback: number, min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .default(fallback);

const boolFromEnv = (fallback: boolean) =>
  z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(fallback);

const httpUrlSchema = (fallback: string) =>
  z
    .string()
    .trim()
    .url()
    .refine((u) => /^https?:\/\/.+/i.test(u), 'Supplier URL must use http:// or https://')
    .transform((u) => u.replace(/\/+$/, ''))
    .default(fallback);

const envSchema = z.object({
  NODE_ENV: z.string().trim().optional(),
  PORT: intFromEnv(3000, 1, 65535),
  REDIS_URL: z
    .string()
    .trim()
    .min(1)
    .refine((u) => /^rediss?:\/\/.+/.test(u), 'REDIS_URL must be a redis:// or rediss:// URI')
    .default('redis://localhost:6379'),
  REDIS_CACHE_TTL_SECONDS: intFromEnv(300, 1, 86400),
  TEMPORAL_ADDRESS: z.string().trim().min(1).default('localhost:7233'),
  TEMPORAL_NAMESPACE: z.string().trim().min(1).default('default'),
  TEMPORAL_TASK_QUEUE: z.string().trim().min(1).default('hotel-offers'),
  SUPPLIER_A_BASE_URL: httpUrlSchema('http://localhost:3000/supplierA'),
  SUPPLIER_B_BASE_URL: httpUrlSchema('http://localhost:3000/supplierB'),
  SUPPLIER_A_DOWN: boolFromEnv(false),
  SUPPLIER_B_DOWN: boolFromEnv(false),
  SUPPLIER_TIMEOUT_MS: intFromEnv(2000, 100, 5000),
  ENABLE_SUPPLIER_CONTROL: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  SUPPLIER_CONTROL_TOKEN: z.string().trim().min(1).optional(),
  RATE_LIMIT_WINDOW_MS: intFromEnv(60_000, 1000, 3_600_000),
  RATE_LIMIT_MAX_REQUESTS: intFromEnv(120, 0, 100_000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  WORKER_HEALTH_FILE: z.string().trim().min(1).optional(),
});

export interface AppConfig {
  port: number;
  redisUrl: string;
  redisCacheTtlSeconds: number;
  temporalAddress: string;
  temporalNamespace: string;
  temporalTaskQueue: string;
  supplierABaseUrl: string;
  supplierBBaseUrl: string;
  supplierADown: boolean;
  supplierBDown: boolean;
  supplierTimeoutMs: number;
  enableSupplierControl: boolean;
  supplierControlToken?: string;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  workerHealthFile?: string;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.parse(env);
  const enableSupplierControl =
    parsed.ENABLE_SUPPLIER_CONTROL ?? parsed.NODE_ENV !== 'production';

  return {
    port: parsed.PORT,
    redisUrl: parsed.REDIS_URL,
    redisCacheTtlSeconds: parsed.REDIS_CACHE_TTL_SECONDS,
    temporalAddress: parsed.TEMPORAL_ADDRESS,
    temporalNamespace: parsed.TEMPORAL_NAMESPACE,
    temporalTaskQueue: parsed.TEMPORAL_TASK_QUEUE,
    supplierABaseUrl: parsed.SUPPLIER_A_BASE_URL,
    supplierBBaseUrl: parsed.SUPPLIER_B_BASE_URL,
    supplierADown: parsed.SUPPLIER_A_DOWN,
    supplierBDown: parsed.SUPPLIER_B_DOWN,
    supplierTimeoutMs: parsed.SUPPLIER_TIMEOUT_MS,
    enableSupplierControl,
    ...(parsed.SUPPLIER_CONTROL_TOKEN !== undefined
      ? { supplierControlToken: parsed.SUPPLIER_CONTROL_TOKEN }
      : {}),
    rateLimitWindowMs: parsed.RATE_LIMIT_WINDOW_MS,
    rateLimitMaxRequests: parsed.RATE_LIMIT_MAX_REQUESTS,
    logLevel: parsed.LOG_LEVEL,
    ...(parsed.WORKER_HEALTH_FILE !== undefined
      ? { workerHealthFile: parsed.WORKER_HEALTH_FILE }
      : {}),
  };
}

export const config: AppConfig = loadConfig();
