import { describe, expect, it } from 'vitest';
import { deduplicateOffers } from '../src/domain/deduplicate.js';
import type { SupplierHotel, SupplierName } from '../src/types.js';

function makeOffer(
  supplier: SupplierName,
  overrides: Partial<SupplierHotel> = {},
): { supplier: SupplierName; hotel: SupplierHotel } {
  return {
    supplier,
    hotel: {
      hotelId: 'id-1',
      name: 'Holtin',
      price: 6000,
      city: 'delhi',
      commissionPct: 10,
      ...overrides,
    },
  };
}

describe('deduplicateOffers', () => {
  it('returns an empty array when given no offers', () => {
    expect(deduplicateOffers([])).toEqual([]);
  });

  it('selects the cheaper price when both suppliers list the same hotel', () => {
    const result = deduplicateOffers([
      makeOffer('Supplier A', { hotelId: 'a1', name: 'Holtin', price: 6000, commissionPct: 10 }),
      makeOffer('Supplier B', { hotelId: 'b1', name: 'Holtin', price: 5340, commissionPct: 20 }),
      makeOffer('Supplier A', { hotelId: 'a2', name: 'Radison', price: 5900, commissionPct: 13 }),
      makeOffer('Supplier B', { hotelId: 'b2', name: 'Radison', price: 6200, commissionPct: 11 }),
    ]);

    expect(result).toEqual([
      { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
      { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
    ]);
  });

  it('deduplicates case-insensitively with whitespace trimming and keeps winning trimmed name', () => {
    const result = deduplicateOffers([
      makeOffer('Supplier A', { name: '  Taj Palace ', price: 8500, commissionPct: 15 }),
      makeOffer('Supplier B', { name: 'taj palace', price: 8900, commissionPct: 19 }),
    ]);

    expect(result).toEqual([
      { name: 'Taj Palace', price: 8500, supplier: 'Supplier A', commissionPct: 15 },
    ]);
  });

  it('breaks exact price ties by higher commissionPct, then Supplier A before Supplier B', () => {
    const result = deduplicateOffers([
      makeOffer('Supplier A', { name: 'Oberoi', price: 7000, commissionPct: 12 }),
      makeOffer('Supplier B', { name: 'Oberoi', price: 7000, commissionPct: 18 }),
      makeOffer('Supplier B', { name: 'Alpha', price: 5000, commissionPct: 15 }),
      makeOffer('Supplier A', { name: 'Alpha', price: 5000, commissionPct: 15 }),
    ]);

    expect(result).toEqual([
      { name: 'Alpha', price: 5000, supplier: 'Supplier A', commissionPct: 15 },
      { name: 'Oberoi', price: 7000, supplier: 'Supplier B', commissionPct: 18 },
    ]);
  });

  it('retains unique offers from a single supplier and deduplicates intra-supplier duplicates', () => {
    const result = deduplicateOffers([
      makeOffer('Supplier A', { hotelId: 'a5', name: 'Meridian', price: 4500, commissionPct: 10 }),
      makeOffer('Supplier B', { hotelId: 'b5', name: 'ITC Maurya', price: 5600, commissionPct: 16 }),
      makeOffer('Supplier B', { hotelId: 'b6', name: 'ITC Maurya', price: 5200, commissionPct: 14 }),
    ]);

    expect(result).toEqual([
      { name: 'Meridian', price: 4500, supplier: 'Supplier A', commissionPct: 10 },
      { name: 'ITC Maurya', price: 5200, supplier: 'Supplier B', commissionPct: 14 },
    ]);
  });

  it('strips internal supplier fields (hotelId, city) and sorts deterministically', () => {
    const result = deduplicateOffers([
      makeOffer('Supplier A', { name: 'Zeta', price: 5000, commissionPct: 10 }),
      makeOffer('Supplier B', { name: 'Beta', price: 5000, commissionPct: 10 }),
      makeOffer('Supplier A', { name: 'Gamma', price: 4000, commissionPct: 10 }),
    ]);

    expect(result.map((o) => o.name)).toEqual(['Gamma', 'Beta', 'Zeta']);
    for (const offer of result) {
      expect(Object.keys(offer).sort()).toEqual(['commissionPct', 'name', 'price', 'supplier']);
    }
  });
});
