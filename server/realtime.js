import Ably from 'ably';
import { shapeOrderFor } from './lib/orderVisibility.js';
import { ORDERS_CHANNEL, KITCHEN_CHANNEL, DRIVERS_CHANNEL, ordersChannelFor } from '../shared/realtimeChannels.js';

// Events with no customer details go to all three staff channels.
function publishToAllStaff(event, data) {
  return Promise.all([ORDERS_CHANNEL, KITCHEN_CHANNEL, DRIVERS_CHANNEL].map((ch) => publish(ch, event, data)));
}

let restClient = null;

function client() {
  if (restClient) return restClient;
  const key = process.env.ABLY_API_KEY;
  if (!key) return null;
  restClient = new Ably.Rest({ key });
  return restClient;
}

async function publish(channel, event, data) {
  const c = client();
  if (!c) return;
  try {
    await c.channels.get(channel).publish(event, data);
  } catch (err) {
    console.warn(`Ably publish failed (${channel}/${event}):`, err.message);
  }
}

// New orders start as pending, so drivers don't need them; they refetch when a
// delivery becomes ready (orderStatusUpdated).
export function emitNewOrder(order) {
  return Promise.all([
    publish(ORDERS_CHANNEL, 'newOrder', order),
    publish(KITCHEN_CHANNEL, 'newOrder', shapeOrderFor(order, 'kitchen')),
  ]);
}

// Staff only: an unpaid order was paid ({ id, paymentMethod, paidAt, paidByUserId, paidByName }).
export function emitOrderPaid(payment) {
  return publish(ORDERS_CHANNEL, 'orderPaid', payment);
}

// Staff only: an order after a void or refund, in the GET /api/orders staff shape.
export function emitOrderAdjusted(order) {
  return Promise.all([
    publish(ORDERS_CHANNEL, 'orderAdjusted', order),
    publish(KITCHEN_CHANNEL, 'orderAdjusted', shapeOrderFor(order, 'kitchen')),
  ]);
}

// Staff get every status change; the order's own customer (if it belongs to an
// account) gets it on their private channel.
export async function emitOrderStatusUpdated(orderId, status, customerUserId = null) {
  await publishToAllStaff('orderStatusUpdated', { orderId, status });
  if (customerUserId != null) {
    await publish(`customer:${customerUserId}`, 'orderStatusUpdated', { orderId, status });
  }
}

// The customer copy leaves out the driver's user id.
export async function emitOrderDriverAssigned(orderId, driver, customerUserId = null) {
  const { driverUserId = null, driverName = null, driverPhone = null } = driver;
  await publishToAllStaff('orderDriverAssigned', { orderId, driverUserId, driverName, driverPhone });
  if (customerUserId != null) {
    await publish(`customer:${customerUserId}`, 'orderDriverAssigned', { orderId, driverName, driverPhone });
  }
}

// Clients refetch GET /api/menu-items on this event, so the payload is empty.
export function emitMenuChanged() {
  return publish('menu', 'menuChanged', {});
}

// Sends the messages built by server/lib/driverRoute.js buildPublishes().
// Messages for the staff 'orders' channel (driverRouteUpdated: order ids,
// positions and ETAs only) go to every staff channel.
export async function emitRoutePublishes(publishes) {
  await Promise.all(publishes.map((p) => (p.channel === ORDERS_CHANNEL
    ? publishToAllStaff(p.event, p.data)
    : publish(p.channel, p.event, p.data))));
}

// Channel rights per caller. Nobody publishes from a browser; customers only
// see their own private channel.
export function capabilityFor(user) {
  if (!user) return { menu: ['subscribe'] };
  if (user.role === 'customer') {
    return { menu: ['subscribe'], [`customer:${user.id}`]: ['subscribe'] };
  }
  const channel = ordersChannelFor(user.role);
  if (!channel) return { menu: ['subscribe'] };
  return { menu: ['subscribe'], [channel]: ['subscribe'] };
}

export function createTokenRequest({ clientId, capability }) {
  const c = client();
  if (!c) throw new Error('ABLY_API_KEY not configured');
  return c.auth.createTokenRequest({ clientId, capability });
}
