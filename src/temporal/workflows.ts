import { ApplicationFailure, log, proxyActivities } from '@temporalio/workflow';
import { deduplicateOffers, type TaggedSupplierOffer } from '../domain/deduplicate.js';
import type { HotelAggregationResult, SupplierName } from '../types.js';
import type { createHotelActivities } from './activities.js';

const { fetchSupplierHotels } = proxyActivities<ReturnType<typeof createHotelActivities>>({
  startToCloseTimeout: '6s',
  scheduleToCloseTimeout: '15s',
  retry: {
    initialInterval: '300ms',
    backoffCoefficient: 2,
    maximumInterval: '2s',
    maximumAttempts: 3,
    nonRetryableErrorTypes: ['ValidationError', 'SupplierBadPayloadError'],
  },
});

const { saveHotelsToCache } = proxyActivities<ReturnType<typeof createHotelActivities>>({
  startToCloseTimeout: '2s',
  scheduleToCloseTimeout: '3s',
  retry: {
    initialInterval: '200ms',
    backoffCoefficient: 2,
    maximumAttempts: 2,
  },
});

const SUPPLIERS: ReadonlyArray<SupplierName> = ['Supplier A', 'Supplier B'];

export async function aggregateHotelsWorkflow(input: {
  city: string;
}): Promise<HotelAggregationResult> {
  const city = input.city.trim().toLowerCase();
  log.info('Starting hotel offer aggregation workflow', { city });

  const settled = await Promise.allSettled(
    SUPPLIERS.map((supplier) => fetchSupplierHotels({ supplier, city })),
  );

  const taggedOffers: TaggedSupplierOffer[] = [];
  const degradedSuppliers: SupplierName[] = [];
  let fulfilledCount = 0;

  settled.forEach((result, idx) => {
    const supplier = SUPPLIERS[idx]!;
    if (result.status === 'fulfilled') {
      fulfilledCount += 1;
      for (const hotel of result.value) {
        taggedOffers.push({ supplier, hotel });
      }
    } else {
      degradedSuppliers.push(supplier);
      const reason =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      log.warn('Supplier call failed during orchestration', { city, supplier, reason });
    }
  });

  if (fulfilledCount === 0) {
    log.error('All hotel suppliers failed', { city });
    throw ApplicationFailure.nonRetryable(
      'All hotel suppliers are unavailable',
      'AllSuppliersUnavailableError',
    );
  }

  const offers = deduplicateOffers(taggedOffers);

  // Best-effort cache write: Redis downtime must not fail live unfiltered aggregation.
  try {
    await saveHotelsToCache({ city, offers, degradedSuppliers });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn('Failed to persist hotel offers to Redis cache; returning live results', {
      city,
      reason,
    });
  }

  log.info('Completed hotel offer aggregation workflow', {
    city,
    offerCount: offers.length,
    degradedSuppliers,
  });

  return { city, offers, degradedSuppliers };
}
