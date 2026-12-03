import type { RedisHotelCache } from '../redis/hotelCache.js';
import type { TemporalOfferClient } from '../temporal/client.js';
import type { HotelOffer, SupplierName } from '../types.js';
import type { HotelsQuery } from '../validators/hotelsQuery.js';

export interface GetHotelsResult {
  offers: HotelOffer[];
  cacheStatus: 'HIT' | 'MISS' | 'BYPASS';
  degradedSuppliers: SupplierName[];
}

export class HotelService {
  constructor(
    private readonly deps: {
      cache: RedisHotelCache;
      orchestrator: TemporalOfferClient;
    },
  ) {}

  async getHotels(query: HotelsQuery): Promise<GetHotelsResult> {
    const { city, minPrice, maxPrice } = query;
    const isFiltered = minPrice !== undefined || maxPrice !== undefined;

    if (!isFiltered) {
      const result = await this.deps.orchestrator.aggregateHotels(city);
      return {
        offers: result.offers,
        cacheStatus: 'BYPASS',
        degradedSuppliers: result.degradedSuppliers,
      };
    }

    const cached = await this.deps.cache.filterByPrice(city, minPrice, maxPrice);
    if (cached.hit) {
      return {
        offers: cached.offers,
        cacheStatus: 'HIT',
        degradedSuppliers: cached.degradedSuppliers,
      };
    }

    await this.deps.orchestrator.aggregateHotels(city);
    const warmed = await this.deps.cache.filterByPrice(city, minPrice, maxPrice);
    if (warmed.hit) {
      return {
        offers: warmed.offers,
        cacheStatus: 'MISS',
        degradedSuppliers: warmed.degradedSuppliers,
      };
    }

    return { offers: [], cacheStatus: 'MISS', degradedSuppliers: [] };
  }
}
