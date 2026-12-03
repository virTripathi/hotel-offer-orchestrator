import express, { type Express } from 'express';
import { errorHandler } from './middleware/errorHandler.js';
import { createRateLimiter, securityHeaders, type RateLimiterOptions } from './middleware/security.js';
import { tracingMiddleware } from './middleware/tracing.js';
import { createHealthRouter, type HealthDependencies } from './routes/health.js';
import { createHotelsRouter } from './routes/hotels.js';
import type { HotelService } from './services/hotelService.js';
import {
  createMockSupplierRouter,
  MockSupplierState,
  type MockSupplierRouterOptions,
} from './suppliers/mockRouter.js';

export interface AppDependencies {
  supplierState: MockSupplierState;
  hotelService?: HotelService;
  healthDeps?: HealthDependencies;
  supplierRouterOptions?: MockSupplierRouterOptions;
  rateLimit?: RateLimiterOptions;
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.use(tracingMiddleware);
  app.use(express.json({ limit: '16kb' }));

  const rateLimiter = deps.rateLimit ? createRateLimiter(deps.rateLimit) : undefined;

  if (deps.healthDeps) {
    app.use(createHealthRouter(deps.healthDeps));
  }
  if (deps.hotelService) {
    if (rateLimiter) {
      app.use('/api/hotels', rateLimiter);
    }
    app.use(createHotelsRouter(deps.hotelService));
  }

  app.use(createMockSupplierRouter(deps.supplierState, deps.supplierRouterOptions));
  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });
  app.use(errorHandler);
  return app;
}
