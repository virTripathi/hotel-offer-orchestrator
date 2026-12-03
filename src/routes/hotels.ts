import { Router } from 'express';
import { asyncHandler } from '../middleware/errorHandler.js';
import type { HotelService } from '../services/hotelService.js';
import { hotelsQuerySchema } from '../validators/hotelsQuery.js';

export function createHotelsRouter(hotelService: HotelService): Router {
  const router = Router();

  router.get(
    '/api/hotels',
    asyncHandler(async (req, res) => {
      const query = hotelsQuerySchema.parse(req.query);
      const result = await hotelService.getHotels(query);

      res.setHeader('X-Cache', result.cacheStatus);
      if (result.degradedSuppliers.length > 0) {
        res.setHeader('X-Degraded-Suppliers', result.degradedSuppliers.join(', '));
      }

      res.status(200).json(result.offers);
    }),
  );

  return router;
}
