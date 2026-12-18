// Voids and refunds, shared by the server, POS and analytics.
//
// A void takes lines off an order that is not paid yet: the bill (total) goes
// down. Voiding every remaining line cancels the order.
// A refund gives money back on a paid order: the total stays what was paid and
// refundedTotal goes up. Refunding every remaining line (and the delivery fee)
// is a full refund.

export const ADJUSTMENT_KINDS = ['void', 'refund'];
export const ADJUSTMENT_ROLES = new Set(['manager', 'admin']);
export const REASON_MIN = 3;
export const REASON_MAX = 500;

const round2 = (n) => Math.round(n * 100) / 100;

// Units of a line that are still on the order (not voided or refunded).
export function remainingQuantity(item) {
  return Math.max(0, Number(item.quantity) - Number(item.voidedQuantity || 0) - Number(item.refundedQuantity || 0));
}

// What the order is worth after refunds. Cancelled orders are worth nothing.
export function netTotal(order) {
  if (order.status === 'cancelled') return 0;
  return round2(Math.max(0, Number(order.total) - Number(order.refundedTotal || 0)));
}

// Units sold on a line after voids and refunds (for sales reports).
export function netQuantity(item) {
  return remainingQuantity(item);
}

// Money still paid for the food on an order (lines paid with points are $0).
export function remainingFoodTotal(items) {
  return round2(items.reduce((sum, i) => sum + Number(i.price) * remainingQuantity(i), 0));
}

const fail = (code, error) => ({ ok: false, code, error });

// Checks a void or refund request and works out what it changes.
// order: { status, paid, deliveryFee, deliveryFeeRefunded }
// items: [{ id, name, quantity, price, voidedQuantity, refundedQuantity }]
// request: { kind, reason, all, lines: [{ orderItemId, quantity }], refundDeliveryFee }
// Returns { ok: true, kind, reason, lines: [{ orderItemId, quantity, amount }],
//           itemsAmount, deliveryFeeAmount, amount, whole } or { ok: false, code, error }.
export function planAdjustment(order, items, request = {}) {
  const kind = request.kind;
  if (!ADJUSTMENT_KINDS.includes(kind)) return fail(400, 'kind must be void or refund');
  if (order.status === 'cancelled') return fail(409, 'This order was cancelled');
  if (kind === 'void' && order.paid) return fail(409, 'This order is paid. Refund it instead');
  if (kind === 'refund' && !order.paid) return fail(409, 'This order is not paid yet. Void it instead');

  const reason = typeof request.reason === 'string' ? request.reason.trim() : '';
  if (reason.length < REASON_MIN) return fail(400, 'Give a reason');
  if (reason.length > REASON_MAX) return fail(400, `Keep the reason under ${REASON_MAX} characters`);

  const byId = new Map(items.map((i) => [Number(i.id), i]));
  const wanted = new Map();
  if (request.all === true) {
    for (const i of items) {
      const left = remainingQuantity(i);
      if (left > 0) wanted.set(Number(i.id), left);
    }
  } else {
    if (!Array.isArray(request.lines)) return fail(400, 'lines must be an array');
    for (const line of request.lines) {
      const id = Number(line?.orderItemId);
      const qty = Number(line?.quantity);
      if (!byId.has(id)) return fail(400, 'That line is not on this order');
      if (!Number.isInteger(qty) || qty < 0) return fail(400, 'Quantities must be whole numbers');
      if (qty === 0) continue;
      wanted.set(id, (wanted.get(id) || 0) + qty);
    }
  }

  const lines = [];
  for (const [id, qty] of wanted) {
    const item = byId.get(id);
    if (qty > remainingQuantity(item)) {
      return fail(409, `Only ${remainingQuantity(item)} of ${item.name} left to ${kind}`);
    }
    lines.push({ orderItemId: id, quantity: qty, amount: round2(Number(item.price) * qty) });
  }

  const unitsLeft = items.reduce((n, i) => n + remainingQuantity(i), 0);
  const unitsTaken = lines.reduce((n, l) => n + l.quantity, 0);
  const allLines = unitsTaken === unitsLeft;
  const fee = Number(order.deliveryFee || 0);
  const feeLeft = order.deliveryFeeRefunded ? 0 : fee;

  let deliveryFeeAmount = 0;
  if (kind === 'refund') {
    const refundFee = request.all === true
      ? request.refundDeliveryFee !== false && feeLeft > 0
      : request.refundDeliveryFee === true;
    if (refundFee) {
      if (feeLeft <= 0) return fail(409, 'There is no delivery fee left to refund');
      deliveryFeeAmount = feeLeft;
    }
  } else if (allLines) {
    // Voiding everything cancels the order, so the fee goes too.
    deliveryFeeAmount = fee;
  }

  if (!lines.length && deliveryFeeAmount === 0) return fail(400, `Choose what to ${kind}`);

  const itemsAmount = round2(lines.reduce((s, l) => s + l.amount, 0));
  const amount = round2(itemsAmount + deliveryFeeAmount);
  const whole = kind === 'void'
    ? allLines
    : allLines && (feeLeft === 0 || deliveryFeeAmount === feeLeft);

  return { ok: true, kind, reason, lines, itemsAmount, deliveryFeeAmount, amount, whole };
}
