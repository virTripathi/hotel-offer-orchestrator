import type { HotelOffer, SupplierHotel, SupplierName } from '../types.js';

export interface TaggedSupplierOffer {
  supplier: SupplierName;
  hotel: SupplierHotel;
}

function isBetterOffer(candidate: HotelOffer, incumbent: HotelOffer): boolean {
  if (candidate.price !== incumbent.price) {
    return candidate.price < incumbent.price;
  }
  if (candidate.commissionPct !== incumbent.commissionPct) {
    return candidate.commissionPct > incumbent.commissionPct;
  }
  return candidate.supplier === 'Supplier A' && incumbent.supplier !== 'Supplier A';
}

export function deduplicateOffers(entries: ReadonlyArray<TaggedSupplierOffer>): HotelOffer[] {
  const bestByKey = new Map<string, HotelOffer>();

  for (const { supplier, hotel } of entries) {
    const trimmedName = hotel.name.trim();
    const key = trimmedName.toLowerCase();
    const candidate: HotelOffer = {
      name: trimmedName,
      price: hotel.price,
      supplier,
      commissionPct: hotel.commissionPct,
    };

    const existing = bestByKey.get(key);
    if (!existing || isBetterOffer(candidate, existing)) {
      bestByKey.set(key, candidate);
    }
  }

  return Array.from(bestByKey.values()).sort(
    (a, b) => a.price - b.price || a.name.localeCompare(b.name),
  );
}
