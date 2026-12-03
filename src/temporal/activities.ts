import { ApplicationFailure, log } from '@temporalio/activity';
import { z } from 'zod';
import { sanitizeUrl } from '../observability/redaction.js';
import { getTraceId, TRACE_HEADER } from '../observability/traceContext.js';
import type { RedisHotelCache } from '../redis/hotelCache.js';
import type { HotelOffer, SupplierHotel, SupplierName } from '../types.js';

const supplierHotelSchema = z.object({
  hotelId: z.string().min(1),
  name: z.string().trim().min(1),
  price: z.number().finite().nonnegative(),
  city: z.string().trim().min(1),
  commissionPct: z.number().finite().min(0),
});

const supplierHotelsSchema = z.array(supplierHotelSchema);

export interface ActivityDependencies {
  supplierABaseUrl: string;
  supplierBBaseUrl: string;
  timeoutMs: number;
  cache: RedisHotelCache;
  fetchFn?: typeof fetch;
}

export function createHotelActivities(deps: ActivityDependencies) {
  const fetchImpl = deps.fetchFn ?? fetch;

  return {
    async fetchSupplierHotels(input: {
      supplier: SupplierName;
      city: string;
    }): Promise<SupplierHotel[]> {
      const normalizedCity = input.city.trim().toLowerCase();
      const baseUrl =
        input.supplier === 'Supplier A' ? deps.supplierABaseUrl : deps.supplierBBaseUrl;
      const url = `${baseUrl}/hotels?city=${encodeURIComponent(normalizedCity)}`;
      const traceId = getTraceId();

      log.info('Fetching hotel listings from supplier', {
        supplier: input.supplier,
        city: normalizedCity,
        endpoint: sanitizeUrl(url),
      });

      let response: Response;
      try {
        response = await fetchImpl(url, {
          signal: AbortSignal.timeout(deps.timeoutMs),
          ...(traceId ? { headers: { [TRACE_HEADER]: traceId } } : {}),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn('Network/timeout calling supplier', { supplier: input.supplier, message });
        throw ApplicationFailure.retryable(
          `${input.supplier} request failed: ${message}`,
          'SupplierNetworkError',
        );
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const msg = `${input.supplier} returned HTTP ${response.status}`;
        log.warn(msg, { supplier: input.supplier, status: response.status });
        const isTransientHttp =
          response.status === 408 || response.status === 429 || response.status >= 500;
        if (!isTransientHttp && response.status >= 400 && response.status < 500) {
          throw ApplicationFailure.nonRetryable(msg, 'ValidationError');
        }
        throw ApplicationFailure.retryable(msg, 'SupplierUnavailableError');
      }

      let rawBody: unknown;
      try {
        rawBody = await response.json();
      } catch (err) {
        log.warn('Malformed JSON payload from supplier', {
          supplier: input.supplier,
          error: err instanceof Error ? err.message : String(err),
        });
        throw ApplicationFailure.nonRetryable(
          `${input.supplier} returned malformed JSON`,
          'SupplierBadPayloadError',
        );
      }

      const parsed = supplierHotelsSchema.safeParse(rawBody);
      if (!parsed.success) {
        log.error('Invalid supplier payload schema', { supplier: input.supplier });
        throw ApplicationFailure.nonRetryable(
          `${input.supplier} payload failed schema validation`,
          'SupplierBadPayloadError',
        );
      }

      const filtered = parsed.data.filter(
        (hotel) => hotel.city.trim().toLowerCase() === normalizedCity,
      );
      log.info('Fetched supplier offers', { supplier: input.supplier, count: filtered.length });
      return filtered;
    },

    async saveHotelsToCache(input: {
      city: string;
      offers: HotelOffer[];
      degradedSuppliers: SupplierName[];
    }): Promise<void> {
      log.info('Saving deduplicated offers to Redis', {
        city: input.city,
        count: input.offers.length,
        degradedSuppliers: input.degradedSuppliers,
      });
      try {
        await deps.cache.saveCityOffers(input.city, input.offers, input.degradedSuppliers);
      } catch (err) {
        log.error('Failed to persist hotel offers to Redis', {
          city: input.city,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },
  };
}
