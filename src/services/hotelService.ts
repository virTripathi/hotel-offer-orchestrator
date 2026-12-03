import { logger } from '../observability/logger.js';
import type { RedisHotelCache } from '../redis/hotelCache.js';
import type { TemporalOfferClient } from '../temporal/client.js';
import type { HotelAggregationResult, HotelOffer, SupplierName } from '../types.js';
import type { HotelsQuery } from '../validators/hotelsQuery.js';

export interface GetHotelsResult {
  offers: HotelOffer[];
  cacheStatus: 'HIT' | 'MISS' | 'BYPASS';
  degradedSuppliers: SupplierName[];
}

function filterOffersInRange(
  offers: ReadonlyArray<HotelOffer>,
  minPrice?: number,
  maxPrice?: number,
): HotelOffer[] {
  return offers.filter(
    (offer) =>
      (minPrice === undefined || offer.price >= minPrice) &&
      (maxPrice === undefined || offer.price <= maxPrice),
  );
}

export class HotelService {
  private readonly inFlightWarmups = new Map<string, Promise<HotelAggregationResult>>();

  constructor(
    private readonly deps: {
      cache: RedisHotelCache;
      orchestrator: TemporalOfferClient;
    },
  ) {}

  private aggregateWithCoalescing(city: string): Promise<HotelAggregationResult> {
    const existing = this.inFlightWarmups.get(city);
    if (existing) {
      logger.debug('Coalescing cold-cache request onto active city aggregation', { city });
      return existing;
    }

    const promise = this.deps.orchestrator.aggregateHotels(city).finally(() => {
      if (this.inFlightWarmups.get(city) === promise) {
        this.inFlightWarmups.delete(city);
      }
    });
    this.inFlightWarmups.set(city, promise);
    return promise;
  }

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

    const aggregated = await this.aggregateWithCoalescing(city);
    const warmed = await this.deps.cache.filterByPrice(city, minPrice, maxPrice);
    if (warmed.hit) {
      return {
        offers: warmed.offers,
        cacheStatus: 'MISS',
        degradedSuppliers: warmed.degradedSuppliers,
      };
    }

    // Fallback when Redis misses immediately after orchestration (e.g., short TTL/eviction).
    return {
      offers: filterOffersInRange(aggregated.offers, minPrice, maxPrice),
      cacheStatus: 'MISS',
      degradedSuppliers: aggregated.degradedSuppliers,
    };
  }
}
