import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { ServiceUnavailableError } from '../src/middleware/errorHandler.js';
import { closeRedisClient, isRedisUnavailableError } from '../src/redis/client.js';
import { RedisHotelCache } from '../src/redis/hotelCache.js';
import type { HotelOffer } from '../src/types.js';

class InMemoryRedisFake {
  readonly strings = new Map<string, { value: string; ttl?: number }>();
  readonly hashes = new Map<string, { fields: Map<string, string>; ttl?: number }>();
  readonly zsets = new Map<string, { scores: Map<string, number>; ttl?: number }>();
  status = 'ready';
  shouldFailPing = false;
  evalError: Error | null = null;

  async get(key: string): Promise<string | null> {
    return this.strings.get(key)?.value ?? null;
  }

  async eval(
    _script: string,
    numKeys: number,
    ...args: Array<number | string>
  ): Promise<unknown> {
    if (this.evalError) {
      throw this.evalError;
    }
    if (numKeys !== 3) {
      throw new Error(`Expected 3 keys, got ${numKeys}`);
    }
    const [metaKey, indexKey, dataKey, minRaw, maxRaw] = args.map(String) as [
      string,
      string,
      string,
      string,
      string,
    ];
    const metaRaw = this.strings.get(metaKey)?.value;
    if (!metaRaw) {
      return null;
    }
    const meta = JSON.parse(metaRaw) as { count: number };
    const zset = this.zsets.get(indexKey);
    if (meta.count > 0 && !zset) {
      return null;
    }

    const lo = minRaw === '-inf' ? -Infinity : Number(minRaw);
    const hi = maxRaw === '+inf' ? Infinity : Number(maxRaw);
    const members = zset
      ? Array.from(zset.scores.entries())
          .filter(([, score]) => score >= lo && score <= hi)
          .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([member]) => member)
      : [];

    if (members.length === 0) {
      return [metaRaw];
    }

    const hash = this.hashes.get(dataKey);
    const payloads = members.map((m) => hash?.fields.get(m) ?? null);
    if (payloads.some((p) => p === null)) {
      return null;
    }
    return [metaRaw, payloads];
  }

  async ping(): Promise<'PONG'> {
    if (this.shouldFailPing) {
      throw new Error('ECONNREFUSED');
    }
    return 'PONG';
  }

  multi() {
    const ops: Array<() => unknown> = [];
    const self = this;

    const tx = {
      del(...keys: string[]) {
        ops.push(() => {
          for (const key of keys) {
            self.strings.delete(key);
            self.hashes.delete(key);
            self.zsets.delete(key);
          }
          return keys.length;
        });
        return tx;
      },
      zadd(key: string, ...args: Array<number | string>) {
        ops.push(() => {
          const zset = self.zsets.get(key) ?? { scores: new Map<string, number>() };
          for (let i = 0; i < args.length; i += 2) {
            zset.scores.set(String(args[i + 1]), Number(args[i]));
          }
          self.zsets.set(key, zset);
          return args.length / 2;
        });
        return tx;
      },
      hset(key: string, ...args: string[]) {
        ops.push(() => {
          const hash = self.hashes.get(key) ?? { fields: new Map<string, string>() };
          for (let i = 0; i < args.length; i += 2) {
            hash.fields.set(args[i]!, args[i + 1]!);
          }
          self.hashes.set(key, hash);
          return args.length / 2;
        });
        return tx;
      },
      expire(key: string, ttl: number) {
        ops.push(() => {
          const z = self.zsets.get(key);
          if (z) z.ttl = ttl;
          const h = self.hashes.get(key);
          if (h) h.ttl = ttl;
          const s = self.strings.get(key);
          if (s) s.ttl = ttl;
          return 1;
        });
        return tx;
      },
      set(key: string, value: string, _mode: 'EX', ttl: number) {
        ops.push(() => {
          self.strings.set(key, { value, ttl });
          return 'OK';
        });
        return tx;
      },
      async exec(): Promise<Array<[Error | null, unknown]>> {
        return ops.map((fn) => [null, fn()]);
      },
    };

    return tx;
  }
}

