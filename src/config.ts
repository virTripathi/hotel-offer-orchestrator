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

const envSchema = z.object({
  PORT: intFromEnv(3000, 1, 65535),
  REDIS_URL: z.string().trim().min(1).default('redis://localhost:6379'),
  REDIS_CACHE_TTL_SECONDS: intFromEnv(300, 1, 86400),
  TEMPORAL_ADDRESS: z.string().trim().min(1).default('localhost:7233'),
  TEMPORAL_NAMESPACE: z.string().trim().min(1).default('default'),
  TEMPORAL_TASK_QUEUE: z.string().trim().min(1).default('hotel-offers'),
  SUPPLIER_A_BASE_URL: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, ''))
    .default('http://localhost:3000/supplierA'),
  SUPPLIER_B_BASE_URL: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, ''))
    .default('http://localhost:3000/supplierB'),
  SUPPLIER_A_DOWN: boolFromEnv(false),
  SUPPLIER_B_DOWN: boolFromEnv(false),
  SUPPLIER_TIMEOUT_MS: intFromEnv(2000, 100, 30000),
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
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.parse(env);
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
  };
}

export const config: AppConfig = loadConfig();
