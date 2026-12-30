// Ably channel names for staff order events, shared by the server and browser.
// Cashiers, managers and admins hear every order event with every field;
// kitchen staff and drivers get their own channels without the customer
// details they don't need (see server/lib/orderVisibility.js).
export const ORDERS_CHANNEL = 'orders';
export const KITCHEN_CHANNEL = 'orders:kitchen';
export const DRIVERS_CHANNEL = 'orders:drivers';

// The staff order channel a signed-in role listens on (null for customers and guests).
export function ordersChannelFor(role) {
  if (role === 'kitchen') return KITCHEN_CHANNEL;
  if (role === 'driver') return DRIVERS_CHANNEL;
  if (['cashier', 'manager', 'admin'].includes(role)) return ORDERS_CHANNEL;
  return null;
}
