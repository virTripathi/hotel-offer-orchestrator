import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('returns validated defaults when env is empty', () => {
    const cfg = loadConfig({});

    expect(cfg).toEqual({
      port: 3000,
      redisUrl: 'redis://localhost:6379',
      redisCacheTtlSeconds: 300,
      temporalAddress: 'localhost:7233',
      temporalNamespace: 'default',
      temporalTaskQueue: 'hotel-offers',
      supplierABaseUrl: 'http://localhost:3000/supplierA',
      supplierBBaseUrl: 'http://localhost:3000/supplierB',
      supplierADown: false,
      supplierBDown: false,
      supplierTimeoutMs: 2000,
      enableSupplierControl: true,
      rateLimitWindowMs: 60000,
      rateLimitMaxRequests: 120,
      logLevel: 'info',
    });
  });

  it('disables supplier control by default in production unless explicitly enabled', () => {
    expect(loadConfig({ NODE_ENV: 'production' }).enableSupplierControl).toBe(false);
    expect(
      loadConfig({ NODE_ENV: 'production', ENABLE_SUPPLIER_CONTROL: 'true' }).enableSupplierControl,
    ).toBe(true);
  });

  it('parses custom environment overrides', () => {
    const cfg = loadConfig({
      PORT: '4000',
      REDIS_URL: 'rediss://redis:6380',
      REDIS_CACHE_TTL_SECONDS: '120',
      TEMPORAL_ADDRESS: 'temporal:7233',
      TEMPORAL_NAMESPACE: 'hotels',
      TEMPORAL_TASK_QUEUE: 'custom-queue',
      SUPPLIER_A_BASE_URL: 'http://api:4000/supplierA',
      SUPPLIER_B_BASE_URL: 'http://api:4000/supplierB',
      SUPPLIER_A_DOWN: 'true',
      SUPPLIER_B_DOWN: 'false',
      SUPPLIER_TIMEOUT_MS: '1500',
      ENABLE_SUPPLIER_CONTROL: 'false',
      SUPPLIER_CONTROL_TOKEN: 'secret-token',
      RATE_LIMIT_WINDOW_MS: '30000',
      RATE_LIMIT_MAX_REQUESTS: '60',
      LOG_LEVEL: 'debug',
      WORKER_HEALTH_FILE: '/tmp/worker.healthy',
    });

    expect(cfg.port).toBe(4000);
    expect(cfg.redisUrl).toBe('rediss://redis:6380');
    expect(cfg.supplierADown).toBe(true);
    expect(cfg.supplierBDown).toBe(false);
    expect(cfg.redisCacheTtlSeconds).toBe(120);
    expect(cfg.enableSupplierControl).toBe(false);
    expect(cfg.supplierControlToken).toBe('secret-token');
    expect(cfg.rateLimitWindowMs).toBe(30000);
    expect(cfg.rateLimitMaxRequests).toBe(60);
    expect(cfg.logLevel).toBe('debug');
    expect(cfg.workerHealthFile).toBe('/tmp/worker.healthy');
  });

  it('rejects invalid ports, invalid Redis/supplier URLs, non-HTTP schemes, oversized timeouts and strips trailing slashes', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow();
    expect(() => loadConfig({ PORT: 'abc' })).toThrow();
    expect(() => loadConfig({ REDIS_URL: 'http://localhost:6379' })).toThrow();
    expect(() => loadConfig({ SUPPLIER_A_BASE_URL: 'not-a-url' })).toThrow();
    expect(() => loadConfig({ SUPPLIER_A_BASE_URL: 'ftp://supplier.local/hotels' })).toThrow();
    expect(() => loadConfig({ SUPPLIER_B_BASE_URL: 'file:///etc/passwd' })).toThrow();
    expect(() => loadConfig({ SUPPLIER_A_DOWN: 'maybe' })).toThrow();
    expect(() => loadConfig({ SUPPLIER_TIMEOUT_MS: '6000' })).toThrow();

    const cfg = loadConfig({
      SUPPLIER_A_BASE_URL: 'http://api:3000/supplierA///',
      SUPPLIER_B_BASE_URL: 'http://api:3000/supplierB/',
    });
    expect(cfg.supplierABaseUrl).toBe('http://api:3000/supplierA');
    expect(cfg.supplierBBaseUrl).toBe('http://api:3000/supplierB');
  });
});
