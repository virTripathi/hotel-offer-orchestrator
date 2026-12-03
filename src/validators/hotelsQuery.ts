import { z } from 'zod';

const optionalPriceSchema = z
  .string()
  .trim()
  .min(1, 'Price filter cannot be empty')
  .regex(/^\d+(?:\.\d+)?$/, 'Price filter must be a non-negative number')
  .transform(Number)
  .refine(Number.isFinite, 'Price filter must be a non-negative number')
  .optional();

export const hotelsQuerySchema = z
  .object({
    city: z
      .string({ error: 'city query parameter is required' })
      .trim()
      .min(1, 'city query parameter is required')
      .max(100)
      .regex(/^[\p{L}\p{N}\s.'-]+$/u, 'city contains invalid characters')
      .transform((c) => c.toLowerCase()),
    minPrice: optionalPriceSchema,
    maxPrice: optionalPriceSchema,
  })
  .refine(
    (q) => q.minPrice === undefined || q.maxPrice === undefined || q.minPrice <= q.maxPrice,
    { message: 'minPrice cannot be greater than maxPrice' },
  );

export type HotelsQuery = z.infer<typeof hotelsQuerySchema>;
