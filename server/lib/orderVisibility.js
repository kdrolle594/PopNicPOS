// Which orders each staff role may read, and which fields they see. Pure: no db.
//
// - cashier, manager, admin: every order, every field (POS log, analytics).
// - kitchen: open orders only, without the customer's phone or map pin.
// - driver: deliveries waiting for a driver, plus their own stops (and their own
//   deliveries finished in the last day). The customer's phone shows only on
//   their own stops.

export const KITCHEN_STATUSES = ['pending', 'preparing', 'ready', 'out_for_delivery'];

// SQL filter for GET /api/orders, written against `customer_order o`.
// Returns null for roles that read every order.
export function orderFilterFor(user) {
  if (user?.role === 'kitchen') {
    return { where: `o.status IN (${KITCHEN_STATUSES.map(() => '?').join(', ')})`, params: [...KITCHEN_STATUSES] };
  }
  if (user?.role === 'driver') {
    return {
      where: `((o.order_type = 'delivery' AND o.status = 'ready' AND o.driver_user_id IS NULL)
               OR (o.driver_user_id = ? AND (o.status = 'out_for_delivery'
                   OR (o.status = 'completed' AND o.completed_at > now() - interval '1 day'))))`,
      params: [user.id],
    };
  }
  return null;
}

const STAFF_ONLY_FIELDS = ['createdByUserId', 'createdByName', 'paidByUserId', 'paidByName'];

// Trims a staff-shape order (see toOrderJson) for the given role and user.
export function shapeOrderFor(order, role, userId = null) {
  if (role === 'kitchen') {
    const { customerPhone, deliveryLat, deliveryLng, ...rest } = order;
    return {
      ...rest,
      adjustments: (order.adjustments || []).map(({ reason, refundMethod, ...a }) => a),
    };
  }
  if (role === 'driver') {
    const out = { ...order, adjustments: [] };
    for (const f of STAFF_ONLY_FIELDS) delete out[f];
    const mine = userId != null && order.driverUserId === userId;
    if (!mine) delete out.customerPhone;
    return out;
  }
  return order;
}
