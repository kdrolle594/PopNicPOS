import { describe, it, expect } from 'vitest';
import {
  orderTextError, itemTextError, customerLimitError, CUSTOMER_MAX_UNITS, CUSTOMER_MAX_OPEN_UNPAID,
} from '../server/lib/orderLimits.js';

describe('orderTextError', () => {
  it('accepts normal and empty fields', () => {
    expect(orderTextError({ customerName: 'Ana', customerPhone: '242 555 0100', notes: '', tableNumber: 4 })).toBeNull();
    expect(orderTextError({ tableNumber: 0 })).toBeNull();
    expect(orderTextError({})).toBeNull();
  });
  it('refuses text that is too long or not text', () => {
    expect(orderTextError({ notes: 'x'.repeat(501) })).toMatch(/Notes/);
    expect(orderTextError({ customerName: 'x'.repeat(101) })).toMatch(/Name/);
    expect(orderTextError({ deliveryAddress: 'x'.repeat(301) })).toMatch(/address/);
    expect(orderTextError({ customerPhone: { $gt: '' } })).toMatch(/Phone/);
  });
  it('refuses a bad table number', () => {
    expect(orderTextError({ tableNumber: 'A1' })).toMatch(/Table/);
    expect(orderTextError({ tableNumber: 10000 })).toMatch(/Table/);
  });
});

describe('itemTextError', () => {
  it('caps line notes and custom names', () => {
    expect(itemTextError({ name: 'Wings', notes: 'extra sauce' })).toBeNull();
    expect(itemTextError({ name: 'Wings', notes: 'x'.repeat(201) })).toMatch(/notes/);
    expect(itemTextError({ name: 'x'.repeat(256) })).toMatch(/name/);
  });
});

describe('customerLimitError', () => {
  it('allows a normal order', () => {
    expect(customerLimitError({ units: 3, openUnpaid: 0 })).toBeNull();
  });
  it('caps units per online order', () => {
    expect(customerLimitError({ units: CUSTOMER_MAX_UNITS + 1, openUnpaid: 0 }).code).toBe(400);
  });
  it('caps open unpaid orders per customer', () => {
    const r = customerLimitError({ units: 1, openUnpaid: CUSTOMER_MAX_OPEN_UNPAID });
    expect(r.code).toBe(409);
    expect(r.errorCode).toBe('TOO_MANY_OPEN_ORDERS');
  });
});
