const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');

/**
 * GET /api/v1/notifications
 * List current user's notifications. Query: ?unread=1&page=1&limit=50
 */
router.get('/', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const { unread, page = 1, limit = 50, related_type, related_id } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let whereClauses = ['n.user_id = ?'];
    let params = [userId];

    if (unread === '1') {
      whereClauses.push('n.is_read = 0');
    }
    if (related_type) {
      whereClauses.push('n.related_type = ?');
      params.push(related_type);
    }
    if (related_id) {
      whereClauses.push('n.related_id = ?');
      params.push(related_id);
    }

    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

    const stmt = await db.prepare(`
      SELECT n.*, u.name as created_by_name
      FROM notifications n
      LEFT JOIN users u ON n.user_id = u.user_id
      ${whereSql}
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ? OFFSET ?
    `);
    const countStmt = await db.prepare(`SELECT COUNT(*) as total FROM notifications n ${whereSql}`);

    const [result, countResult] = await Promise.all([
      stmt.bind(...params, parseInt(limit), offset).all(),
      countStmt.bind(...params).first()
    ]);

    res.json({
      status: 'success',
      data: result.results || result,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: countResult.total,
        pages: Math.ceil(countResult.total / parseInt(limit))
      }
    });
  } catch (err) {
    console.error('Get notifications error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/notifications/unread-count
 */
router.get('/unread-count', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const stmt = await db.prepare('SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND is_read = 0');
    const result = await stmt.bind(userId).first();
    res.json({ status: 'success', data: { unread_count: result.count } });
  } catch (err) {
    console.error('Get unread count error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/notifications
 * Create a notification (internal/system use)
 * Body: { user_id, title, body, type, category, related_type, related_id }
 */
router.post('/', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { user_id, title, body, type = 'info', category = 'general', related_type, related_id } = req.body;

    if (!user_id || !title) {
      return res.status(400).json({ status: 'error', message: 'user_id and title are required' });
    }

    const stmt = await db.prepare(`
      INSERT INTO notifications (user_id, title, body, type, category, related_type, related_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const result = await stmt.bind(user_id, title, body || null, type, category, related_type || null, related_id || null).run();
    const id = result.meta.last_row_id;

    res.status(201).json({ status: 'success', data: { id }, message: 'Notification created' });
  } catch (err) {
    console.error('Create notification error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/notifications/:id/read
 * Mark one notification as read
 */
router.put('/:id/read', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const stmt = await db.prepare(
      'UPDATE notifications SET is_read = 1, read_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?'
    );
    const result = await stmt.bind(req.params.id, userId).run();
    const changes = result.changes || result.meta?.changes || 0;

    if (changes === 0) {
      return res.status(404).json({ status: 'error', message: 'Notification not found' });
    }

    res.json({ status: 'success', message: 'Notification marked as read' });
  } catch (err) {
    console.error('Mark notification read error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/notifications/read-all
 * Mark all current user's notifications as read
 */
router.put('/read-all', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const stmt = await db.prepare(
      'UPDATE notifications SET is_read = 1, read_at = CURRENT_TIMESTAMP WHERE user_id = ? AND is_read = 0'
    );
    await stmt.bind(userId).run();
    res.json({ status: 'success', message: 'All notifications marked as read' });
  } catch (err) {
    console.error('Mark all read error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /api/v1/notifications/:id
 * Delete/archive one notification
 */
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const stmt = await db.prepare('DELETE FROM notifications WHERE id = ? AND user_id = ?');
    const result = await stmt.bind(req.params.id, userId).run();
    const changes = result.changes || result.meta?.changes || 0;

    if (changes === 0) {
      return res.status(404).json({ status: 'error', message: 'Notification not found' });
    }

    res.json({ status: 'success', message: 'Notification deleted' });
  } catch (err) {
    console.error('Delete notification error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/notification-preferences
 */
router.get('/preferences', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const stmt = await db.prepare('SELECT category, in_app, email FROM notification_preferences WHERE user_id = ?');
    const result = await stmt.bind(userId).all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get notification preferences error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/notification-preferences
 * Upsert preferences. Body: [{ category, in_app, email }, ...]
 */
router.put('/preferences', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const prefs = req.body;

    if (!Array.isArray(prefs)) {
      return res.status(400).json({ status: 'error', message: 'Body must be an array of preferences' });
    }

    const upsert = await db.prepare(`
      INSERT INTO notification_preferences (user_id, category, in_app, email)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, category) DO UPDATE SET in_app = excluded.in_app, email = excluded.email
    `);

    for (const p of prefs) {
      await upsert.bind(userId, p.category, p.in_app !== undefined ? (p.in_app ? 1 : 0) : 1, p.email !== undefined ? (p.email ? 1 : 0) : 0).run();
    }

    res.json({ status: 'success', message: 'Preferences updated' });
  } catch (err) {
    console.error('Update notification preferences error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/notifications/subscriptions
 * List current user's record subscriptions (with record number/name for display).
 */
router.get('/subscriptions', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const stmt = await db.prepare(`
      SELECT s.*, 
             r.requisition_no as record_no, r.status as record_status,
             q.quote_no as quote_no, q.status as quote_status
      FROM notification_subscriptions s
      LEFT JOIN requisitions r ON s.related_type = 'requisition' AND s.related_id = r.id
      LEFT JOIN quotes q ON s.related_type = 'quote' AND s.related_id = q.id
      WHERE s.user_id = ?
      ORDER BY s.created_at DESC
    `);
    const result = await stmt.bind(userId).all();
    const rows = result.results || result;
    const data = rows.map((row) => ({
      id: row.id,
      user_id: row.user_id,
      related_type: row.related_type,
      related_id: row.related_id,
      record_no: row.related_type === 'requisition' ? row.requisition_no : row.quote_no,
      record_status: row.related_type === 'requisition' ? row.record_status : row.quote_status,
      subscribed: Number(row.subscribed) === 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
    res.json({ status: 'success', data });
  } catch (err) {
    console.error('Get notification subscriptions error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/notifications/subscriptions
 * Upsert subscription. Body: { related_type, related_id, subscribed }
 */
router.post('/subscriptions', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const { related_type, related_id, subscribed } = req.body;

    if (!related_type || !related_id) {
      return res.status(400).json({ status: 'error', message: 'related_type and related_id are required' });
    }
    if (!['requisition', 'quote'].includes(related_type)) {
      return res.status(400).json({ status: 'error', message: 'related_type must be requisition or quote' });
    }

    const sub = subscribed !== undefined ? (subscribed ? 1 : 0) : 1;
    const upsert = await db.prepare(`
      INSERT INTO notification_subscriptions (user_id, related_type, related_id, subscribed)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, related_type, related_id) DO UPDATE SET subscribed = excluded.subscribed, updated_at = CURRENT_TIMESTAMP
    `);
    await upsert.bind(userId, related_type, related_id, sub).run();

    res.json({ status: 'success', message: 'Subscription updated', data: { subscribed: sub === 1 } });
  } catch (err) {
    console.error('Upsert notification subscription error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /api/v1/notifications/subscriptions/:related_type/:related_id
 * Unsubscribe from a record.
 */
router.delete('/subscriptions/:related_type/:related_id', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const { related_type, related_id } = req.params;

    if (!['requisition', 'quote'].includes(related_type)) {
      return res.status(400).json({ status: 'error', message: 'related_type must be requisition or quote' });
    }

    const stmt = await db.prepare(
      'DELETE FROM notification_subscriptions WHERE user_id = ? AND related_type = ? AND related_id = ?'
    );
    await stmt.bind(userId, related_type, related_id).run();

    res.json({ status: 'success', message: 'Unsubscribed' });
  } catch (err) {
    console.error('Delete notification subscription error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

module.exports = router;