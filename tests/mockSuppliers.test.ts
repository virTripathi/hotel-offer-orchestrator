import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { MockSupplierState } from '../src/suppliers/mockRouter.js';

describe('Mock Supplier Endpoints', () => {
  it('returns static hotel lists for Supplier A and Supplier B', async () => {
    const app = createApp({ supplierState: new MockSupplierState(false, false) });

    const resA = await request(app).get('/supplierA/hotels');
    const resB = await request(app).get('/supplierB/hotels');

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resA.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi' }),
        expect.objectContaining({ hotelId: 'a6', name: 'Trident', city: 'mumbai' }),
      ]),
    );
    expect(resB.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ hotelId: 'b1', name: 'Holtin', price: 5340, city: 'delhi' }),
        expect.objectContaining({ hotelId: 'b6', name: 'Taj Lands End', city: 'mumbai' }),
      ]),
    );
  });

  it('filters mock supplier listings case-insensitively when ?city= is provided', async () => {
    const app = createApp({ supplierState: new MockSupplierState(false, false) });

    const delhiRes = await request(app).get('/supplierA/hotels?city=DELHI');
    expect(delhiRes.status).toBe(200);
    expect(delhiRes.body.length).toBe(5);
    expect(delhiRes.body.every((h: { city: string }) => h.city === 'delhi')).toBe(true);

    const emptyRes = await request(app).get('/supplierB/hotels?city=atlantis');
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body).toEqual([]);
  });

  it('toggles supplier outage deterministically and restores health', async () => {
    const app = createApp({ supplierState: new MockSupplierState(false, false) });

    const downRes = await request(app)
      .post('/api/suppliers/supplierA/status')
      .send({ healthy: false });
    expect(downRes.status).toBe(200);
    expect(downRes.body).toEqual({ supplier: 'supplierA', healthy: false });

    const failedA = await request(app).get('/supplierA/hotels?city=delhi');
    const okB = await request(app).get('/supplierB/hotels?city=delhi');
    expect(failedA.status).toBe(503);
    expect(okB.status).toBe(200);

    const upRes = await request(app)
      .post('/api/suppliers/supplierA/status')
      .send({ healthy: true });
    expect(upRes.status).toBe(200);
    expect((await request(app).get('/supplierA/hotels')).status).toBe(200);
  });

  it('disables supplier status toggle when enableControl is false and enforces bearer token when configured', async () => {
    const disabledApp = createApp({
      supplierState: new MockSupplierState(false, false),
      supplierRouterOptions: { enableControl: false },
    });
    const disabledRes = await request(disabledApp)
      .post('/api/suppliers/supplierA/status')
      .send({ healthy: false });
    expect(disabledRes.status).toBe(404);

    const protectedApp = createApp({
      supplierState: new MockSupplierState(false, false),
      supplierRouterOptions: { enableControl: true, controlToken: 'super-secret' },
    });
    expect(
      (
        await request(protectedApp)
          .post('/api/suppliers/supplierA/status')
          .send({ healthy: false })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(protectedApp)
          .post('/api/suppliers/supplierA/status')
          .set('Authorization', 'Bearer wrong')
          .send({ healthy: false })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(protectedApp)
          .post('/api/suppliers/supplierA/status')
          .set('Authorization', 'Bearer super-secret')
          .send({ healthy: false })
      ).status,
    ).toBe(200);
  });

  it('returns 400 validation errors on invalid supplier toggle requests', async () => {
    const app = createApp({ supplierState: new MockSupplierState(false, false) });

    const badSupplier = await request(app)
      .post('/api/suppliers/supplierC/status')
      .send({ healthy: false });
    const badBody = await request(app)
      .post('/api/suppliers/supplierA/status')
      .send({ healthy: 'nope' });

    expect(badSupplier.status).toBe(400);
    expect(badSupplier.body.error.code).toBe('VALIDATION_ERROR');
    expect(badBody.status).toBe(400);
    expect(badBody.body.error.code).toBe('VALIDATION_ERROR');
  });
});
