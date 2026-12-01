import { describe, it, expect, vi } from 'vitest';
import { deliveryFee } from '../shared/deliveryFee.js';
import { quoteDelivery, restaurantLocation } from '../server/lib/deliveryPricing.js';
import { parseOrsDistanceKm } from '../server/lib/routing.js';

describe('deliveryFee', () => {
  it('charges $2.00 + $1.20 per km', () => {
    expect(deliveryFee(5)).toBe(8);
    expect(deliveryFee(3.33)).toBe(6);
    expect(deliveryFee(10.5)).toBe(14.6);
  });

  it('never goes below $4.00', () => {
    expect(deliveryFee(0)).toBe(4);
    expect(deliveryFee(1)).toBe(4);
    expect(deliveryFee(1.67)).toBe(4);
    expect(deliveryFee(null)).toBe(4);
  });
});

describe('quoteDelivery', () => {
  const env = { RESTAURANT_LAT: '40.7128', RESTAURANT_LNG: '-74.0060' };
  const dest = { lat: 40.75, lng: -74.0 };

  it('uses the driving distance when available', async () => {
    const getKm = vi.fn().mockResolvedValue(6.234);
    const q = await quoteDelivery(dest, { env, getKm });
    expect(getKm).toHaveBeenCalledWith({ lat: 40.7128, lng: -74.006 }, dest);
    expect(q).toEqual({ km: 6.23, fee: 9.48, source: 'road' });
  });

  it('falls back to straight-line km when routing fails', async () => {
    const q = await quoteDelivery(dest, { env, getKm: async () => null });
    expect(q.source).toBe('straight');
    expect(q.km).toBeCloseTo(4.18, 1);
    expect(q.fee).toBeCloseTo(2 + 1.2 * q.km, 2);
  });

  it('charges the minimum when the restaurant location is not set', async () => {
    const q = await quoteDelivery(dest, { env: {}, getKm: async () => 99 });
    expect(q).toEqual({ km: null, fee: 4, source: 'none' });
  });

  it('rejects a bad restaurant location', () => {
    expect(restaurantLocation({ RESTAURANT_LAT: 'abc', RESTAURANT_LNG: '1' })).toBeNull();
    expect(restaurantLocation({ RESTAURANT_LAT: '95', RESTAURANT_LNG: '1' })).toBeNull();
  });
});

describe('parseOrsDistanceKm', () => {
  it('reads the first segment distance in km', () => {
    expect(parseOrsDistanceKm({ features: [{ properties: { segments: [{ distance: 5230 }] } }] })).toBe(5.23);
    expect(parseOrsDistanceKm({})).toBeNull();
  });
});
