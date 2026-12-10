import { Router } from 'express';
import pool from '../db.js';
import { emitMenuChanged } from '../realtime.js';
import { loadStoreSettings, saveStoreSettings, isMissingTable } from '../lib/storeSettings.js';

const router = Router();

// GET /api/store-status — public; the storefront and POS read the switches.
// Only the two switches: who changed them is staff information.
router.get('/', async (req, res) => {
  try {
    const { onlineOrderingEnabled, breakfastEnabled } = await loadStoreSettings(pool);
    res.json({ onlineOrderingEnabled, breakfastEnabled });
  } catch (err) {
    console.error('GET /api/store-status error:', err);
    res.status(500).json({ error: 'Failed to load store status' });
  }
});

// PUT /api/store-status — manager/admin. Body: { onlineOrderingEnabled?, breakfastEnabled? }
router.put('/', async (req, res) => {
  const { onlineOrderingEnabled, breakfastEnabled } = req.body || {};
  const fields = { onlineOrderingEnabled, breakfastEnabled };
  const given = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (given.length === 0) {
    return res.status(400).json({ error: 'Send onlineOrderingEnabled or breakfastEnabled' });
  }
  if (given.some(([, v]) => typeof v !== 'boolean')) {
    return res.status(400).json({ error: 'Switch values must be true or false' });
  }
  try {
    const settings = await saveStoreSettings(pool, fields, req.user?.id);
    // Storefronts and POS terminals refetch the menu and the switches.
    // Awaited so the serverless function doesn't end before it is sent.
    await emitMenuChanged();
    res.json(settings);
  } catch (err) {
    if (isMissingTable(err)) {
      return res.status(503).json({ error: 'The store switches need a database update before they can be saved' });
    }
    console.error('PUT /api/store-status error:', err);
    res.status(500).json({ error: 'Failed to save store status' });
  }
});

export default router;
