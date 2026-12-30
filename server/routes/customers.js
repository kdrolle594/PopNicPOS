import { Router } from 'express';
import pool from '../db.js';
import { getTier } from '../../shared/loyalty.js';

const router = Router();

const NAME_MAX = 100;
const PHONE_MAX = 30;
const EMAIL_MAX = 255;

// Shared checks for the staff-edited loyalty fields.
function invalidContact({ name, phone, email }) {
  if (!name || typeof name !== 'string' || !name.trim()) return 'name is required';
  if (name.length > NAME_MAX) return `name must be at most ${NAME_MAX} characters`;
  if (phone != null && phone !== '' && (typeof phone !== 'string' || phone.length > PHONE_MAX)) return 'Invalid phone';
  if (email != null && email !== '' && (typeof email !== 'string' || email.length > EMAIL_MAX)) return 'Invalid email';
  return null;
}

function parseId(raw) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// Staff can set loyalty points by hand at the POS; keep a record of every change.
async function logPointsChange(conn, actorUserId, customerUserId, before, after) {
  await conn.query(
    `INSERT INTO audit_log (actor_user_id, action_type, entity_type, entity_id, payload)
     VALUES (?, 'loyalty_points_set', 'customer_profile', ?, ?)`,
    [actorUserId, String(customerUserId), JSON.stringify({ before, after })]
  );
}

// Recent orders that earned or spent points, newest first. Points count once
// the order is completed (pending ones show as not yet credited).
async function pointsHistory(userId) {
  const [rows] = await pool.query(
    `SELECT id, order_number, status, total, points_earned, points_redeemed, points_credited, created_at
       FROM customer_order
      WHERE customer_user_id = ? AND status <> 'cancelled'
        AND (points_earned > 0 OR points_redeemed > 0)
      ORDER BY created_at DESC
      LIMIT 20`,
    [userId]
  );
  return rows.map((o) => ({
    orderId: o.id,
    orderNumber: o.order_number,
    status: o.status,
    total: Number(o.total),
    pointsEarned: o.points_earned,
    pointsRedeemed: o.points_redeemed,
    credited: Boolean(o.points_credited),
    createdAt: o.created_at,
  }));
}


// GET /api/customers/me — the authenticated customer's own profile
router.get('/me', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT u.id, u.display_name, u.phone, u.email,
              cp.loyalty_points, cp.loyalty_tier, cp.total_spent,
              cp.orders_count, cp.joined_date, cp.last_visit
       FROM app_user u
       JOIN customer_profile cp ON cp.user_id = u.id
       WHERE u.id = ?`,
      [req.user.id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'No customer profile for this user' });
    }
    const r = rows[0];
    res.json({
      id: r.id,
      name: r.display_name,
      phone: r.phone,
      email: r.email,
      points: r.loyalty_points,
      tier: r.loyalty_tier,
      totalSpent: Number(r.total_spent),
      ordersCount: r.orders_count,
      joinedDate: r.joined_date,
      lastVisit: r.last_visit,
      history: await pointsHistory(req.user.id),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/customers/me — update self-editable fields only (partial update;
// omitted fields are left unchanged). Customer accounts only — staff rows
// must not be editable through this endpoint.
router.put('/me', async (req, res) => {
  try {
    const { name, phone, email } = req.body;
    if (name != null && (typeof name !== 'string' || !name.trim() || name.length > 100)) {
      return res.status(400).json({ error: 'Invalid name' });
    }
    if ((phone != null && (typeof phone !== 'string' || phone.length > 30)) ||
        (email != null && (typeof email !== 'string' || email.length > 255))) {
      return res.status(400).json({ error: 'Invalid phone or email' });
    }
    await pool.query(
      `UPDATE app_user
       SET display_name = COALESCE(?, display_name),
           phone = COALESCE(?, phone),
           email = COALESCE(?, email)
       WHERE id = ? AND user_type = 'customer'`,
      [name || null, phone || null, email || null, req.user.id]
    );
    const [rows] = await pool.query(
      `SELECT u.id, u.display_name, u.phone, u.email,
              cp.loyalty_points, cp.loyalty_tier, cp.total_spent,
              cp.orders_count, cp.joined_date, cp.last_visit
       FROM app_user u
       JOIN customer_profile cp ON cp.user_id = u.id
       WHERE u.id = ?`,
      [req.user.id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'No customer profile for this user' });
    }
    const r = rows[0];
    res.json({
      id: r.id,
      name: r.display_name,
      phone: r.phone,
      email: r.email,
      points: r.loyalty_points,
      tier: r.loyalty_tier,
      totalSpent: Number(r.total_spent),
      ordersCount: r.orders_count,
      joinedDate: r.joined_date,
      lastVisit: r.last_visit,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/customers — list loyalty customers (app_user + customer_profile)
router.get('/', async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT u.id, u.display_name, u.phone, u.email,
              cp.loyalty_points, cp.loyalty_tier, cp.total_spent,
              cp.orders_count, cp.joined_date, cp.last_visit
       FROM app_user u
       JOIN customer_profile cp ON cp.user_id = u.id
       WHERE u.user_type = 'customer'
       ORDER BY u.id`
    );

    const result = rows.map((r) => ({
      id: r.id,
      name: r.display_name,
      phone: r.phone,
      email: r.email,
      points: r.loyalty_points,
      tier: r.loyalty_tier,
      totalSpent: Number(r.total_spent),
      ordersCount: r.orders_count,
      joinedDate: r.joined_date,
      lastVisit: r.last_visit,
    }));

    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/customers — add loyalty customer
