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
    });
  });

  it('parses custom environment overrides', () => {
    const cfg = loadConfig({
      PORT: '4000',
      REDIS_URL: 'redis://redis:6379',
      REDIS_CACHE_TTL_SECONDS: '120',
      TEMPORAL_ADDRESS: 'temporal:7233',
      TEMPORAL_NAMESPACE: 'hotels',
      TEMPORAL_TASK_QUEUE: 'custom-queue',
      SUPPLIER_A_BASE_URL: 'http://api:4000/supplierA',
      SUPPLIER_B_BASE_URL: 'http://api:4000/supplierB',
      SUPPLIER_A_DOWN: 'true',
      SUPPLIER_B_DOWN: 'false',
      SUPPLIER_TIMEOUT_MS: '1500',
    });

    expect(cfg.port).toBe(4000);
    expect(cfg.supplierADown).toBe(true);
    expect(cfg.supplierBDown).toBe(false);
    expect(cfg.redisCacheTtlSeconds).toBe(120);
  });

  it('rejects invalid ports and invalid supplier URLs and strips trailing slashes', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow();
    expect(() => loadConfig({ PORT: 'abc' })).toThrow();
    expect(() => loadConfig({ SUPPLIER_A_BASE_URL: 'not-a-url' })).toThrow();
    expect(() => loadConfig({ SUPPLIER_A_DOWN: 'maybe' })).toThrow();

    const cfg = loadConfig({
      SUPPLIER_A_BASE_URL: 'http://api:3000/supplierA///',
      SUPPLIER_B_BASE_URL: 'http://api:3000/supplierB/',
    });
    expect(cfg.supplierABaseUrl).toBe('http://api:3000/supplierA');
    expect(cfg.supplierBBaseUrl).toBe('http://api:3000/supplierB');
  });
});
