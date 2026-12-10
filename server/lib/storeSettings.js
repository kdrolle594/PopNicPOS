import { DEFAULT_STORE_SETTINGS } from '../../shared/storeHours.js';

// 42P01 = table does not exist. Until the store_setting table is created,
// the switches read as on, so ordering works the way it did before.
const MISSING_TABLE = '42P01';

export function isMissingTable(err) {
  return err?.code === MISSING_TABLE || err?.pgCode === MISSING_TABLE;
}

function fromRow(row) {
  if (!row) return { ...DEFAULT_STORE_SETTINGS, updatedAt: null, updatedByName: null };
  return {
    onlineOrderingEnabled: row.online_ordering_enabled !== false,
    breakfastEnabled: row.breakfast_enabled !== false,
    updatedAt: row.updated_at ?? null,
    updatedByName: row.updated_by_name ?? null,
  };
}

// Reads the switches. Use the pool, not a connection inside a transaction:
// a missing table would abort the transaction.
export async function loadStoreSettings(db) {
  try {
    const [rows] = await db.query(
      `SELECT s.online_ordering_enabled, s.breakfast_enabled, s.updated_at,
              COALESCE(NULLIF(u.display_name, ''), u.email) AS updated_by_name
         FROM store_setting s
         LEFT JOIN app_user u ON u.id = s.updated_by_user_id
        WHERE s.id = TRUE`
    );
    return fromRow(rows[0]);
  } catch (err) {
    if (isMissingTable(err)) return fromRow(null);
    throw err;
  }
}

// Saves the switches that are present in `patch` (booleans only).
export async function saveStoreSettings(db, patch, userId) {
  const online = typeof patch.onlineOrderingEnabled === 'boolean' ? patch.onlineOrderingEnabled : null;
  const breakfast = typeof patch.breakfastEnabled === 'boolean' ? patch.breakfastEnabled : null;
  await db.query(
    `INSERT INTO store_setting (id, online_ordering_enabled, breakfast_enabled, updated_by_user_id)
     VALUES (TRUE, COALESCE(?::boolean, TRUE), COALESCE(?::boolean, TRUE), ?)
     ON CONFLICT (id) DO UPDATE SET
       online_ordering_enabled = COALESCE(?::boolean, store_setting.online_ordering_enabled),
       breakfast_enabled       = COALESCE(?::boolean, store_setting.breakfast_enabled),
       updated_by_user_id      = EXCLUDED.updated_by_user_id`,
    [online, breakfast, userId ?? null, online, breakfast]
  );
  return loadStoreSettings(db);
}
