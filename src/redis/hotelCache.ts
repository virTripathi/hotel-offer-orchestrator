import type { Redis } from 'ioredis';
import { ServiceUnavailableError } from '../middleware/errorHandler.js';
import type { HotelOffer, SupplierName } from '../types.js';
import { isRedisUnavailableError } from './client.js';

interface CacheMeta {
  count: number;
  degradedSuppliers: SupplierName[];
  cachedAt: string;
}

export type CacheFilterResult =
  | { hit: false }
  | { hit: true; offers: HotelOffer[]; degradedSuppliers: SupplierName[] };

const DEGRADED_CACHE_MAX_TTL_SECONDS = 15;

// Atomic read: verifies meta + price index existence + ZRANGEBYSCORE + chunked HMGET in one Redis round-trip.
const FILTER_BY_PRICE_LUA = `
local metaRaw = redis.call('GET', KEYS[1])
if not metaRaw then
  return nil
end
local meta = cjson.decode(metaRaw)
local count = tonumber(meta['count']) or 0
if count > 0 and redis.call('EXISTS', KEYS[2]) == 0 then
  return nil
end
local members = redis.call('ZRANGEBYSCORE', KEYS[2], ARGV[1], ARGV[2])
if #members == 0 then
  return { metaRaw }
end
local payloads = {}
for i = 1, #members, 500 do
  local last = math.min(i + 499, #members)
  local chunk = redis.call('HMGET', KEYS[3], unpack(members, i, last))
  for j = 1, #chunk do
    if not chunk[j] then
      return nil
    end
    payloads[#payloads + 1] = chunk[j]
  end
end
return { metaRaw, payloads }
`;

function cityKeys(rawCity: string) {
  const city = rawCity.trim().toLowerCase();
  return {
    indexKey: `hotels:price_index:${city}`,
    dataKey: `hotels:data:${city}`,
    metaKey: `hotels:meta:${city}`,
  };
}

export class RedisHotelCache {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds: number,
  ) {}

  async saveCityOffers(
    rawCity: string,
    offers: ReadonlyArray<HotelOffer>,
    degradedSuppliers: SupplierName[],
  ): Promise<void> {
    const { indexKey, dataKey, metaKey } = cityKeys(rawCity);
    const effectiveTtl =
      degradedSuppliers.length > 0
        ? Math.min(this.ttlSeconds, DEGRADED_CACHE_MAX_TTL_SECONDS)
        : this.ttlSeconds;

    const tx = this.redis.multi().del(indexKey, dataKey, metaKey);

    if (offers.length > 0) {
      const zaddArgs: Array<number | string> = [];
      const hsetArgs: string[] = [];

      for (const offer of offers) {
        const key = offer.name.trim().toLowerCase();
        zaddArgs.push(offer.price, key);
        hsetArgs.push(key, JSON.stringify(offer));
      }

      tx.zadd(indexKey, ...zaddArgs)
        .hset(dataKey, ...hsetArgs)
        .expire(indexKey, effectiveTtl)
        .expire(dataKey, effectiveTtl);
    }

    const meta: CacheMeta = {
      count: offers.length,
      degradedSuppliers,
      cachedAt: new Date().toISOString(),
    };
    tx.set(metaKey, JSON.stringify(meta), 'EX', effectiveTtl);

    const results = await tx.exec();
    if (!results) {
      throw new Error('Redis transaction aborted');
    }
    const failed = results.find(([err]) => err !== null);
    if (failed?.[0]) {
      throw failed[0];
    }
  }

  async filterByPrice(
    rawCity: string,
    minPrice?: number,
    maxPrice?: number,
  ): Promise<CacheFilterResult> {
    const { indexKey, dataKey, metaKey } = cityKeys(rawCity);
    const min = minPrice ?? '-inf';
    const max = maxPrice ?? '+inf';

    let rawResult: unknown;
    try {
      rawResult = await this.redis.eval(
        FILTER_BY_PRICE_LUA,
        3,
        metaKey,
        indexKey,
        dataKey,
        String(min),
        String(max),
      );
    } catch (err) {
      if (isRedisUnavailableError(err)) {
        throw new ServiceUnavailableError('Redis cache service is unavailable', 'REDIS_UNAVAILABLE');
      }
      throw err;
    }

    if (!Array.isArray(rawResult) || typeof rawResult[0] !== 'string') {
      return { hit: false };
    }

    const meta = JSON.parse(rawResult[0]) as CacheMeta;
    const rawPayloads = Array.isArray(rawResult[1]) ? (rawResult[1] as Array<string | null>) : [];
    if (rawPayloads.length === 0) {
      return { hit: true, offers: [], degradedSuppliers: meta.degradedSuppliers };
    }
    if (rawPayloads.some((raw) => raw === null)) {
      return { hit: false };
    }

    const offers = rawPayloads.map((raw) => JSON.parse(raw!) as HotelOffer);
    return { hit: true, offers, degradedSuppliers: meta.degradedSuppliers };
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number }> {
    const start = Date.now();
    const status = (this.redis as { status?: string }).status;
    if (status !== undefined && status !== 'ready') {
      return { ok: false, latencyMs: 0 };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.redis.ping(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Redis ping timed out')), 1000);
        }),
      ]);
      return { ok: true, latencyMs: Date.now() - start };
    } catch {
      return { ok: false, latencyMs: Date.now() - start };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
