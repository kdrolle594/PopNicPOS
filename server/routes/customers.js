import { Router } from 'express';
import pool from '../db.js';
import { getTier } from '../../shared/loyalty.js';
import {
  COUNTER_UID_PREFIX,
  isCounterAuthUid,
  newCounterAuthUid,
  generateLinkCode,
  formatLinkCode,
  normalizeLinkCode,
  hashLinkCode,
  mergeProfiles,
  clientIp,
  LINK_CODE_TTL_MS,
  LINK_ATTEMPT_WINDOW_MS,
  MAX_FAILED_PER_USER,
  MAX_FAILED_PER_IP,
} from '../lib/accountLink.js';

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


// The signed-in customer's profile as GET /me returns it, or null.
async function readOwnProfile(userId, db = pool) {
  const [rows] = await db.query(
    `SELECT u.id, u.display_name, u.phone, u.email,
            cp.loyalty_points, cp.loyalty_tier, cp.total_spent,
            cp.orders_count, cp.joined_date, cp.last_visit
     FROM app_user u
     JOIN customer_profile cp ON cp.user_id = u.id
     WHERE u.id = ?`,
    [userId]
  );
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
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
    history: await pointsHistory(userId),
  };
}

// GET /api/customers/me — the authenticated customer's own profile
router.get('/me', async (req, res) => {
  try {
    const profile = await readOwnProfile(req.user.id);
    if (!profile) return res.status(404).json({ error: 'No customer profile for this user' });
    res.json(profile);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const BAD_CODE = "That code didn't work. Check it, or ask the cashier for a new one.";
const TOO_MANY = 'Too many wrong codes. Try again in an hour, or ask the cashier for help.';

// POST /api/customers/me/link { code } — joins a counter loyalty account into
// the signed-in customer's online account, using the code a cashier gave them.
// Points, spend and order count add together; the counter account's orders
// move over; the counter account is then removed (its codes go with it).
router.post('/me/link', async (req, res) => {
  if (req.user.role !== 'customer') {
    return res.status(403).json({ error: 'Only customer accounts can join a counter account.' });
  }
  const code = normalizeLinkCode(req.body?.code);
  if (!code) return res.status(400).json({ error: 'Enter the 8-character code from the counter.' });

  const ip = clientIp(req);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Lock our own row first: it serialises this customer's attempts, so the
    // wrong-code count below can't be raced past.
    const [[me]] = await conn.query(
      `SELECT u.id, u.auth_uid, u.email, u.phone
         FROM app_user u
         JOIN customer_profile cp ON cp.user_id = u.id
        WHERE u.id = ? AND u.user_type = 'customer'
        FOR UPDATE OF u`,
      [req.user.id]
    );
    if (!me || isCounterAuthUid(me.auth_uid)) {
      await conn.rollback();
      return res.status(404).json({ error: 'No customer profile for this user' });
    }

    const [[{ user_failed: userFailed, ip_failed: ipFailed }]] = await conn.query(
      `SELECT count(*) FILTER (WHERE user_id = ?)::int AS user_failed,
              count(*) FILTER (WHERE ip = ?)::int      AS ip_failed
         FROM customer_link_attempt
        WHERE NOT succeeded AND created_at > now() - make_interval(secs => ?)
          AND (user_id = ? OR ip = ?)`,
      [me.id, ip, LINK_ATTEMPT_WINDOW_MS / 1000, me.id, ip]
    );
    if (userFailed >= MAX_FAILED_PER_USER || ipFailed >= MAX_FAILED_PER_IP) {
      await conn.rollback();
      return res.status(429).json({ error: TOO_MANY });
    }

    const [[link]] = await conn.query(
      `SELECT id, customer_user_id, created_by_user_id
         FROM customer_link_code
        WHERE code_hash = ? AND expires_at > now()
        FOR UPDATE`,
      [hashLinkCode(code)]
    );

    // The account the code is for must still be a counter-only customer.
    let counter = null;
    if (link && link.customer_user_id !== me.id) {
      [[counter]] = await conn.query(
        `SELECT u.id, u.display_name, u.email, u.phone, u.is_active
           FROM app_user u
          WHERE u.id = ? AND u.user_type = 'customer'
            AND starts_with(u.auth_uid, ?)
            AND NOT EXISTS (SELECT 1 FROM employee_profile ep WHERE ep.user_id = u.id)
          FOR UPDATE`,
        [link.customer_user_id, COUNTER_UID_PREFIX]
      );
    }

    if (!counter || counter.is_active === false) {
      await conn.query(
        'INSERT INTO customer_link_attempt (user_id, ip, succeeded) VALUES (?, ?, FALSE)',
        [me.id, ip]
      );
      // Old attempts only matter for the last hour.
      await conn.query("DELETE FROM customer_link_attempt WHERE created_at < now() - interval '1 day'");
      await conn.commit();
      return res.status(400).json({ error: BAD_CODE });
    }

    const [profiles] = await conn.query(
      `SELECT user_id, loyalty_points, total_spent, orders_count, joined_date, last_visit
         FROM customer_profile
        WHERE user_id IN (?)
        ORDER BY user_id
        FOR UPDATE`,
      [[me.id, counter.id]]
    );
    const mine = profiles.find((p) => Number(p.user_id) === Number(me.id));
    const theirs = profiles.find((p) => Number(p.user_id) === Number(counter.id)) || {};
    const merged = mergeProfiles(mine, theirs);

    await conn.query(
      'UPDATE customer_order SET customer_user_id = ? WHERE customer_user_id = ?',
      [me.id, counter.id]
    );
    // Removes the counter account's profile and link codes too (ON DELETE CASCADE).
    await conn.query('DELETE FROM app_user WHERE id = ?', [counter.id]);

    await conn.query(
      `UPDATE customer_profile
          SET loyalty_points = ?, loyalty_tier = ?, total_spent = ?, orders_count = ?,
              joined_date = ?, last_visit = ?
        WHERE user_id = ?`,
      [merged.loyalty_points, merged.loyalty_tier, merged.total_spent, merged.orders_count,
       merged.joined_date, merged.last_visit, me.id]
    );
    // Keep contact details the online account doesn't have yet. The counter
    // row is gone, so its email is free to take.
    await conn.query(
      `UPDATE app_user SET phone = COALESCE(phone, ?), email = COALESCE(email, ?) WHERE id = ?`,
      [counter.phone || null, counter.email || null, me.id]
    );

    await conn.query(
      `INSERT INTO audit_log (actor_user_id, action_type, entity_type, entity_id, payload)
       VALUES (?, 'loyalty_account_linked', 'app_user', ?, ?)`,
      [me.id, String(me.id), JSON.stringify({
        method: 'code',
        counterUserId: counter.id,
        counterName: counter.display_name,
        codeCreatedBy: link.created_by_user_id,
        pointsAdded: Number(theirs.loyalty_points) || 0,
        spentAdded: Number(theirs.total_spent) || 0,
        ordersAdded: Number(theirs.orders_count) || 0,
      })]
    );
    await conn.query(
      'INSERT INTO customer_link_attempt (user_id, ip, succeeded) VALUES (?, ?, TRUE)',
      [me.id, ip]
    );

    await conn.commit();
    res.json({
      linked: { name: counter.display_name, pointsAdded: Number(theirs.loyalty_points) || 0 },
      profile: await readOwnProfile(me.id),
    });
  } catch (err) {
    await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    conn.release();
  }
});

// POST /api/customers/:id/link-code — a one-time code for a counter-only
// customer to type into their online account. Making a new one cancels any
// earlier code for that customer. Only the hash is stored.
router.post('/:id/link-code', async (req, res) => {
  const id = parseId(req.params.id);
  if (id == null) return res.status(400).json({ error: 'Invalid customer id' });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[customer]] = await conn.query(
      `SELECT u.id, u.auth_uid, u.display_name, u.is_active
         FROM app_user u
        WHERE u.id = ? AND u.user_type = 'customer'
          AND NOT EXISTS (SELECT 1 FROM employee_profile ep WHERE ep.user_id = u.id)
        FOR UPDATE`,
      [id]
    );
    if (!customer) {
      await conn.rollback();
      return res.status(404).json({ error: 'Customer not found' });
    }
    if (!isCounterAuthUid(customer.auth_uid)) {
      await conn.rollback();
      return res.status(409).json({ error: 'This customer already signs in online, so there is nothing to join.' });
    }
    if (customer.is_active === false) {
      await conn.rollback();
      return res.status(409).json({ error: 'This account is switched off.' });
    }

    await conn.query('DELETE FROM customer_link_code WHERE customer_user_id = ?', [id]);
    const code = generateLinkCode();
    const codeHash = hashLinkCode(code);
    // Expiry uses the database clock, the same one redeeming checks against.
    // A clash with another live code is about 1 in 10^11; the unique index
    // would then fail this request and the cashier can press again.
    await conn.query(
      `INSERT INTO customer_link_code (customer_user_id, code_hash, created_by_user_id, expires_at)
       VALUES (?, ?, ?, now() + make_interval(secs => ?))`,
      [id, codeHash, req.user.id, LINK_CODE_TTL_MS / 1000]
    );
    const [[{ expires_at: expiresAt }]] = await conn.query(
      'SELECT expires_at FROM customer_link_code WHERE code_hash = ?',
      [codeHash]
    );
    await conn.query(
      `INSERT INTO audit_log (actor_user_id, action_type, entity_type, entity_id, payload)
       VALUES (?, 'loyalty_link_code_created', 'app_user', ?, ?)`,
      [req.user.id, String(id), JSON.stringify({ expiresAt: new Date(expiresAt).toISOString() })]
    );
    await conn.commit();
    res.status(201).json({ code: formatLinkCode(code), expiresAt: new Date(expiresAt).toISOString(), name: customer.display_name });
  } catch (err) {
    await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    conn.release();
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
      `SELECT u.id, u.display_name, u.phone, u.email, u.auth_uid,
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
      // false = added at the counter and not yet joined to an online login
      online: !isCounterAuthUid(r.auth_uid),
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

    // Create app_user with a generated placeholder auth_uid. It joins an
    // online login later by verified email or by a link code (lib/accountLink.js).
    const authUid = newCounterAuthUid();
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
      online: false,
    });
  } catch (err) {
    await conn.rollback();
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'That email already has an account. Search for it in the list instead.' });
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
      `SELECT cp.loyalty_points, u.auth_uid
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
      online: !isCounterAuthUid(current.auth_uid),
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
