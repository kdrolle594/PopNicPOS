import { getTier, pointsForTotal } from '../../shared/loyalty.js';
import { snapshotStock } from './orderOptions.js';
import { loadStock, loadThresholds } from './optionData.js';
import { isMissingTable } from './storeSettings.js';

function parseJson(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

// Voids and refunds for these orders, oldest first, with their lines.
// Uses the pool, not a transaction connection: until the migration adds the
// table, a missing table reads as "no adjustments" so the POS keeps working.
export async function loadAdjustments(db, orderIds) {
  const byOrder = new Map();
  if (!orderIds.length) return byOrder;
  let rows;
  let lines;
  try {
    [rows] = await db.query(
      `SELECT a.*, COALESCE(NULLIF(u.display_name, ''), u.email) AS created_by_name
         FROM order_adjustment a
         LEFT JOIN app_user u ON u.id = a.created_by_user_id
        WHERE a.order_id IN (?)
        ORDER BY a.created_at, a.id`,
      [orderIds]
    );
    if (!rows.length) return byOrder;
    [lines] = await db.query(
      'SELECT adjustment_id, order_item_id, quantity, amount FROM order_adjustment_item WHERE adjustment_id IN (?)',
      [rows.map((r) => r.id)]
    );
  } catch (err) {
    if (isMissingTable(err)) return byOrder;
    throw err;
  }
  for (const r of rows) {
    if (!byOrder.has(r.order_id)) byOrder.set(r.order_id, []);
    byOrder.get(r.order_id).push({
      id: r.id,
      kind: r.kind,
      amount: Number(r.amount),
      deliveryFeeAmount: Number(r.delivery_fee_amount),
      reason: r.reason,
      refundMethod: r.refund_method,
      restocked: Boolean(r.restocked),
      pointsReversed: r.points_reversed,
      cancelledOrder: Boolean(r.cancelled_order),
      createdByUserId: r.created_by_user_id ?? null,
      createdByName: r.created_by_name ?? null,
      createdAt: new Date(r.created_at).toISOString(),
      items: lines
        .filter((l) => l.adjustment_id === r.id)
        .map((l) => ({ orderItemId: l.order_item_id, quantity: l.quantity, amount: Number(l.amount) })),
    });
  }
  return byOrder;
}

// Puts the stock for these order lines back. lines: [{ menu_item_id, quantity, customizations }].
// Runs inside the caller's transaction and returns what changed, for menuChanged.
export async function restockLines(conn, lines) {
  const restock = new Map();
  const add = (id, qty) => restock.set(id, (restock.get(id) || 0) + qty);
  for (const item of lines) {
    if (item.menu_item_id) {
      const [recipeLinks] = await conn.query(
        'SELECT inventory_item_id, quantity_used FROM menu_item_inventory WHERE menu_item_id = ?',
        [item.menu_item_id]
      );
      for (const link of recipeLinks) add(link.inventory_item_id, Number(link.quantity_used) * item.quantity);
    }
    for (const s of snapshotStock(parseJson(item.customizations))) {
      add(s.inventoryItemId, s.inventoryQty * item.quantity);
    }
  }
  const stockChanges = new Map();
  if (!restock.size) return { stockChanges, thresholds: new Map() };
  const before = await loadStock(conn, [...restock.keys()], { forUpdate: true });
  for (const [invId, qty] of restock) {
    if (!before.has(invId)) continue;
    await conn.query(
      'UPDATE inventory_item SET quantity = quantity + ?, last_updated = NOW() WHERE id = ?',
      [qty, invId]
    );
    stockChanges.set(invId, { before: before.get(invId), after: before.get(invId) + qty });
  }
  const thresholds = await loadThresholds(conn, [...stockChanges.keys()]);
  return { stockChanges, thresholds };
}

// After a void or refund, earn points only on the food that is left.
// Online customer orders only: POS orders keep their loyalty bookkeeping by
// hand in Loyalty, because the order isn't linked to the loyalty customer.
// If the points were already credited, the difference is taken back from the
// customer (never below 0) and total_spent drops by the amount returned.
// Runs inside the caller's transaction. Returns the points taken back.
export async function adjustLoyalty(conn, order, remainingFood, amount) {
  if (order.customer_user_id == null) return 0;
  const [[profile]] = await conn.query(
    'SELECT loyalty_points, total_spent FROM customer_profile WHERE user_id = ? FOR UPDATE',
    [order.customer_user_id]
  );
  if (!profile) return 0;

  const before = Number(order.points_earned || 0);
  const after = Math.min(before, pointsForTotal(remainingFood));
  await conn.query('UPDATE customer_order SET points_earned = ? WHERE id = ?', [after, order.id]);
  if (!order.points_credited) return 0;

  const takeBack = before - after;
  const points = Math.max(0, Number(profile.loyalty_points) - takeBack);
  const spent = Math.max(0, Number(profile.total_spent) - amount);
  await conn.query(
    'UPDATE customer_profile SET loyalty_points = ?, loyalty_tier = ?, total_spent = ? WHERE user_id = ?',
    [points, getTier(points), spent, order.customer_user_id]
  );
  return Number(profile.loyalty_points) - points;
}
