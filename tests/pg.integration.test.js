// End-to-end API checks against a real Postgres. Runs only when
// TEST_DATABASE_URL points at a disposable database that already has the
// schema and seed (node server/migrate.js && node server/seed.js).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;

// The JWT check trusts an x-test-user header ({ sub, email, email_verified }).
vi.mock('express-oauth2-jwt-bearer', () => ({
  auth: () => (req, res, next) => {
    const raw = req.headers['x-test-user'];
    if (!raw) return res.status(401).json({ error: 'no test user' });
    req.auth = { payload: JSON.parse(raw) };
    next();
  },
}));

// Online ordering depends on the clock, so pin it. Only Date is faked; real
// timers keep the HTTP server and database client working.
// Nassau is UTC-5 in December. 2026-12-10 is a Thursday.
const NOON_THURSDAY = new Date('2026-12-10T12:00:00-05:00');
const at = (isoLocal) => vi.setSystemTime(new Date(`${isoLocal}-05:00`));

describe.skipIf(!url)('API on Postgres', () => {
  let server, base, pool;
  const users = {};

  const call = async (who, method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(who ? { 'x-test-user': JSON.stringify(who) } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  // Date is frozen, so ids need their own randomness.
  const uniq = () => `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;

  async function staff(role) {
    const sub = `test|${role}-${uniq()}`;
    const [r] = await pool.query(
      "INSERT INTO app_user (auth_uid, user_type, display_name, email) VALUES (?, 'employee', ?, ?)",
      [sub, `Test ${role}`, `${role}-${uniq()}@test.local`]
    );
    await pool.query('INSERT INTO employee_profile (user_id, role) VALUES (?, ?)', [r.insertId, role]);
    return { sub, id: r.insertId };
  }

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOON_THURSDAY);
    pool = (await import('../server/db.js')).default;
    const app = (await import('../server/app.js')).default;
    server = app.listen(0);
    base = `http://localhost:${server.address().port}`;
    users.cashierA = await staff('cashier');
    users.cashierB = await staff('cashier');
    users.manager = await staff('manager');
    users.driver = await staff('driver');
    users.admin = await staff('admin');
    users.customer = newCustomer();
  });

  // Customers may have only a couple of unpaid orders open, so tests that
  // place more orders use a fresh customer.
  function newCustomer() {
    const c = uniq();
    return { sub: `test|cust-${c}`, email: `cust-${c}@test.local`, email_verified: true };
  }

  afterAll(async () => {
    vi.useRealTimers();
    server?.close();
    await pool?.end();
  });

  it('serves the public menu with options', async () => {
    const { status, body } = await call(null, 'GET', '/api/menu-items');
    expect(status).toBe(200);
    const nachos = body.find((m) => m.name === 'Nachos');
    expect(nachos.optionGroups.map((g) => g.name)).toEqual(['Protein', 'Extras']);
    expect(typeof nachos.id).toBe('number');
  });

  it('auto-creates a customer on first login and returns the profile', async () => {
    const me = await call(users.customer, 'GET', '/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.role).toBe('customer');
    users.customer.id = me.body.id;
    const profile = await call(users.customer, 'GET', '/api/customers/me');
    expect(profile.body).toMatchObject({ points: 0, tier: 'bronze', history: [] });
  });

  it('runs the dual cashier flow and credits customer points', async () => {
    const menu = (await call(null, 'GET', '/api/menu-items')).body;
    const plate = menu.find((m) => m.name === 'Grill Chicken Plate');
    const extras = plate.optionGroups.find((g) => g.name === 'Extras');
    const bacon = extras.choices.find((c) => c.name === 'Bacon');

    // Customer order: 4 plates with bacon = 4 * (12.99 + 1.50) = 57.96 -> 5 points.
    const placed = await call(users.customer, 'POST', '/api/orders', {
      orderType: 'pickup',
      items: [{ menuItemId: plate.id, name: 'Grill Chicken Plate', quantity: 4, choiceIds: [bacon.id] }],
    });
    expect(placed.status).toBe(201);
    expect(placed.body.total).toBeCloseTo(57.96);
    expect(placed.body.pointsEarned).toBe(5);
    expect(placed.body.orderNumber).toBeGreaterThan(0);

    // Cashier A sends an order unpaid; cashier B takes payment.
    const sent = await call(users.cashierA, 'POST', '/api/orders', {
      tableNumber: 3, items: [{ menuItemId: plate.id, name: 'Grill Chicken Plate', quantity: 1, choiceIds: [] }],
    });
    expect(sent.status).toBe(201);
    expect(sent.body.orderNumber).toBe(placed.body.orderNumber + 1);
    const paid = await call(users.cashierB, 'PUT', `/api/orders/${sent.body.id}/payment`, { paymentMethod: 'card' });
    expect(paid.status).toBe(200);
    const again = await call(users.cashierA, 'PUT', `/api/orders/${sent.body.id}/payment`, { paymentMethod: 'cash' });
    expect(again.status).toBe(409);

    const list = (await call(users.manager, 'GET', '/api/orders')).body;
    const row = list.find((o) => o.id === sent.body.id);
    expect(row).toMatchObject({ createdByName: 'Test cashier', paidByName: 'Test cashier', paymentMethod: 'card' });
    expect(row.createdByUserId).toBe(users.cashierA.id);
    expect(row.paidByUserId).toBe(users.cashierB.id);

    // Completing the customer order credits points once.
    for (const status of ['preparing', 'ready', 'completed']) {
      expect((await call(users.manager, 'PUT', `/api/orders/${placed.body.id}/status`, { status })).status).toBe(200);
    }
    const profile = (await call(users.customer, 'GET', '/api/customers/me')).body;
    expect(profile.points).toBe(5);
    expect(profile.history[0]).toMatchObject({ pointsEarned: 5, credited: true });
  });

  it('claims a delivery and stores driver location with an upsert', async () => {
    const menu = (await call(null, 'GET', '/api/menu-items')).body;
    const soda = menu.find((m) => m.name === 'Soda');
    const order = await call(users.customer, 'POST', '/api/orders', {
      orderType: 'delivery', deliveryAddress: '1 Main St', deliveryLat: 40.7, deliveryLng: -74,
      items: [{ menuItemId: soda.id, name: 'Soda', quantity: 1, choiceIds: [soda.optionGroups[0].choices[0].id] }],
    });
    expect(order.status).toBe(201);
    await call(users.manager, 'PUT', `/api/orders/${order.body.id}/status`, { status: 'preparing' });
    await call(users.manager, 'PUT', `/api/orders/${order.body.id}/status`, { status: 'ready' });
    const drivers = await call(users.manager, 'GET', '/api/orders/drivers');
    expect(drivers.body.some((d) => d.id === users.driver.id)).toBe(true);
    expect((await call(users.driver, 'PUT', `/api/orders/${order.body.id}/driver`, {})).status).toBe(200);
    for (const lat of [40.71, 40.72]) {
      expect((await call(users.driver, 'POST', '/api/driver/location', { lat, lng: -74.01 })).status).toBe(200);
    }
    const [[loc]] = await pool.query('SELECT lat FROM driver_location WHERE driver_user_id = ?', [users.driver.id]);
    expect(Number(loc.lat)).toBeCloseTo(40.72);
  });

  it('rejects breakfast items outside 6-11 AM, and all day when switched off', async () => {
    const [r] = await pool.query(
      "INSERT INTO menu_item (name, category, price, cost) VALUES ('Test Breakfast', 'Breakfast', 5, 1)"
    );
    const order = () => call(users.cashierA, 'POST', '/api/orders', {
      items: [{ menuItemId: r.insertId, name: 'Test Breakfast', quantity: 1, choiceIds: [] }],
    });
    try {
      expect((await order()).status).toBe(409); // noon
      at('2026-12-10T08:00:00');
      expect((await order()).status).toBe(201);

      expect((await call(users.manager, 'PUT', '/api/store-status', { breakfastEnabled: false })).status).toBe(200);
      const off = await order();
      expect(off.status).toBe(409);
      expect(off.body.error).toContain('breakfast is off');
    } finally {
      await call(users.manager, 'PUT', '/api/store-status', { breakfastEnabled: true });
      vi.setSystemTime(NOON_THURSDAY);
      await pool.query('DELETE FROM order_item WHERE menu_item_id = ?', [r.insertId]);
      await pool.query('DELETE FROM menu_item WHERE id = ?', [r.insertId]);
    }
  });

  it('closes online ordering outside 6 AM to midnight and on Sunday', async () => {
    const menu = (await call(null, 'GET', '/api/menu-items')).body;
    const plate = menu.find((m) => m.name === 'Grill Chicken Plate');
    const line = [{ menuItemId: plate.id, name: 'Grill Chicken Plate', quantity: 1, choiceIds: [] }];
    const customerOrder = () => call(users.customer, 'POST', '/api/orders', { orderType: 'pickup', items: line });
    try {
      at('2026-12-10T05:59:00');
      const early = await customerOrder();
      expect(early.status).toBe(409);
      expect(early.body.code).toBe('ONLINE_ORDERING_CLOSED');
      at('2026-12-12T23:59:00'); // Saturday
      expect((await customerOrder()).status).toBe(201);
      at('2026-12-13T12:00:00'); // Sunday
      expect((await customerOrder()).status).toBe(409);
      // Staff can still ring up orders on the POS.
      expect((await call(users.cashierA, 'POST', '/api/orders', { tableNumber: 1, items: line })).status).toBe(201);
    } finally {
      vi.setSystemTime(NOON_THURSDAY);
    }
  });

  it('lets managers and admins switch online ordering off', async () => {
    const menu = (await call(null, 'GET', '/api/menu-items')).body;
    const plate = menu.find((m) => m.name === 'Grill Chicken Plate');
    const line = [{ menuItemId: plate.id, name: 'Grill Chicken Plate', quantity: 1, choiceIds: [] }];

    expect((await call(null, 'GET', '/api/store-status')).body)
      .toMatchObject({ onlineOrderingEnabled: true, breakfastEnabled: true });
    expect((await call(null, 'PUT', '/api/store-status', { onlineOrderingEnabled: false })).status).toBe(401);
    expect((await call(users.customer, 'PUT', '/api/store-status', { onlineOrderingEnabled: false })).status).toBe(403);
    expect((await call(users.cashierA, 'PUT', '/api/store-status', { onlineOrderingEnabled: false })).status).toBe(403);
    expect((await call(users.manager, 'PUT', '/api/store-status', { onlineOrderingEnabled: 'no' })).status).toBe(400);

    try {
      const off = await call(users.admin, 'PUT', '/api/store-status', { onlineOrderingEnabled: false });
      expect(off.status).toBe(200);
      expect(off.body).toMatchObject({ onlineOrderingEnabled: false, breakfastEnabled: true, updatedByName: 'Test admin' });
      // The public read shows only the switches, not who changed them.
      expect((await call(null, 'GET', '/api/store-status')).body)
        .toEqual({ onlineOrderingEnabled: false, breakfastEnabled: true });
      const blocked = await call(users.customer, 'POST', '/api/orders', { orderType: 'pickup', items: line });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toContain('closed right now');
    } finally {
      await call(users.manager, 'PUT', '/api/store-status', { onlineOrderingEnabled: true });
    }
    expect((await call(newCustomer(), 'POST', '/api/orders', { orderType: 'pickup', items: line })).status).toBe(201);
  });

  it('manages users, inventory, menu items and option groups', async () => {
    const email = `new-${uniq()}@test.local`;
    const created = await call(users.admin, 'POST', '/api/users', { name: 'New Cook', email, role: 'kitchen' });
    expect(created.status).toBe(201);
    const dup = await call(users.admin, 'POST', '/api/users', { name: 'Dup', email: email.toUpperCase(), role: 'kitchen' });
    expect(dup.status).toBe(409);
    expect((await call(users.admin, 'GET', '/api/users')).body.some((u) => u.email === email)).toBe(true);
    expect((await call(users.admin, 'PUT', `/api/users/${created.body.id}`, { role: 'cashier' })).status).toBe(200);
    expect((await call(users.admin, 'DELETE', `/api/users/${created.body.id}`)).status).toBeLessThan(300);

    const inv = await call(users.manager, 'POST', '/api/inventory-items', {
      name: `Test Stock ${uniq()}`, quantity: 5, unit: 'lbs', reorderLevel: 1, costPerUnit: 2,
    });
    expect(inv.status).toBe(201);
    expect((await call(users.manager, 'PUT', `/api/inventory-items/${inv.body.id}`, { ...inv.body, quantity: 7 })).status).toBe(200);

    const item = await call(users.manager, 'POST', '/api/menu-items', {
      name: 'Test Taco', category: 'Mexican', price: 3.5, cost: 1, available: true, isCombo: false, pointsValue: 10,
      inventoryItems: [{ id: inv.body.id, quantity: 0.2 }],
    });
    expect(item.status).toBe(201);
    expect((await call(users.manager, 'PUT', `/api/menu-items/${item.body.id}`, { ...item.body, price: 4 })).status).toBe(200);

    const group = await call(users.manager, 'POST', '/api/option-groups', {
      name: `Test Salsa ${uniq()}`, minSelect: 0, maxSelect: 1,
      choices: [{ name: 'Mild', priceDelta: 0 }, { name: 'Hot', priceDelta: 0.5, inventoryItemId: inv.body.id, inventoryQty: 0.1 }],
    });
    expect(group.status).toBe(201);
    const choiceId = group.body.choices[0].id;
    expect((await call(users.manager, 'PATCH', `/api/option-choices/${choiceId}`, { enabled: false })).status).toBe(200);
    const sameName = await call(users.manager, 'POST', '/api/option-groups', {
      name: group.body.name.toLowerCase(), minSelect: 0, maxSelect: 1, choices: [{ name: 'X', priceDelta: 0 }],
    });
    expect(sameName.status).toBe(409);

    expect((await call(users.manager, 'DELETE', `/api/menu-items/${item.body.id}`)).status).toBeLessThan(300);
    expect((await call(users.manager, 'DELETE', `/api/option-groups/${group.body.id}`)).status).toBeLessThan(300);
    expect((await call(users.manager, 'DELETE', `/api/inventory-items/${inv.body.id}`)).status).toBeLessThan(300);
  });

  it('lists loyalty customers for cashiers and updates points', async () => {
    const list = await call(users.cashierA, 'GET', '/api/customers');
    expect(list.status).toBe(200);
    const me = list.body.find((c) => c.id === users.customer.id);
    expect(me.points).toBe(5);
    const upd = await call(users.cashierA, 'PUT', `/api/customers/${me.id}`, { ...me, points: 300 });
    expect(upd.status).toBe(200);
    expect(upd.body.tier).toBe('silver');
  });

  describe('voids and refunds', () => {
    let plate;
    const reason = 'Customer changed mind';
    const adjust = (who, id, body) => call(who, 'POST', `/api/orders/${id}/adjustments`, body);
    const posOrder = (who, quantity, paid) => call(who, 'POST', '/api/orders', {
      tableNumber: 5,
      ...(paid ? { paid: true, paymentMethod: 'card' } : {}),
      items: [{ menuItemId: plate.id, name: 'Grill Chicken Plate', quantity, choiceIds: [] }],
    });
    const lineOf = (order) => order.items[0];
    const stockOf = async (id) => {
      const [[row]] = await pool.query('SELECT quantity FROM inventory_item WHERE id = ?', [id]);
      return Number(row.quantity);
    };

    beforeAll(async () => {
      const menu = (await call(null, 'GET', '/api/menu-items')).body;
      plate = menu.find((m) => m.name === 'Grill Chicken Plate');
    });

    it('is for managers and admins only, with a reason', async () => {
      const sent = await posOrder(users.cashierA, 2, false);
      expect((await adjust(users.cashierA, sent.body.id, { kind: 'void', reason, all: true })).status).toBe(403);
      expect((await adjust(users.manager, sent.body.id, { kind: 'void', reason: '', all: true })).status).toBe(400);
      expect((await adjust(users.manager, 999999999, { kind: 'void', reason, all: true })).status).toBe(404);
    });

    it('voids part of an unpaid order, then the rest cancels it', async () => {
      const sent = await posOrder(users.cashierA, 3, false);
      const line = lineOf(sent.body);
      const part = await adjust(users.manager, sent.body.id, {
        kind: 'void', reason, lines: [{ orderItemId: line.id, quantity: 1 }],
      });
      expect(part.status).toBe(201);
      expect(part.body.order.total).toBeCloseTo(line.price * 2);
      expect(part.body.order.status).toBe('pending');
      expect(lineOf(part.body.order).voidedQuantity).toBe(1);
      expect(part.body.adjustment).toMatchObject({ kind: 'void', reason, createdByName: 'Test manager' });

      // Paying the rest still works; a void after payment does not.
      const rest = await adjust(users.admin, sent.body.id, { kind: 'void', reason, all: true });
      expect(rest.status).toBe(201);
      expect(rest.body.order).toMatchObject({ status: 'cancelled', total: 0 });
      expect(rest.body.adjustment.cancelledOrder).toBe(true);

      const list = (await call(users.manager, 'GET', '/api/orders')).body;
      expect(list.find((o) => o.id === sent.body.id).adjustments).toHaveLength(2);
    });

    it('refunds part of a paid order, with stock back only when asked', async () => {
      const [[link]] = await pool.query(
        'SELECT inventory_item_id, quantity_used FROM menu_item_inventory WHERE menu_item_id = ? LIMIT 1', [plate.id]
      );
      const paid = await posOrder(users.cashierA, 3, true);
      const line = lineOf(paid.body);
      expect((await adjust(users.manager, paid.body.id, { kind: 'void', reason, all: true })).status).toBe(409);

      const before = link ? await stockOf(link.inventory_item_id) : 0;
      const one = await adjust(users.manager, paid.body.id, {
        kind: 'refund', reason: 'Cold food', lines: [{ orderItemId: line.id, quantity: 1 }], restock: true,
      });
      expect(one.status).toBe(201);
      expect(one.body.order.total).toBeCloseTo(line.price * 3);
      expect(one.body.order.refundedTotal).toBeCloseTo(line.price);
      expect(one.body.adjustment).toMatchObject({ refundMethod: 'card', restocked: true });
      if (link) expect(await stockOf(link.inventory_item_id)).toBeCloseTo(before + Number(link.quantity_used));

      expect((await adjust(users.manager, paid.body.id, {
        kind: 'refund', reason, lines: [{ orderItemId: line.id, quantity: 3 }],
      })).status).toBe(409);

      // Paid orders are not cancelled through a status change.
      const cancel = await call(users.manager, 'PUT', `/api/orders/${paid.body.id}/status`, { status: 'cancelled' });
      expect(cancel.status).toBe(409);

      // Refunding everything that is left on an active order cancels it.
      const all = await adjust(users.manager, paid.body.id, { kind: 'refund', reason, all: true, refundMethod: 'cash' });
      expect(all.status).toBe(201);
      expect(all.body.order).toMatchObject({ status: 'cancelled' });
      expect(all.body.order.refundedTotal).toBeCloseTo(line.price * 3);
      expect(all.body.adjustment.refundMethod).toBe('cash');
      if (link) expect(await stockOf(link.inventory_item_id)).toBeCloseTo(before + Number(link.quantity_used));
    });

    it('keeps a completed order completed and takes back the points on what was refunded', async () => {
      const customer = newCustomer();
      // 4 plates earn floor(4 * price / 10) points once completed.
      const placed = await call(customer, 'POST', '/api/orders', {
        orderType: 'pickup',
        items: [{ menuItemId: plate.id, name: 'Grill Chicken Plate', quantity: 4, choiceIds: [] }],
      });
      const id = placed.body.id;
      expect((await call(users.cashierB, 'PUT', `/api/orders/${id}/payment`, { paymentMethod: 'cash' })).status).toBe(200);
      for (const status of ['preparing', 'ready', 'completed']) {
        expect((await call(users.manager, 'PUT', `/api/orders/${id}/status`, { status })).status).toBe(200);
      }
      const before = (await call(customer, 'GET', '/api/customers/me')).body;

      const line = lineOf(placed.body);
      const res = await adjust(users.manager, id, {
        kind: 'refund', reason, lines: [{ orderItemId: line.id, quantity: 2 }],
      });
      expect(res.status).toBe(201);
      expect(res.body.order.status).toBe('completed');
      const keptPoints = Math.floor((line.price * 2) / 10);
      expect(res.body.order.pointsEarned).toBe(keptPoints);
      expect(res.body.adjustment.pointsReversed).toBe(placed.body.pointsEarned - keptPoints);

      const after = (await call(customer, 'GET', '/api/customers/me')).body;
      expect(after.points).toBe(before.points - (placed.body.pointsEarned - keptPoints));

      // Customers see the refund total but not the reasons.
      const mine = (await call(customer, 'GET', '/api/orders')).body.find((o) => o.id === id);
      expect(mine.refundedTotal).toBeCloseTo(line.price * 2);
      expect(mine.adjustments).toBeUndefined();
    });
  });

  describe('security limits', () => {
    const plateLine = async (quantity = 1) => {
      const menu = (await call(null, 'GET', '/api/menu-items')).body;
      const plate = menu.find((m) => m.name === 'Grill Chicken Plate');
      return [{ menuItemId: plate.id, name: 'Grill Chicken Plate', quantity, choiceIds: [] }];
    };

    it('keeps cashiers and managers to customer accounts', async () => {
      // A staff invite nobody has signed in to yet.
      const [invite] = await pool.query(
        "INSERT INTO app_user (auth_uid, user_type, display_name, email) VALUES (NULL, 'employee', 'New Admin', ?)",
        [`invite-${uniq()}@test.local`]
      );
      await pool.query("INSERT INTO employee_profile (user_id, role) VALUES (?, 'admin')", [invite.insertId]);

      const takeover = await call(users.cashierA, 'PUT', `/api/customers/${invite.insertId}`, {
        name: 'Mine now', email: `cashier-${uniq()}@test.local`, points: 0,
      });
      expect(takeover.status).toBe(404);
      const [[row]] = await pool.query('SELECT email, display_name FROM app_user WHERE id = ?', [invite.insertId]);
      expect(row.display_name).toBe('New Admin');

      const del = await call(users.manager, 'DELETE', `/api/customers/${users.admin.id}`);
      expect(del.status).toBe(404);
      const [[admin]] = await pool.query('SELECT id FROM app_user WHERE id = ?', [users.admin.id]);
      expect(admin).toBeTruthy();
    });

    it('logs hand-set loyalty points', async () => {
      const created = await call(users.cashierA, 'POST', '/api/customers', { name: 'Walk In', phone: '242-555-0199' });
      expect(created.status).toBe(201);
      const upd = await call(users.cashierA, 'PUT', `/api/customers/${created.body.id}`, { name: 'Walk In', points: 40 });
      expect(upd.status).toBe(200);
      const [logs] = await pool.query(
        "SELECT actor_user_id, payload FROM audit_log WHERE action_type = 'loyalty_points_set' AND entity_id = ?",
        [String(created.body.id)]
      );
      expect(logs).toHaveLength(1);
      expect(logs[0].actor_user_id).toBe(users.cashierA.id);
      expect(logs[0].payload).toEqual({ before: 0, after: 40 });
    });

    it('locks out switched-off accounts', async () => {
      const cook = await staff('kitchen');
      expect((await call({ sub: cook.sub }, 'GET', '/api/auth/me')).status).toBe(200);
      await pool.query('UPDATE app_user SET is_active = FALSE WHERE id = ?', [cook.id]);
      const res = await call({ sub: cook.sub }, 'GET', '/api/orders');
      expect(res.status).toBe(403);
      expect(res.body.error).toContain('switched off');
    });

    it('caps online orders per customer', async () => {
      const customer = newCustomer();
      const line = await plateLine();
      expect((await call(customer, 'POST', '/api/orders', { orderType: 'pickup', items: await plateLine(31) })).status).toBe(400);
      expect((await call(customer, 'POST', '/api/orders', { orderType: 'pickup', items: line })).status).toBe(201);
      expect((await call(customer, 'POST', '/api/orders', { orderType: 'pickup', items: line })).status).toBe(201);
      const third = await call(customer, 'POST', '/api/orders', { orderType: 'pickup', items: line });
      expect(third.status).toBe(409);
      expect(third.body.code).toBe('TOO_MANY_OPEN_ORDERS');
      const long = await call(newCustomer(), 'POST', '/api/orders', { orderType: 'pickup', notes: 'x'.repeat(501), items: line });
      expect(long.status).toBe(400);
    });

    it('shows kitchen staff and drivers only what they need', async () => {
      const customer = newCustomer();
      const placed = await call(customer, 'POST', '/api/orders', {
        orderType: 'delivery', deliveryLat: 40.71, deliveryLng: -74.0, customerPhone: '242-555-0123',
        deliveryAddress: 'Blue door', items: await plateLine(),
      });
      expect(placed.status).toBe(201);
      for (const status of ['preparing', 'ready']) {
        expect((await call(users.manager, 'PUT', `/api/orders/${placed.body.id}/status`, { status })).status).toBe(200);
      }

      const cook = await staff('kitchen');
      const kitchen = (await call({ sub: cook.sub }, 'GET', '/api/orders')).body;
      expect(kitchen.every((o) => ['pending', 'preparing', 'ready', 'out_for_delivery'].includes(o.status))).toBe(true);
      const kOrder = kitchen.find((o) => o.id === placed.body.id);
      expect(kOrder.customerPhone).toBeUndefined();
      expect(kOrder.deliveryLat).toBeUndefined();

      const driver = await staff('driver');
      const waiting = (await call({ sub: driver.sub }, 'GET', '/api/orders')).body;
      expect(waiting.every((o) => o.orderType === 'delivery')).toBe(true);
      const dOrder = waiting.find((o) => o.id === placed.body.id);
      expect(dOrder.deliveryLat).toBeCloseTo(40.71);
      expect(dOrder.customerPhone).toBeUndefined();
      expect(waiting.some((o) => o.status === 'pending')).toBe(false);

      expect((await call({ sub: driver.sub }, 'PUT', `/api/orders/${placed.body.id}/driver`, {})).status).toBe(200);
      const mine = (await call({ sub: driver.sub }, 'GET', '/api/orders')).body.find((o) => o.id === placed.body.id);
      expect(mine.customerPhone).toBe('242-555-0123');
      expect(mine.createdByUserId).toBeUndefined();
    });
  });

  describe('joining counter and online accounts', () => {
    const counterCustomer = (extra = {}) =>
      call(users.cashierA, 'POST', '/api/customers', { name: 'Counter Cust', phone: '242-555-0111', points: 60, ordersCount: 2, totalSpent: 55, ...extra });

    it('joins a verified email sign-in to the counter account', async () => {
      const email = `walkin-${uniq()}@test.local`;
      const created = await counterCustomer({ email });
      expect(created.status).toBe(201);
      expect(created.body.online).toBe(false);

      const person = { sub: `test|walkin-${uniq()}`, email, email_verified: false };
      const unverified = await call(person, 'GET', '/api/auth/me');
      expect(unverified.status).toBe(403);
      expect(unverified.body.code).toBe('VERIFY_EMAIL_TO_LINK');

      person.email_verified = true;
      const me = await call(person, 'GET', '/api/auth/me');
      expect(me.status).toBe(200);
      expect(me.body).toMatchObject({ id: created.body.id, role: 'customer' });
      const profile = await call(person, 'GET', '/api/customers/me');
      expect(profile.body).toMatchObject({ points: 60, ordersCount: 2 });

      // A second login with the same email can't take it over.
      const other = await call({ sub: `test|other-${uniq()}`, email, email_verified: true }, 'GET', '/api/auth/me');
      expect(other.status).toBe(409);
      const [[row]] = await pool.query('SELECT auth_uid FROM app_user WHERE id = ?', [created.body.id]);
      expect(row.auth_uid).toBe(person.sub);

      const list = await call(users.cashierA, 'GET', '/api/customers');
      expect(list.body.find((c) => c.id === created.body.id).online).toBe(true);
      const code = await call(users.cashierA, 'POST', `/api/customers/${created.body.id}/link-code`);
      expect(code.status).toBe(409);
    });

    it('joins a phone-only counter account with a one-time code', async () => {
      const created = await counterCustomer();
      const online = newCustomer();
      const me = await call(online, 'GET', '/api/auth/me');
      await pool.query('UPDATE customer_profile SET loyalty_points = 200, orders_count = 1, total_spent = 30 WHERE user_id = ?', [me.body.id]);
      // A counter order on the counter account moves over.
      const [order] = await pool.query(
        "INSERT INTO customer_order (customer_user_id, order_type, status, total) VALUES (?, 'pickup', 'completed', 10)",
        [created.body.id]
      );

      expect((await call(online, 'POST', `/api/customers/${created.body.id}/link-code`)).status).toBe(403);
      const first = await call(users.cashierA, 'POST', `/api/customers/${created.body.id}/link-code`);
      expect(first.status).toBe(201);
      expect(first.body.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      const second = await call(users.cashierA, 'POST', `/api/customers/${created.body.id}/link-code`);
      // A new code cancels the earlier one.
      expect((await call(online, 'POST', '/api/customers/me/link', { code: first.body.code })).status).toBe(400);

      expect((await call(users.cashierA, 'POST', '/api/customers/me/link', { code: second.body.code })).status).toBe(403);

      const linked = await call(online, 'POST', '/api/customers/me/link', { code: second.body.code.toLowerCase() });
      expect(linked.status).toBe(200);
      expect(linked.body.linked.pointsAdded).toBe(60);
      expect(linked.body.profile).toMatchObject({ id: me.body.id, points: 260, tier: 'silver', ordersCount: 3, totalSpent: 85, phone: '242-555-0111' });

      const [gone] = await pool.query('SELECT id FROM app_user WHERE id = ?', [created.body.id]);
      expect(gone).toHaveLength(0);
      const [[moved]] = await pool.query('SELECT customer_user_id FROM customer_order WHERE id = ?', [order.insertId]);
      expect(moved.customer_user_id).toBe(me.body.id);
      const [logs] = await pool.query(
        "SELECT payload FROM audit_log WHERE action_type = 'loyalty_account_linked' AND entity_id = ?",
        [String(me.body.id)]
      );
      expect(logs[0].payload).toMatchObject({ method: 'code', counterUserId: created.body.id, pointsAdded: 60 });

      // Single use.
      expect((await call(online, 'POST', '/api/customers/me/link', { code: second.body.code })).status).toBe(400);
    });

    it('rejects expired codes and pauses after too many wrong ones', async () => {
      const created = await counterCustomer();
      const code = await call(users.cashierA, 'POST', `/api/customers/${created.body.id}/link-code`);
      await pool.query("UPDATE customer_link_code SET expires_at = now() - interval '1 minute' WHERE customer_user_id = ?", [created.body.id]);
      const online = newCustomer();
      expect((await call(online, 'POST', '/api/customers/me/link', { code: code.body.code })).status).toBe(400);
      expect((await call(online, 'POST', '/api/customers/me/link', { code: 'nope' })).status).toBe(400);

      const fresh = await call(users.cashierA, 'POST', `/api/customers/${created.body.id}/link-code`);
      for (let i = 0; i < 4; i++) {
        expect((await call(online, 'POST', '/api/customers/me/link', { code: 'ZZZZ-ZZZZ' })).status).toBe(400);
      }
      // Five wrong codes in the last hour: even the right one waits.
      const paused = await call(online, 'POST', '/api/customers/me/link', { code: fresh.body.code });
      expect(paused.status).toBe(429);
      const [[still]] = await pool.query('SELECT id FROM app_user WHERE id = ?', [created.body.id]);
      expect(still).toBeTruthy();
    });
  });
});
