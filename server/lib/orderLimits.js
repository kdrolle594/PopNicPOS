// Limits on what an order may carry. Pure: no db, no req/res.

// Longest text each order field may hold, in characters.
export const ORDER_TEXT_LIMITS = {
  customerName: 100,
  customerPhone: 30,
  deliveryAddress: 300,
  notes: 500,
};
export const ITEM_NOTES_MAX = 200;
export const ITEM_NAME_MAX = 255;
export const TABLE_NUMBER_MAX = 9999;

// Online (customer) orders are unpaid until a cashier takes payment, and their
// stock comes off when they are placed, so customers get tighter limits.
export const CUSTOMER_MAX_UNITS = 30;
export const CUSTOMER_MAX_OPEN_UNPAID = 2;

const LABELS = {
  customerName: 'Name',
  customerPhone: 'Phone',
  deliveryAddress: 'Delivery address',
  notes: 'Notes',
};

// Returns an error message for the first bad text field, or null.
export function orderTextError(body = {}) {
  for (const [field, max] of Object.entries(ORDER_TEXT_LIMITS)) {
    const v = body[field];
    if (v == null || v === '') continue;
    if (typeof v !== 'string') return `${LABELS[field]} must be text`;
    if (v.length > max) return `${LABELS[field]} must be at most ${max} characters`;
  }
  const t = body.tableNumber;
  if (t != null && t !== '' && Number(t) !== 0) {
    const n = Number(t);
    if (!Number.isInteger(n) || n < 1 || n > TABLE_NUMBER_MAX) {
      return `Table number must be a whole number from 1 to ${TABLE_NUMBER_MAX}`;
    }
  }
  return null;
}

// Returns an error message for a bad line note or custom line name, or null.
export function itemTextError(item = {}) {
  if (item.notes != null && item.notes !== '') {
    if (typeof item.notes !== 'string') return 'Item notes must be text';
    if (item.notes.length > ITEM_NOTES_MAX) return `Item notes must be at most ${ITEM_NOTES_MAX} characters`;
  }
  if (typeof item.name === 'string' && item.name.length > ITEM_NAME_MAX) {
    return `Item name must be at most ${ITEM_NAME_MAX} characters`;
  }
  return null;
}

// Customer-only limits. units = all units on the new order; openUnpaid = the
// customer's orders that are not paid, completed or cancelled.
export function customerLimitError({ units, openUnpaid }) {
  if (units > CUSTOMER_MAX_UNITS) {
    return { code: 400, error: `Online orders can have at most ${CUSTOMER_MAX_UNITS} items. Call the store for bigger orders.` };
  }
  if (openUnpaid >= CUSTOMER_MAX_OPEN_UNPAID) {
    return {
      code: 409,
      error: `You already have ${openUnpaid} open orders. Wait for one to finish before placing another.`,
      errorCode: 'TOO_MANY_OPEN_ORDERS',
    };
  }
  return null;
}
