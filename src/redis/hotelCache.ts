import type { Redis } from 'ioredis';
import type { HotelOffer, SupplierName } from '../types.js';

interface CacheMeta {
  count: number;
  degradedSuppliers: SupplierName[];
  cachedAt: string;
}

export type CacheFilterResult =
  | { hit: false }
  | { hit: true; offers: HotelOffer[]; degradedSuppliers: SupplierName[] };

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
        .expire(indexKey, this.ttlSeconds)
        .expire(dataKey, this.ttlSeconds);
    }

    const meta: CacheMeta = {
      count: offers.length,
      degradedSuppliers,
      cachedAt: new Date().toISOString(),
    };
    tx.set(metaKey, JSON.stringify(meta), 'EX', this.ttlSeconds);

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
    const metaRaw = await this.redis.get(metaKey);
    if (!metaRaw) {
      return { hit: false };
    }

    const meta = JSON.parse(metaRaw) as CacheMeta;
    const min = minPrice ?? '-inf';
    const max = maxPrice ?? '+inf';
    const members = await this.redis.zrangebyscore(indexKey, min, max);
    if (members.length === 0) {
      return { hit: true, offers: [], degradedSuppliers: meta.degradedSuppliers };
    }

    const payloads = await this.redis.hmget(dataKey, ...members);
    if (payloads.some((raw) => raw === null)) {
      return { hit: false };
    }
    const offers = payloads.map((raw) => JSON.parse(raw!) as HotelOffer);

    return { hit: true, offers, degradedSuppliers: meta.degradedSuppliers };
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number }> {
    const start = Date.now();
    try {
      await this.redis.ping();
      return { ok: true, latencyMs: Date.now() - start };
    } catch {
      return { ok: false, latencyMs: Date.now() - start };
    }
  }
}
