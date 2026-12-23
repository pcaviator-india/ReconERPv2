const express = require('express');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const { notifyQuoteEvent, autoSubscribeEmails, parseEmails } = require('../utils/notifications');

/**
 * GET /api/v1/quotes
 * Query params: status, requisition_id, page, limit
 * Note: Site users (role=user with assigned scope) only see quotes for their site.
 */
router.get('/', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userRole = req.user && req.user.role ? String(req.user.role).toLowerCase() : '';
    const userSite = req.user && req.user.site ? req.user.site : null;

    console.log('[quotes GET] db:', !!db, 'user:', req.user?.userId, 'role:', userRole, 'site:', userSite);

    const { status, requisition_id, page = 1, limit = 50 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let whereClauses = [];
    let params = [];

    if (status) {
      whereClauses.push('q.status = ?');
      params.push(status);
    }
    if (requisition_id) {
      whereClauses.push('q.requisition_id = ?');
      params.push(requisition_id);
    }

    // Site User role: enforce site isolation via permissions table
    if (userRole !== 'admin' && userRole !== 'manager' && userRole !== 'office') {
      try {
        const permStmt = await db.prepare('SELECT site_scope FROM role_permissions WHERE role_id = ? AND module_key = ?');
        const perm = await permStmt.bind(userRole, 'quote_mgmt').first();
        if (perm && perm.site_scope === 'assigned' && userSite) {
          whereClauses.push('q.site = ?');
          params.push(userSite);
        }
      } catch (pe) {
        if (userSite) { whereClauses.push('q.site = ?'); params.push(userSite); }
      }
    }

    if (status) {
      whereClauses.push('q.status = ?');
      params.push(status);
    }
    if (requisition_id) {
      whereClauses.push('q.requisition_id = ?');
      params.push(requisition_id);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const stmt = await db.prepare(`
      SELECT q.*, r.requisition_no, r.site as req_site, r.pdf_url as req_pdf_url,
             r.created_at as req_created_at, r.updated_at as req_updated_at,
             r.requested_by as req_requested_by, r.last_modified_by as req_last_modified_by,
             r.last_modified_date as req_last_modified_date, r.mod_count as req_mod_count,
             s.name as supplier_name, u.name as created_by_name,
             COALESCE((
               SELECT json_group_array(json_object(
                 'id', qi.id,
                 'quote_id', qi.quote_id,
                 'quote_no', q.quote_no,
                 'product_id', qi.product_id,
                 'sub_category', qi.sub_category,
                 'geo', qi.geo,
                 'pn', COALESCE(NULLIF(qi.pn, ''), p.pn, ri.pn),
                 'description_es', COALESCE(NULLIF(qi.description_es, ''), p.description_es, ri.description_es),
                 'description_en', qi.description_en,
                 'quantity', qi.quantity,
                 'approved_qty', qi.approved_qty,
                 'received_qty', qi.received_qty,
                 'despatched_qty', COALESCE(qi.despatched_qty, 0),
                 'unit_price', qi.unit_price,
                 'total_price', qi.total_price,
                 'discount_pct', qi.discount_pct,
                 'freight', qi.freight,
                 'supplier', qi.supplier,
                 'supplier_quote_no', COALESCE(NULLIF(qi.supplier_quote_no, ''), q.ref_cotiz),
                 'quoted_doc_url', COALESCE(NULLIF(qi.quoted_doc_url, ''), q.quoted_doc_url),
                 'currency', q.currency,
                 'exchange_rate', q.exchange_rate,
                 'status', COALESCE(NULLIF(qi.status, ''), q.status),
                 'category', qi.category,
                 'item_notes', COALESCE(ri.item_notes, ''),
                 'supplier_notes', COALESCE(ri.supplier_notes, ''),
                 'images', COALESCE(ri.images, ''),
                 'created_at', qi.created_at
               ))
               FROM quote_items qi
               LEFT JOIN products p ON p.geo = qi.geo
               LEFT JOIN requisition_items ri
                 ON ri.requisition_id = q.requisition_id AND ri.geo = qi.geo
               WHERE qi.quote_id = q.id
             ), '[]') as items_json
      FROM quotes q
      LEFT JOIN requisitions r ON q.requisition_id = r.id
      LEFT JOIN suppliers s ON q.supplier_id = s.id
      LEFT JOIN users u ON q.created_by = u.user_id
      ${whereSql}
      ORDER BY q.updated_at DESC, q.id DESC
      LIMIT ? OFFSET ?
    `);

    const countStmt = await db.prepare(`
      SELECT COUNT(*) as total FROM quotes q ${whereSql}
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
    console.error('Get quotes error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error', detail: err.message });
  }
});

/**
 * GET /api/v1/quotes/:id
 */
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const quoteStmt = await db.prepare(`
      SELECT q.*, r.requisition_no, r.site as req_site, s.name as supplier_name, u.name as created_by_name
      FROM quotes q
      LEFT JOIN requisitions r ON q.requisition_id = r.id
      LEFT JOIN suppliers s ON q.supplier_id = s.id
      LEFT JOIN users u ON q.created_by = u.user_id
      WHERE q.id = ?
    `);

    const itemsStmt = await db.prepare(`
      SELECT qi.*, p.geo as product_geo, p.description as product_description, p.unit
      FROM quote_items qi
      LEFT JOIN products p ON qi.product_id = p.id
      WHERE qi.quote_id = ?
      ORDER BY qi.id
    `);

    const [quote, items] = await Promise.all([
      quoteStmt.bind(req.params.id).first(),
      itemsStmt.bind(req.params.id).all()
    ]);

    if (!quote) {
      return res.status(404).json({ status: 'error', message: 'Quote not found' });
    }

    res.json({
      status: 'success',
      data: {
        ...quote,
        items: items.results || items
      }
    });
  } catch (err) {
    console.error('Get quote error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/quotes
 * Create quote with items
 */
router.post('/', authenticateToken, async (req, res) => {
  try {
    const { requisition_id, supplier_id, notes, items, emails } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ status: 'error', message: 'Quote items are required' });
    }

    const db = req.app.locals.db;
    const quoteId = uuidv4();
    const userId = req.user.userId;
    const requisition = requisition_id
      ? await db.prepare('SELECT emails FROM requisitions WHERE id = ?').bind(requisition_id).first()
      : null;
    const relatedEmails = parseEmails([
      emails,
      requisition ? requisition.emails : '',
    ].filter(Boolean).join(',')).join(', ');

    const countStmt = await db.prepare('SELECT COUNT(*) as count FROM quotes');
    const countResult = await countStmt.first();
    const quoteNo = `QT-${String(countResult.count + 1).padStart(6, '0')}`;

    const insertQuote = await db.prepare(`
      INSERT INTO quotes (id, quote_no, requisition_id, supplier_id, created_by, notes, status, emails)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `);

    await insertQuote.bind(quoteId, quoteNo, requisition_id || null, supplier_id || null, userId, notes || '', relatedEmails || null).run();

    const insertItem = await db.prepare(`
      INSERT INTO quote_items (quote_id, product_id, quantity, unit_price, total_price, status)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const item of items) {
      await insertItem.bind(
        quoteId,
        item.product_id,
        item.quantity,
        item.unit_price,
        item.total_price,
        item.status || 'Pending'
      ).run();
    }

    // --- Notifications: create + auto-subscribe related emails ---
    try {
      const quoteRecord = {
        id: quoteId,
        quote_no: quoteNo,
        emails: relatedEmails,
        created_by: userId,
      };
      await notifyQuoteEvent(db, req.app.locals, quoteRecord, 'created', userId);
      const emailList = parseEmails(relatedEmails);
      if (emailList.length > 0) {
        await autoSubscribeEmails(db, emailList, 'quote', quoteId);
      }
    } catch (nErr) {
      console.error('Quote notification error:', nErr.message);
    }

    res.status(201).json({
      status: 'success',
      data: { id: quoteId, quote_no: quoteNo },
      message: 'Quote created successfully'
    });
  } catch (err) {
    console.error('Create quote error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/quotes/:id/status
 * Update quote status
 * Site Users: Can only set status to 'Received'/'Partial Received' and only when current status is 'Despatched'
 */
router.put('/:id/status', authenticateToken, async (req, res) => {
  try {
    const { status } = req.body;
    const db = req.app.locals.db;
    const userRole = req.user && req.user.role ? String(req.user.role).toLowerCase() : '';
    const userSite = req.user && req.user.site ? req.user.site : null;

    // Check the current quote status first
    const quoteStmt = await db.prepare('SELECT * FROM quotes WHERE id = ?');
    const currentQuote = await quoteStmt.bind(req.params.id).first();

    if (!currentQuote) {
      return res.status(404).json({ status: 'error', message: 'Quote not found' });
    }

    // Site User gate: can only receive a Despatched quote for their own site
    if (userRole !== 'admin' && userRole !== 'manager' && userRole !== 'office') {
      const allowedReceiveStatuses = ['Received', 'Partial Received', 'Final Received'];
      if (!allowedReceiveStatuses.includes(status)) {
        return res.status(403).json({ status: 'error', message: 'Site users can only mark quotes as Received' });
      }
      if (currentQuote.status !== 'Despatched') {
        return res.status(403).json({ status: 'error', message: 'Quote must be Despatched before it can be received' });
      }
      if (userSite && currentQuote.site && currentQuote.site !== userSite) {
        return res.status(403).json({ status: 'error', message: 'You can only receive quotes for your assigned site' });
      }
    }

    const stmt = await db.prepare(`
      UPDATE quotes SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `);

    await stmt.bind(status, req.params.id).run();

    // --- Notifications on status transition ---
    try {
      const newRecord = { ...currentQuote, status };
      const newStatus = String(status || '').toLowerCase();
      const oldStatus = String(currentQuote.status || '').toLowerCase();
      let event = null;
      if (newStatus === 'approved' && oldStatus !== 'approved') event = 'approved';
      else if (newStatus === 'despatched' && oldStatus !== 'despatched') event = 'despatched';
      else if (newStatus === 'quoted' && oldStatus !== 'quoted') event = 'sent';
      else if (newStatus === 'received' && oldStatus !== 'received') event = 'received';
      else if (newStatus === 'partial received' && oldStatus !== 'partial received') event = 'received';
      else if (newStatus === 'final received' && oldStatus !== 'final received') event = 'final_received';
      if (event) {
        await notifyQuoteEvent(db, req.app.locals, newRecord, event, req.user.userId);
      }
    } catch (nErr) {
      console.error('Quote status notification error:', nErr.message);
    }

    res.json({
      status: 'success',
      message: `Quote status updated to ${status}`
    });
  } catch (err) {
    console.error('Update quote status error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/quotes/:id/receive
 * Dedicated receive endpoint: Site users mark a Despatched quote as Received (full or partial)
 * Body: { items: [{ quote_item_id, received_qty, notes }], receive_type: 'full'|'partial' }
 */
router.put('/:id/receive', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userRole = req.user && req.user.role ? String(req.user.role).toLowerCase() : '';
    const userSite = req.user && req.user.site ? req.user.site : null;
    const { items, receive_type } = req.body;

    // Load quote
    const quoteStmt = await db.prepare('SELECT * FROM quotes WHERE id = ?');
    const quote = await quoteStmt.bind(req.params.id).first();

    if (!quote) {
      return res.status(404).json({ status: 'error', message: 'Quote not found' });
    }

    // Enforce Despatched gate for site users
    if (userRole !== 'admin' && userRole !== 'manager' && userRole !== 'office') {
      if (quote.status !== 'Despatched') {
        return res.status(403).json({ status: 'error', message: 'Quote must be Despatched before receiving' });
      }
      if (userSite && quote.site && quote.site !== userSite) {
        return res.status(403).json({ status: 'error', message: 'Access denied: This quote belongs to a different site' });
      }
    }

    // Update individual item received quantities (preserving despatched_qty before overwriting received_qty)
    if (Array.isArray(items) && items.length > 0) {
      const updateItem = await db.prepare(`
        UPDATE quote_items
        SET despatched_qty = COALESCE(NULLIF(despatched_qty, 0), NULLIF(received_qty, 0), NULLIF(approved_qty, 0), quantity),
            received_qty = ?,
            status = COALESCE(?, status),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND quote_id = ?
      `);
      const nextItemStatus = receive_type === 'partial' ? 'Received' : 'Final Received';
      for (const item of items) {
        if (item.quote_item_id && item.received_qty !== undefined) {
          await updateItem.bind(item.received_qty, nextItemStatus, item.quote_item_id, req.params.id).run();
        }
      }
    }

    // Set quote status
    const newStatus = receive_type === 'partial' ? 'Partial Received' : 'Final Received';
    const updateQuote = await db.prepare(`
      UPDATE quotes SET status = ?, last_modified_by = ?, last_modified_date = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `);
    await updateQuote.bind(newStatus, req.user.email || req.user.userId, req.params.id).run();

    // --- Notification: receive / final_received ---
    try {
      const event = newStatus === 'Partial Received' ? 'received' : 'final_received';
      await notifyQuoteEvent(db, req.app.locals, quote, event, req.user.userId);
    } catch (nErr) {
      console.error('Quote receive notification error:', nErr.message);
    }

    res.json({
      status: 'success',
      message: `Quote marked as ${newStatus}`,
      data: { quote_id: req.params.id, new_status: newStatus }
    });
  } catch (err) {
    console.error('Quote receive error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/quotes/:id/short-close
 * Close shortfall when supplier or dispatch will not fulfill remainder.
 * Sets approved_qty = received_qty so shortfall drops to 0 and closes the delivery.
 */
router.put('/:id/short-close', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { items, reason } = req.body || {};

    const quoteStmt = await db.prepare('SELECT * FROM quotes WHERE id = ?');
    const quote = await quoteStmt.bind(req.params.id).first();
    if (!quote) return res.status(404).json({ status: 'error', message: 'Quote not found' });

    if (Array.isArray(items) && items.length > 0) {
      const closeStmt = await db.prepare(`
        UPDATE quote_items
        SET approved_qty = received_qty,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND quote_id = ?
      `);
      for (const it of items) {
        if (it.quote_item_id) {
          await closeStmt.bind(it.quote_item_id, req.params.id).run();
        }
      }
    } else {
      await (await db.prepare(`
        UPDATE quote_items
        SET approved_qty = received_qty,
            updated_at = CURRENT_TIMESTAMP
        WHERE quote_id = ? AND received_qty > 0 AND received_qty < approved_qty
      `)).bind(req.params.id).run();
    }

    const note = reason ? ` [Shortfall closed: ${reason}]` : ' [Shortfall closed remainder]';
    await (await db.prepare(`
      UPDATE quotes
      SET status = 'Final Received',
          notes = COALESCE(notes, '') || ?,
          last_modified_by = ?,
          last_modified_date = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `)).bind(note, req.user.email || req.user.userId, req.params.id).run();

    // --- Notification: short-close => final_received ---
    try {
      await notifyQuoteEvent(db, req.app.locals, quote, 'final_received', req.user.userId);
    } catch (nErr) {
      console.error('Quote short-close notification error:', nErr.message);
    }

    res.json({ status: 'success', message: 'Short delivery closed successfully' });
  } catch (err) {
    console.error('Short close error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /api/v1/quotes/:id
 */
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const oldStmt = await db.prepare('SELECT * FROM quotes WHERE id = ?');
    const oldQuote = await oldStmt.bind(req.params.id).first();

    const stmt = await db.prepare('DELETE FROM quotes WHERE id = ?');
    await stmt.bind(req.params.id).run();

    if (oldQuote) {
      try {
        await notifyQuoteEvent(db, req.app.locals, oldQuote, 'deleted', req.user.userId);
      } catch (nErr) {
        console.error('Quote delete notification error:', nErr.message);
      }
    }

    res.json({ status: 'success', message: 'Quote deleted successfully' });
  } catch (err) {
    console.error('Delete quote error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

module.exports = router;