const SAMPLE_OFFERS: HotelOffer[] = [
  { name: 'Meridian', price: 4500, supplier: 'Supplier A', commissionPct: 10 },
  { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
  { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
  { name: 'Taj Palace', price: 8500, supplier: 'Supplier A', commissionPct: 15 },
];

describe('RedisHotelCache', () => {
  it('returns { hit: false } on a cache miss', async () => {
    const fake = new InMemoryRedisFake();
    const cache = new RedisHotelCache(fake as unknown as Redis, 300);

    const res = await cache.filterByPrice('delhi', 5000, 6000);
    expect(res).toEqual({ hit: false });
  });

  it('saves city offers atomically with TTL and filters inclusively inside Redis', async () => {
    const fake = new InMemoryRedisFake();
    const cache = new RedisHotelCache(fake as unknown as Redis, 300);

    await cache.saveCityOffers('Delhi ', SAMPLE_OFFERS, []);

    expect(fake.zsets.get('hotels:price_index:delhi')?.ttl).toBe(300);
    expect(fake.hashes.get('hotels:data:delhi')?.ttl).toBe(300);
    expect(fake.strings.get('hotels:meta:delhi')?.ttl).toBe(300);

    const rangeRes = await cache.filterByPrice('delhi', 5340, 5900);
    expect(rangeRes).toEqual({
      hit: true,
      degradedSuppliers: [],
      offers: [
        { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
        { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
      ],
    });

    const minOnly = await cache.filterByPrice('delhi', 6000, undefined);
    expect(minOnly).toEqual({
      hit: true,
      degradedSuppliers: [],
      offers: [{ name: 'Taj Palace', price: 8500, supplier: 'Supplier A', commissionPct: 15 }],
    });

    const maxOnly = await cache.filterByPrice('delhi', undefined, 5000);
    expect(maxOnly).toEqual({
      hit: true,
      degradedSuppliers: [],
      offers: [{ name: 'Meridian', price: 4500, supplier: 'Supplier A', commissionPct: 10 }],
    });
  });

  it('caps TTL for degraded offers and handles cached empty cities cleanly', async () => {
    const fake = new InMemoryRedisFake();
    const cache = new RedisHotelCache(fake as unknown as Redis, 300);

    await cache.saveCityOffers('delhi', SAMPLE_OFFERS, []);
    await cache.saveCityOffers(
      'delhi',
      [{ name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 }],
      ['Supplier A'],
    );

    expect(fake.zsets.get('hotels:price_index:delhi')?.ttl).toBe(15);
    expect(fake.hashes.get('hotels:data:delhi')?.ttl).toBe(15);
    expect(fake.strings.get('hotels:meta:delhi')?.ttl).toBe(15);

    const refreshed = await cache.filterByPrice('delhi', 0, 10000);
    expect(refreshed).toEqual({
      hit: true,
      degradedSuppliers: ['Supplier A'],
      offers: [{ name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 }],
    });

    await cache.saveCityOffers('atlantis', [], []);
    const emptyHit = await cache.filterByPrice('atlantis', 1000, 9000);
    expect(emptyHit).toEqual({ hit: true, degradedSuppliers: [], offers: [] });
  });

  it('returns cache miss if hash payload or price index expired while metadata still exists', async () => {
    const fake = new InMemoryRedisFake();
    const cache = new RedisHotelCache(fake as unknown as Redis, 300);

    await cache.saveCityOffers('delhi', SAMPLE_OFFERS, []);
    fake.hashes.delete('hotels:data:delhi');
    expect(await cache.filterByPrice('delhi', 4000, 9000)).toEqual({ hit: false });

    await cache.saveCityOffers('delhi', SAMPLE_OFFERS, []);
    fake.zsets.delete('hotels:price_index:delhi');
    expect(await cache.filterByPrice('delhi', 4000, 9000)).toEqual({ hit: false });
  });

  it('maps Redis outage errors to ServiceUnavailableError and checks ping status fast', async () => {
    const fake = new InMemoryRedisFake();
    const cache = new RedisHotelCache(fake as unknown as Redis, 300);

    expect((await cache.ping()).ok).toBe(true);

    fake.status = 'reconnecting';
    expect((await cache.ping()).ok).toBe(false);

    fake.status = 'ready';
    fake.shouldFailPing = true;
    expect((await cache.ping()).ok).toBe(false);

    const err = new Error('Command timed out');
    fake.evalError = err;
    await expect(cache.filterByPrice('delhi', 4000, 9000)).rejects.toSatisfy(
      (e: unknown) => e instanceof ServiceUnavailableError && e.code === 'REDIS_UNAVAILABLE',
    );

    expect(isRedisUnavailableError(new Error('getaddrinfo ENOTFOUND redis'))).toBe(true);
    expect(isRedisUnavailableError(new Error('read ECONNRESET'))).toBe(true);
    expect(isRedisUnavailableError(new Error('ERR syntax error'))).toBe(false);
  });

  it('falls back to disconnect when closeRedisClient quit hangs', async () => {
    const disconnect = vi.fn();
    const hangingQuit = vi.fn(() => new Promise<'OK'>(() => {}));
    await closeRedisClient({ quit: hangingQuit, disconnect }, 20);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
