const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');

/**
 * GET /api/v1/limits/purchase
 * List purchase limits
 */
router.get('/', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const stmt = await db.prepare('SELECT * FROM purchase_limits WHERE active = 1 ORDER BY created_at DESC');
    const result = await stmt.all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get purchase limits error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/limits/purchase
 * Create/update a purchase limit (GM/manager only)
 * Body: { limit_type, scope_type, scope_id, amount, currency, notify_role }
 */
router.post('/', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { limit_type, scope_type, scope_id, amount, currency = 'CLP', notify_role = 'gm' } = req.body;

    if (!limit_type || !scope_type || !scope_id || amount === undefined) {
      return res.status(400).json({ status: 'error', message: 'limit_type, scope_type, scope_id, amount are required' });
    }

    const stmt = await db.prepare(`
      INSERT INTO purchase_limits (limit_type, scope_type, scope_id, amount, currency, notify_role)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    await stmt.bind(limit_type, scope_type, scope_id, amount, currency, notify_role).run();

    res.status(201).json({ status: 'success', message: 'Purchase limit created' });
  } catch (err) {
    console.error('Create purchase limit error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/limits/purchase/:id
 */
router.put('/:id', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { amount, active, notify_role } = req.body;

    const sets = [];
    const params = [];
    if (amount !== undefined) { sets.push('amount = ?'); params.push(amount); }
    if (active !== undefined) { sets.push('active = ?'); params.push(active ? 1 : 0); }
    if (notify_role !== undefined) { sets.push('notify_role = ?'); params.push(notify_role); }
    sets.push('updated_at = CURRENT_TIMESTAMP');
    params.push(req.params.id);

    if (sets.length <= 1) {
      return res.status(400).json({ status: 'error', message: 'No fields to update' });
    }

    const stmt = await db.prepare(`UPDATE purchase_limits SET ${sets.join(', ')} WHERE id = ?`);
    const result = await stmt.bind(...params).run();
    const changes = result.changes || result.meta?.changes || 0;

    if (changes === 0) {
      return res.status(404).json({ status: 'error', message: 'Limit not found' });
    }

    res.json({ status: 'success', message: 'Purchase limit updated' });
  } catch (err) {
    console.error('Update purchase limit error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /api/v1/limits/purchase/:id
 */
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const stmt = await db.prepare('DELETE FROM purchase_limits WHERE id = ?');
    const result = await stmt.bind(req.params.id).run();
    const changes = result.changes || result.meta?.changes || 0;

    if (changes === 0) {
      return res.status(404).json({ status: 'error', message: 'Limit not found' });
    }

    res.json({ status: 'success', message: 'Purchase limit deleted' });
  } catch (err) {
    console.error('Delete purchase limit error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/limits/purchase/usage
 * Current spend vs limit per scope/period
 */
router.get('/usage', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const stmt = await db.prepare(`
      SELECT pl.id, pl.limit_type, pl.scope_type, pl.scope_id, pl.amount, pl.currency,
             pl.usage_period_start, pl.usage_period_end, pl.spent_amount
      FROM purchase_limits pl
      WHERE pl.active = 1
    `);
    const result = await stmt.all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get limit usage error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/limits/purchase/check
 * Pre-check: will this amount exceed any limit for the given scope?
 * Body: { scope_type, scope_id, amount }
 */
router.post('/check', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { scope_type, scope_id, amount } = req.body;

    if (!scope_type || !scope_id || amount === undefined) {
      return res.status(400).json({ status: 'error', message: 'scope_type, scope_id, amount are required' });
    }

    const now = new Date();
    const stmt = await db.prepare(`
      SELECT pl.id, pl.limit_type, pl.scope_type, pl.scope_id, pl.amount, pl.currency,
             COALESCE(plu.spent_amount, 0) as spent_amount,
             (COALESCE(plu.spent_amount, 0) + ?) as projected_amount
      FROM purchase_limits pl
      LEFT JOIN purchase_limit_usage plu ON plu.limit_id = pl.id
        AND date(plu.period_start) <= date(?) AND date(plu.period_end) >= date(?)
      WHERE pl.active = 1
        AND pl.scope_type = ?
        AND pl.scope_id = ?
    `);
    const result = await stmt.bind(amount, now.toISOString(), now.toISOString(), scope_type, scope_id).all();
    const rows = result.results || result;

    const breached = rows.filter(r => r.projected_amount > r.amount);

    res.json({
      status: 'success',
      data: {
        checked: true,
        amount,
        breached: breached.length > 0,
        limits: rows,
        breached_limits: breached
      }
    });
  } catch (err) {
    console.error('Check limit error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

module.exports = router;