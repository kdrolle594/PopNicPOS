import { describe, it, expect } from 'vitest';
import { orderFilterFor, shapeOrderFor, KITCHEN_STATUSES } from '../server/lib/orderVisibility.js';
import { toPg } from '../server/lib/sql.js';

const order = {
  id: 1, orderNumber: 101, status: 'ready', orderType: 'delivery',
  customerName: 'Ana', customerPhone: '242-555-0100', deliveryAddress: 'Blue door',
  deliveryLat: 26.5, deliveryLng: -78.8, notes: 'No onions',
  createdByUserId: 3, createdByName: 'Cash', paidByUserId: null, paidByName: null,
  driverUserId: null,
  adjustments: [{ id: 9, kind: 'void', reason: 'Customer changed mind', refundMethod: null, amount: 5 }],
  items: [],
};

describe('orderFilterFor', () => {
  it('reads every order for cashiers, managers and admins', () => {
    for (const role of ['cashier', 'manager', 'admin']) expect(orderFilterFor({ id: 1, role })).toBeNull();
  });
  it('limits kitchen staff to open orders', () => {
    const f = orderFilterFor({ id: 2, role: 'kitchen' });
    expect(f.params).toEqual(KITCHEN_STATUSES);
    expect(toPg(`SELECT 1 FROM customer_order o WHERE ${f.where}`, f.params).values).toEqual(KITCHEN_STATUSES);
  });
  it('limits drivers to waiting deliveries and their own stops', () => {
    const f = orderFilterFor({ id: 7, role: 'driver' });
    expect(f.params).toEqual([7]);
    const { text, values } = toPg(`SELECT 1 FROM customer_order o WHERE ${f.where}`, f.params);
    expect(values).toEqual([7]);
    expect(text).toContain("o.status = 'ready'");
    expect(text).toContain('o.driver_user_id = $1');
  });
});

describe('shapeOrderFor', () => {
  it('leaves staff orders whole for cashiers', () => {
    expect(shapeOrderFor(order, 'cashier')).toBe(order);
  });
  it('drops phone, map pin and refund reasons for kitchen staff', () => {
    const k = shapeOrderFor(order, 'kitchen');
    expect(k.customerPhone).toBeUndefined();
    expect(k.deliveryLat).toBeUndefined();
    expect(k.deliveryLng).toBeUndefined();
    expect(k.customerName).toBe('Ana');
    expect(k.adjustments[0]).toEqual({ id: 9, kind: 'void', amount: 5 });
  });
  it('shows a driver the phone only on their own stops', () => {
    const waiting = shapeOrderFor(order, 'driver', 7);
    expect(waiting.customerPhone).toBeUndefined();
    expect(waiting.deliveryLat).toBe(26.5);
    expect(waiting.createdByUserId).toBeUndefined();
    expect(waiting.adjustments).toEqual([]);
    const mine = shapeOrderFor({ ...order, driverUserId: 7, status: 'out_for_delivery' }, 'driver', 7);
    expect(mine.customerPhone).toBe('242-555-0100');
  });
});
