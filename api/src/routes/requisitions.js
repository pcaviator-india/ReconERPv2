const express = require('express');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const { nextRequisitionNumber, resolveSiteSuffix } = require('../utils/requisition-number');
const { notifyRequisitionEvent, autoSubscribeEmails } = require('../utils/notifications');

/**
 * GET /api/v1/requisitions
 * Query params: status, site, requested_by, page, limit
 * Note: If the user role has site_scope = 'assigned', results are auto-filtered to their site.
 */
router.get('/', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userRole = req.user && req.user.role ? String(req.user.role).toLowerCase() : '';
    const userSite = req.user && req.user.site ? req.user.site : null;

    const { status, site, requested_by, page = 1, limit = 50 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let whereClauses = [];
    let params = [];

    if (status) {
      whereClauses.push('r.status = ?');
      params.push(status);
    }
    if (site) {
      whereClauses.push('r.site_id = ?');
      params.push(site);
    }
    if (requested_by) {
      whereClauses.push('r.requested_by = ?');
      params.push(requested_by);
    }

    // Site User role: enforce site isolation via permissions table
    if (userRole !== 'admin' && userRole !== 'manager' && userRole !== 'office') {
      try {
        const permStmt = await db.prepare('SELECT site_scope FROM role_permissions WHERE role_id = ? AND module_key = ?');
        const perm = await permStmt.bind(userRole, 'req_view').first();
        if (perm && perm.site_scope === 'assigned' && userSite) {
          whereClauses.push('r.site = ?');
          params.push(userSite);
        }
      } catch (pe) {
        // Fallback: if role not found in permissions, restrict to site
        if (userSite) { whereClauses.push('r.site = ?'); params.push(userSite); }
      }
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const stmt = await db.prepare(`
      SELECT r.*, u.name as requested_by_name, u.user_id as requested_by_uid
      FROM requisitions r
      LEFT JOIN users u ON r.requested_by = u.user_id
      ${whereSql}
      ORDER BY r.created_at DESC
      LIMIT ? OFFSET ?
    `);

    const countStmt = await db.prepare(`
      SELECT COUNT(*) as total FROM requisitions r ${whereSql}
    `);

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
    console.error('Get requisitions error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/requisitions/:id
 * Get single requisition with items
 */
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const reqStmt = await db.prepare(`
      SELECT r.*, u.name as requested_by_name, u.user_id as requested_by_uid
      FROM requisitions r
      LEFT JOIN users u ON r.requested_by = u.user_id
      WHERE r.id = ?
    `);

    const itemsStmt = await db.prepare(`
      SELECT ri.*, p.geo, p.description, p.name, p.unit
      FROM requisition_items ri
      LEFT JOIN products p ON ri.product_id = p.id
      WHERE ri.requisition_id = ?
      ORDER BY ri.id
    `);

    const [requisition, items] = await Promise.all([
      reqStmt.bind(req.params.id).first(),
      itemsStmt.bind(req.params.id).all()
    ]);

    if (!requisition) {
      return res.status(404).json({ status: 'error', message: 'Requisition not found' });
    }

    res.json({
      status: 'success',
      data: {
        ...requisition,
        items: items.results || items
      }
    });
  } catch (err) {
    console.error('Get requisition error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/requisitions
 * Create new requisition with items
 */
router.post('/', authenticateToken, async (req, res) => {
  try {
    const { site_id, site: requestedSite, priority, notes, items, category: requestedCategory, emails } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ status: 'error', message: 'Requisition items are required' });
    }

    const db = req.app.locals.db;
    const requisitionId = uuidv4();
    const userId = req.user.userId;
    const siteLookup = String(requestedSite || '').trim();
    const siteRow = site_id != null && String(site_id).trim() !== ''
      ? await db.prepare(`
          SELECT id, name, site_id, code, suffix
          FROM sites
          WHERE id = ?
             OR lower(trim(site_id)) = lower(trim(?))
             OR lower(trim(name)) = lower(trim(?))
             OR lower(trim(code)) = lower(trim(?))
             OR lower(trim(suffix)) = lower(trim(?))
          ORDER BY active DESC, id ASC
          LIMIT 1
        `).bind(site_id, String(site_id), String(site_id), String(site_id), String(site_id)).first()
      : (siteLookup
          ? await db.prepare(`
              SELECT id, name, site_id, code, suffix
              FROM sites
              WHERE lower(trim(name)) = lower(trim(?))
                 OR lower(trim(site_id)) = lower(trim(?))
                 OR lower(trim(code)) = lower(trim(?))
                 OR lower(trim(suffix)) = lower(trim(?))
              ORDER BY active DESC, id ASC
              LIMIT 1
            `).bind(siteLookup, siteLookup, siteLookup, siteLookup).first()
          : null);
    const firstItem = items[0] || {};
    let category = String(
      requestedCategory || firstItem.category || firstItem.category_name || ''
    ).trim();
    if (!category && firstItem.product_id) {
      const categoryRow = await db.prepare(`
        SELECT c.name
        FROM products p
        LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.id = ?
      `).bind(firstItem.product_id).first();
      category = categoryRow && categoryRow.name ? String(categoryRow.name).trim() : '';
    }
    if (!category) category = 'General';

    const insertReq = await db.prepare(`
      INSERT INTO requisitions (id, requisition_no, site_id, site, requested_by, priority, notes, status, category, emails)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `);

    const requisitionNo = await nextRequisitionNumber(
      db,
      resolveSiteSuffix(siteRow),
      category
    );

    await insertReq.bind(
      requisitionId,
      requisitionNo,
      siteRow ? siteRow.id : (site_id || null),
      siteRow ? siteRow.name : siteLookup,
      userId,
      priority || 'normal',
      notes || '',
      category,
      emails || null
    ).run();

    const insertItem = await db.prepare(`
      INSERT INTO requisition_items (requisition_id, product_id, quantity_requested, original_quantity, notes)
      VALUES (?, ?, ?, ?, ?)
    `);

    for (const item of items) {
      const q = Number(item.quantity_requested || item.cant || 0);
      await insertItem.bind(requisitionId, item.product_id, q, q, item.notes || '').run();
    }

    // --- Notifications: create + auto-subscribe related emails ---
    try {
      const reqRecord = {
        id: requisitionId,
        requisition_no: requisitionNo,
        emails,
        created_by: userId,
      };
      await notifyRequisitionEvent(db, req.app.locals, reqRecord, 'created', userId);
      if (emails) {
        await autoSubscribeEmails(db, emails, 'requisition', requisitionId);
      }
    } catch (nErr) {
      console.error('Requisition notification error:', nErr.message);
    }

    res.status(201).json({
      status: 'success',
      data: {
        id: requisitionId,
        requisition_no: requisitionNo
      },
      message: 'Requisition created successfully'
    });
  } catch (err) {
    console.error('Create requisition error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/requisitions/:id
 * Update requisition status
 */
router.put('/:id', authenticateToken, async (req, res) => {
  try {
    const { status, notes, emails } = req.body;
    const db = req.app.locals.db;

    // Fetch old row to detect status transitions / edits
    const oldStmt = await db.prepare('SELECT * FROM requisitions WHERE id = ?');
    const oldReq = await oldStmt.bind(req.params.id).first();

    const updateFields = [];
    const updateParams = [];
    if (status !== undefined) { updateFields.push('status = ?'); updateParams.push(status); }
    if (notes !== undefined) { updateFields.push('notes = ?'); updateParams.push(notes); }
    if (emails !== undefined) { updateFields.push('emails = ?'); updateParams.push(emails); }
    updateFields.push('updated_at = CURRENT_TIMESTAMP');
    updateParams.push(req.params.id);

    const stmt = await db.prepare(`
      UPDATE requisitions
      SET ${updateFields.join(', ')}
      WHERE id = ?
    `);

    await stmt.bind(...updateParams).run();

    // --- Notifications on status transition / edit ---
    if (oldReq) {
      try {
        const newRecord = {
          ...oldReq,
          ...(status !== undefined ? { status } : {}),
          ...(notes !== undefined ? { notes } : {}),
          ...(emails !== undefined ? { emails } : {}),
        };
        const newStatus = status !== undefined ? String(status).toLowerCase() : String(oldReq.status || '').toLowerCase();
        const oldStatus = String(oldReq.status || '').toLowerCase();
        if (newStatus === 'approved' && oldStatus !== 'approved') {
          await notifyRequisitionEvent(db, req.app.locals, newRecord, 'approved', req.user.userId);
        } else if (
          oldStatus !== newStatus ||
          String(oldReq.notes || '') !== String(notes !== undefined ? notes : oldReq.notes || '') ||
          String(oldReq.emails || '') !== String(emails !== undefined ? emails : oldReq.emails || '')
        ) {
          await notifyRequisitionEvent(db, req.app.locals, newRecord, 'edited', req.user.userId);
        }
      } catch (nErr) {
        console.error('Requisition update notification error:', nErr.message);
      }
    }

    res.json({
      status: 'success',
      message: 'Requisition updated successfully'
    });
  } catch (err) {
    console.error('Update requisition error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /api/v1/requisitions/:id
 */
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;

    // Capture old row (emails) before deleting, to notify related users
    const oldStmt = await db.prepare(`
      SELECT r.*, s.name AS site_name, s.site_id AS site_code_id, s.code AS site_code
      FROM requisitions r
      LEFT JOIN sites s ON s.id = r.site_id
      WHERE r.id = ?
    `);
    const oldReq = await oldStmt.bind(req.params.id).first();

    if (oldReq && (String(oldReq.status || '').toLowerCase() === 'draft' || String(oldReq.requisition_no || '').startsWith('DRAFT-'))) {
      const userRole = String((req.user && req.user.role) || '').trim().toLowerCase();
      const userSite = String((req.user && req.user.site) || '').trim().toLowerCase();
      const isAdminOrGm = userRole === 'admin' || userRole === 'administrator' || userRole.includes('admin') || userRole === 'gm';
      if (!isAdminOrGm) {
        const lookupRole = userRole === 'operator' ? 'user' : userRole;
        let canEdit = userRole !== 'driver';
        let allSites = userRole === 'manager' || userRole === 'office';
        try {
          const perm = await db.prepare(
            'SELECT can_edit, site_scope FROM role_permissions WHERE role_id = ? AND module_key = ?'
          ).bind(lookupRole, 'req_create').first();
          if (perm) {
            canEdit = Boolean(perm.can_edit);
            allSites = String(perm.site_scope || '').toLowerCase() === 'all';
          }
        } catch (pe) { /* fallback above */ }
        if (!canEdit) {
          return res.status(403).json({ status: 'error', message: 'Permission denied: you cannot delete drafts.' });
        }
        if (!allSites) {
          const matchesSite = Boolean(userSite) && [oldReq.site, oldReq.site_name, oldReq.site_code_id, oldReq.site_code]
            .some((c) => String(c || '').trim().toLowerCase() === userSite);
          if (!matchesSite) {
            return res.status(403).json({ status: 'error', message: 'Permission denied: you can only delete drafts for your assigned site.' });
          }
        }
      }
    }

    const stmt = await db.prepare('DELETE FROM requisitions WHERE id = ?');
    await stmt.bind(req.params.id).run();

    // --- Notification: requisition deleted ---
    if (oldReq) {
      try {
        await notifyRequisitionEvent(db, req.app.locals, oldReq, 'deleted', req.user.userId);
      } catch (nErr) {
        console.error('Requisition delete notification error:', nErr.message);
      }
    }

    res.json({ status: 'success', message: 'Requisition deleted successfully' });
  } catch (err) {
    console.error('Delete requisition error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

module.exports = router;