router.post('/', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { name, phone, email, points, totalSpent, ordersCount, joinedDate } = req.body || {};
    const invalid = invalidContact({ name, phone, email });
    if (invalid) {
      await conn.rollback();
      return res.status(400).json({ error: invalid });
    }
    if ([points, totalSpent, ordersCount].some((v) => v != null && (!isFinite(Number(v)) || Number(v) < 0))) {
      await conn.rollback();
      return res.status(400).json({ error: 'points, totalSpent, and ordersCount must be non-negative numbers' });
    }
    const tier = getTier(points || 0);
    const joinedAt = joinedDate ? new Date(joinedDate) : new Date();

    // Create app_user with a generated placeholder auth_uid
    const authUid = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const [userResult] = await conn.query(
      `INSERT INTO app_user (auth_uid, user_type, display_name, phone, email)
       VALUES (?, 'customer', ?, ?, ?)`,
      [authUid, name, phone || null, email || null]
    );
    const userId = userResult.insertId;

    await conn.query(
      `INSERT INTO customer_profile (user_id, loyalty_points, loyalty_tier, total_spent, orders_count, joined_date)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [userId, points || 0, tier, totalSpent || 0, ordersCount || 0, joinedAt]
    );

    if (Number(points) > 0) {
      await logPointsChange(conn, req.user.id, userId, 0, Number(points));
    }

    await conn.commit();

    res.status(201).json({
      id: userId,
      name,
      phone,
      email: email || null,
      points: points || 0,
      tier,
      totalSpent: totalSpent || 0,
      ordersCount: ordersCount || 0,
      joinedDate: joinedAt.toISOString(),
      lastVisit: null,
    });
  } catch (err) {
    await conn.rollback();
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Another account already uses that email' });
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    conn.release();
  }
});

// PUT /api/customers/:id — update loyalty customer
// Only customer accounts: staff rows are managed through /api/users (admin only).
router.put('/:id', async (req, res) => {
  const id = parseId(req.params.id);
  if (id == null) return res.status(400).json({ error: 'Invalid customer id' });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { name, phone, email, points, totalSpent, ordersCount, lastVisit } = req.body || {};
    const invalid = invalidContact({ name, phone, email });
    if (invalid) {
      await conn.rollback();
      return res.status(400).json({ error: invalid });
    }
    if ([points, totalSpent, ordersCount].some((v) => v != null && (!isFinite(Number(v)) || Number(v) < 0))) {
      await conn.rollback();
      return res.status(400).json({ error: 'points, totalSpent, and ordersCount must be non-negative numbers' });
    }
    const tier = getTier(points || 0);

    const [[current]] = await conn.query(
      `SELECT cp.loyalty_points
         FROM app_user u
         JOIN customer_profile cp ON cp.user_id = u.id
        WHERE u.id = ? AND u.user_type = 'customer'
        FOR UPDATE`,
      [id]
    );
    if (!current) {
      await conn.rollback();
      return res.status(404).json({ error: 'Customer not found' });
    }

    await conn.query(
      "UPDATE app_user SET display_name=?, phone=?, email=? WHERE id=? AND user_type = 'customer'",
      [name, phone || null, email || null, id]
    );

    await conn.query(
      `UPDATE customer_profile
       SET loyalty_points=?, loyalty_tier=?, total_spent=?, orders_count=?, last_visit=?
       WHERE user_id=?`,
      [points || 0, tier, totalSpent || 0, ordersCount || 0, lastVisit || null, id]
    );

    const before = Number(current.loyalty_points) || 0;
    const after = Number(points) || 0;
    if (before !== after) await logPointsChange(conn, req.user.id, id, before, after);

    await conn.commit();

    res.json({
      id,
      name,
      phone,
      email: email || null,
      points: points || 0,
      tier,
      totalSpent: totalSpent || 0,
      ordersCount: ordersCount || 0,
      lastVisit: lastVisit || null,
    });
  } catch (err) {
    await conn.rollback();
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Another account already uses that email' });
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    conn.release();
  }
});

// DELETE /api/customers/:id — cascades to customer_profile. Customer accounts only.
router.delete('/:id', async (req, res) => {
  const id = parseId(req.params.id);
  if (id == null) return res.status(400).json({ error: 'Invalid customer id' });
  try {
    const [result] = await pool.query(
      "DELETE FROM app_user WHERE id = ? AND user_type = 'customer'",
      [id]
    );
    if (result.affectedRows === 0) return res.status(404).json({ error: 'Customer not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
