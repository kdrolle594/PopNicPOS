import { describe, it, expect } from 'vitest';
import {
  planAdjustment, remainingQuantity, netTotal, remainingFoodTotal,
} from '../shared/orderAdjustments.js';

const items = () => [
  { id: 1, name: 'Pizza', quantity: 2, price: 15, voidedQuantity: 0, refundedQuantity: 0 },
  { id: 2, name: 'Soda', quantity: 3, price: 2.5, voidedQuantity: 0, refundedQuantity: 0 },
];
const unpaid = { status: 'pending', paid: false, deliveryFee: 0, deliveryFeeRefunded: false };
const paid = { status: 'completed', paid: true, deliveryFee: 0, deliveryFeeRefunded: false };
const delivery = { status: 'preparing', paid: true, deliveryFee: 6.8, deliveryFeeRefunded: false };

describe('remainingQuantity and totals', () => {
  it('counts units not voided or refunded', () => {
    expect(remainingQuantity({ quantity: 5, voidedQuantity: 1, refundedQuantity: 2 })).toBe(2);
    expect(remainingQuantity({ quantity: 5 })).toBe(5);
  });
  it('nets refunds off the total and treats cancelled orders as zero', () => {
    expect(netTotal({ status: 'completed', total: 40, refundedTotal: 12.5 })).toBe(27.5);
    expect(netTotal({ status: 'cancelled', total: 40 })).toBe(0);
    expect(netTotal({ status: 'completed', total: 40 })).toBe(40);
  });
  it('sums the food still on the order', () => {
    const list = items();
    list[0].refundedQuantity = 1;
    expect(remainingFoodTotal(list)).toBe(22.5);
  });
});

describe('planAdjustment', () => {
  const reason = 'Customer changed mind';

  it('needs a known kind and a reason', () => {
    expect(planAdjustment(unpaid, items(), { kind: 'comp', reason, all: true })).toMatchObject({ ok: false, code: 400 });
    expect(planAdjustment(unpaid, items(), { kind: 'void', reason: ' ', all: true })).toMatchObject({ ok: false, code: 400 });
    expect(planAdjustment(unpaid, items(), { kind: 'void', reason: 'x'.repeat(501), all: true })).toMatchObject({ ok: false, code: 400 });
  });

  it('voids unpaid orders only and refunds paid orders only', () => {
    expect(planAdjustment(paid, items(), { kind: 'void', reason, all: true })).toMatchObject({ ok: false, code: 409 });
    expect(planAdjustment(unpaid, items(), { kind: 'refund', reason, all: true })).toMatchObject({ ok: false, code: 409 });
    expect(planAdjustment({ ...paid, status: 'cancelled' }, items(), { kind: 'refund', reason, all: true }))
      .toMatchObject({ ok: false, code: 409 });
  });

  it('voids part of an order without cancelling it', () => {
    const plan = planAdjustment(unpaid, items(), { kind: 'void', reason, lines: [{ orderItemId: 2, quantity: 2 }] });
    expect(plan).toMatchObject({ ok: true, amount: 5, whole: false, deliveryFeeAmount: 0 });
    expect(plan.lines).toEqual([{ orderItemId: 2, quantity: 2, amount: 5 }]);
  });

  it('voiding every remaining unit is a whole void and takes the delivery fee too', () => {
    const plan = planAdjustment({ ...unpaid, deliveryFee: 4 }, items(), {
      kind: 'void', reason, lines: [{ orderItemId: 1, quantity: 2 }, { orderItemId: 2, quantity: 3 }],
    });
    expect(plan).toMatchObject({ ok: true, whole: true, itemsAmount: 37.5, deliveryFeeAmount: 4, amount: 41.5 });
  });

  it('refunds part of a paid order', () => {
    const plan = planAdjustment(paid, items(), { kind: 'refund', reason, lines: [{ orderItemId: 1, quantity: 1 }] });
    expect(plan).toMatchObject({ ok: true, amount: 15, whole: false });
  });

  it('a full refund includes the delivery fee unless told not to', () => {
    expect(planAdjustment(delivery, items(), { kind: 'refund', reason, all: true }))
      .toMatchObject({ ok: true, amount: 44.3, deliveryFeeAmount: 6.8, whole: true });
    expect(planAdjustment(delivery, items(), { kind: 'refund', reason, all: true, refundDeliveryFee: false }))
      .toMatchObject({ ok: true, amount: 37.5, deliveryFeeAmount: 0, whole: false });
  });

  it('can refund only the delivery fee, once', () => {
    expect(planAdjustment(delivery, items(), { kind: 'refund', reason, lines: [], refundDeliveryFee: true }))
      .toMatchObject({ ok: true, amount: 6.8, whole: false });
    expect(planAdjustment({ ...delivery, deliveryFeeRefunded: true }, items(), {
      kind: 'refund', reason, lines: [], refundDeliveryFee: true,
    })).toMatchObject({ ok: false, code: 409 });
  });

  it('never takes more than is left on a line', () => {
    const list = items();
    list[0].refundedQuantity = 1;
    expect(planAdjustment(paid, list, { kind: 'refund', reason, lines: [{ orderItemId: 1, quantity: 2 }] }))
      .toMatchObject({ ok: false, code: 409 });
    expect(planAdjustment(paid, list, { kind: 'refund', reason, all: true }))
      .toMatchObject({ ok: true, amount: 22.5, whole: true });
  });

  it('rejects unknown lines, bad quantities and empty requests', () => {
    expect(planAdjustment(paid, items(), { kind: 'refund', reason, lines: [{ orderItemId: 9, quantity: 1 }] }))
      .toMatchObject({ ok: false, code: 400 });
    expect(planAdjustment(paid, items(), { kind: 'refund', reason, lines: [{ orderItemId: 1, quantity: 1.5 }] }))
      .toMatchObject({ ok: false, code: 400 });
    expect(planAdjustment(paid, items(), { kind: 'refund', reason, lines: [{ orderItemId: 1, quantity: 0 }] }))
      .toMatchObject({ ok: false, code: 400 });
    expect(planAdjustment(paid, items(), { kind: 'refund', reason, lines: 'all' }))
      .toMatchObject({ ok: false, code: 400 });
  });
});
