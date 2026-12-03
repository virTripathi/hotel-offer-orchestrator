import express, { type Express } from 'express';
import { errorHandler } from './middleware/errorHandler.js';
import { createHealthRouter, type HealthDependencies } from './routes/health.js';
import { createHotelsRouter } from './routes/hotels.js';
import type { HotelService } from './services/hotelService.js';
import { createMockSupplierRouter, MockSupplierState } from './suppliers/mockRouter.js';

export interface AppDependencies {
  supplierState: MockSupplierState;
  hotelService?: HotelService;
  healthDeps?: HealthDependencies;
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());

  if (deps.healthDeps) {
    app.use(createHealthRouter(deps.healthDeps));
  }
  if (deps.hotelService) {
    app.use(createHotelsRouter(deps.hotelService));
  }

  app.use(createMockSupplierRouter(deps.supplierState));
  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });
  app.use(errorHandler);
  return app;
}
