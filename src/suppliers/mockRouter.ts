import { timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { ServiceUnavailableError, UnauthorizedError } from '../middleware/errorHandler.js';
import type { SupplierHotel } from '../types.js';
import { SUPPLIER_A_HOTELS, SUPPLIER_B_HOTELS } from './mockData.js';

type SupplierKey = 'supplierA' | 'supplierB';

const supplierParamSchema = z.enum(['supplierA', 'supplierB']);
const statusBodySchema = z.object({ healthy: z.boolean() });

export interface MockSupplierRouterOptions {
  enableControl?: boolean;
  controlToken?: string;
}

export class MockSupplierState {
  private readonly healthyMap: Record<SupplierKey, boolean>;

  constructor(supplierADown = false, supplierBDown = false) {
    this.healthyMap = {
      supplierA: !supplierADown,
      supplierB: !supplierBDown,
    };
  }

  isHealthy(supplier: SupplierKey): boolean {
    return this.healthyMap[supplier];
  }

  setHealthy(supplier: SupplierKey, healthy: boolean): void {
    this.healthyMap[supplier] = healthy;
  }
}

function hasValidBearerToken(req: Request, expectedToken: string): boolean {
  const authHeader = req.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = Buffer.from(authHeader.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function handleSupplierRequest(
  supplier: SupplierKey,
  catalog: ReadonlyArray<SupplierHotel>,
  state: MockSupplierState,
) {
  return (req: Request, res: Response): void => {
    if (!state.isHealthy(supplier)) {
      throw new ServiceUnavailableError(`${supplier} is unavailable`, 'SUPPLIER_UNAVAILABLE');
    }

    const rawCity = typeof req.query['city'] === 'string' ? req.query['city'].trim().toLowerCase() : '';
    const hotels = rawCity
      ? catalog.filter((h) => h.city.trim().toLowerCase() === rawCity)
      : catalog;

    res.status(200).json(hotels);
  };
}

export function createMockSupplierRouter(
  state: MockSupplierState,
  options: MockSupplierRouterOptions = {},
): Router {
  const router = Router();
  const enableControl = options.enableControl ?? true;

  router.get('/supplierA/hotels', handleSupplierRequest('supplierA', SUPPLIER_A_HOTELS, state));
  router.get('/supplierB/hotels', handleSupplierRequest('supplierB', SUPPLIER_B_HOTELS, state));

  if (enableControl) {
    router.post('/api/suppliers/:supplier/status', (req, res) => {
      if (options.controlToken && !hasValidBearerToken(req, options.controlToken)) {
        throw new UnauthorizedError('Valid bearer token is required to toggle supplier status');
      }
      const supplier = supplierParamSchema.parse(req.params['supplier']);
      const { healthy } = statusBodySchema.parse(req.body);
      state.setHealthy(supplier, healthy);
      res.status(200).json({ supplier, healthy });
    });
  }

  return router;
}
