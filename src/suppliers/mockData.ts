import type { SupplierHotel } from '../types.js';

export const SUPPLIER_A_HOTELS: ReadonlyArray<SupplierHotel> = [
  { hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 },
  { hotelId: 'a2', name: 'Radison', price: 5900, city: 'delhi', commissionPct: 13 },
  { hotelId: 'a3', name: 'Taj Palace', price: 8500, city: 'delhi', commissionPct: 15 },
  { hotelId: 'a4', name: 'Oberoi', price: 7000, city: 'delhi', commissionPct: 12 },
  { hotelId: 'a5', name: 'Meridian', price: 4500, city: 'delhi', commissionPct: 10 },
  { hotelId: 'a6', name: 'Trident', price: 6800, city: 'mumbai', commissionPct: 11 },
];

export const SUPPLIER_B_HOTELS: ReadonlyArray<SupplierHotel> = [
  { hotelId: 'b1', name: 'Holtin', price: 5340, city: 'delhi', commissionPct: 20 },
  { hotelId: 'b2', name: 'Radison', price: 6200, city: 'delhi', commissionPct: 11 },
  { hotelId: 'b3', name: 'taj palace', price: 8900, city: 'delhi', commissionPct: 19 },
  { hotelId: 'b4', name: 'Oberoi', price: 7000, city: 'delhi', commissionPct: 18 },
  { hotelId: 'b5', name: 'ITC Maurya', price: 5600, city: 'delhi', commissionPct: 16 },
  { hotelId: 'b6', name: 'Taj Lands End', price: 7500, city: 'mumbai', commissionPct: 14 },
];
