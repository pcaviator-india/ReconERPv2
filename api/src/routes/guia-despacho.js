const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { authenticateToken, requirePermission } = require('../middleware/auth');

const router = express.Router();
const MAX_LINES_PER_GUIA = 60;

/**
 * GET /api/v1/guia-despacho/requisitions
 * Lists non-draft requisitions with item counts and site info for selection in Create Guia Despacho.
 */
router.get('/requisitions', authenticateToken, requirePermission('guia_despacho', 'view'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { search, site, status, page = 1, limit = 50 } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const offset = (pageNum - 1) * limitNum;

    const whereClauses = [
      "COALESCE(r.status, '') != 'Draft'",
      "COALESCE(r.requisition_no, '') NOT LIKE 'DRAFT-%'"
    ];
    const params = [];

    if (req.siteFilter) {
      whereClauses.push('COALESCE(r.site, s.name, \'\') = ?');
      params.push(req.siteFilter);
    }
    if (site) {
      whereClauses.push('(COALESCE(r.site, s.name, \'\') = ? OR CAST(r.site_id AS TEXT) = ?)');
      params.push(site, String(site));
    }
    if (status) {
      whereClauses.push('LOWER(COALESCE(r.status, \'\')) = LOWER(?)');
      params.push(status);
    }
    if (search) {
      const term = `%${String(search).trim()}%`;
      whereClauses.push(`(
        r.requisition_no LIKE ?
        OR COALESCE(r.site, s.name, '') LIKE ?
        OR COALESCE(r.requested_by, '') LIKE ?
        OR COALESCE(u.name, '') LIKE ?
        OR EXISTS (
          SELECT 1 FROM requisition_items ri2
          LEFT JOIN products p2 ON p2.id = ri2.product_id
          WHERE ri2.requisition_id = r.id
            AND (
              COALESCE(ri2.geo, p2.geo, '') LIKE ?
              OR COALESCE(ri2.pn, p2.pn, '') LIKE ?
              OR COALESCE(ri2.description_es, p2.description_es, p2.description, '') LIKE ?
            )
        )
      )`);
      params.push(term, term, term, term, term, term, term);
    }

    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

    const listStmt = await db.prepare(`
      SELECT r.id, r.requisition_no, r.site_id,
             COALESCE(NULLIF(r.site, ''), s.name, '') AS site_name,
             r.requested_by,
             COALESCE(u.name, r.requested_by, '') AS requested_by_name,
             r.priority, r.category, r.status, r.notes, r.created_at, r.updated_at,
             (SELECT COUNT(*) FROM requisition_items ri WHERE ri.requisition_id = r.id) AS item_count,
             (SELECT COALESCE(SUM(ri.quantity_requested), 0) FROM requisition_items ri WHERE ri.requisition_id = r.id) AS total_requested
      FROM requisitions r
      LEFT JOIN sites s ON s.id = r.site_id
      LEFT JOIN users u ON u.user_id = r.requested_by
      ${whereSql}
      ORDER BY r.created_at DESC
      LIMIT ? OFFSET ?
    `);

    const countStmt = await db.prepare(`
      SELECT COUNT(*) AS total
      FROM requisitions r
      LEFT JOIN sites s ON s.id = r.site_id
      LEFT JOIN users u ON u.user_id = r.requested_by
      ${whereSql}
    `);

    const [rowsRes, countRes] = await Promise.all([
      listStmt.bind(...params, limitNum, offset).all(),
      countStmt.bind(...params).first()
    ]);

    const total = Number(countRes && countRes.total) || 0;
    res.json({
      status: 'success',
      data: rowsRes.results || rowsRes,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum)
      }
    });
  } catch (err) {
    console.error('GuiaDespacho get requisitions error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/guia-despacho/requisitions/:id/items
 * Returns a requisition's items enriched with product catalog cost, unit, GEO, P/N, and issued/remaining qty.
 */
router.get('/requisitions/:id/items', authenticateToken, requirePermission('guia_despacho', 'view'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const reqParam = req.params.id;

    const reqStmt = await db.prepare(`
      SELECT r.*, COALESCE(NULLIF(r.site, ''), s.name, '') AS site_name,
             s.address AS site_address,
             COALESCE(u.name, r.requested_by, '') AS requested_by_name
      FROM requisitions r
      LEFT JOIN sites s ON s.id = r.site_id
      LEFT JOIN users u ON u.user_id = r.requested_by
      WHERE r.id = ? OR r.requisition_no = ?
      LIMIT 1
    `);
    const requisition = await reqStmt.bind(reqParam, reqParam).first();

    if (!requisition) {
      return res.status(404).json({ status: 'error', message: 'Requisition not found' });
    }

    if (req.siteFilter && requisition.site_name && requisition.site_name !== req.siteFilter) {
      return res.status(403).json({ status: 'error', message: 'Access denied for this site requisition' });
    }

    const itemsStmt = await db.prepare(`
      SELECT ri.id AS requisition_item_id,
             ri.requisition_id,
             COALESCE(ri.product_id, p_id.id, p_geo.id) AS product_id,
             COALESCE(NULLIF(ri.geo, ''), p_id.geo, p_geo.geo, '') AS geo,
             COALESCE(NULLIF(ri.pn, ''), p_id.pn, p_geo.pn, '') AS pn,
             COALESCE(p_id.name, p_geo.name, '') AS product_name,
             COALESCE(p_id.description, p_geo.description, '') AS description,
             COALESCE(NULLIF(ri.description_es, ''), p_id.description_es, p_geo.description_es, p_id.description, p_geo.description, p_id.name, p_geo.name, '') AS description_es,
             COALESCE(p_id.unit, p_geo.unit, 'UN') AS unit,
             COALESCE(p_id.cost, p_geo.cost, 0) AS cost,
             COALESCE(ri.quantity_requested, 0) AS quantity_requested,
             COALESCE(ri.quantity_issued, 0) AS quantity_issued,
             COALESCE(issue_totals.sent_qty, 0) AS movement_issued_qty,
             COALESCE(ri.item_notes, ri.notes, '') AS item_notes,
             ri.status AS item_status
      FROM requisition_items ri
      LEFT JOIN products p_id ON p_id.id = ri.product_id
      LEFT JOIN products p_geo ON p_geo.geo = ri.geo
      LEFT JOIN (
        SELECT requisition_id, UPPER(TRIM(COALESCE(geo, ''))) AS geo_key,
               SUM(COALESCE(qty, quantity, 0)) AS sent_qty
        FROM inventory_movements
        WHERE UPPER(COALESCE(type, '')) = 'ISSUE'
        GROUP BY requisition_id, UPPER(TRIM(COALESCE(geo, '')))
      ) issue_totals
        ON issue_totals.requisition_id = ri.requisition_id
       AND issue_totals.geo_key = UPPER(TRIM(COALESCE(ri.geo, p_id.geo, p_geo.geo, '')))
      WHERE ri.requisition_id = ?
      ORDER BY ri.id ASC
    `);

    const itemsRes = await itemsStmt.bind(requisition.id).all();
    const rawItems = itemsRes.results || itemsRes;

    const items = rawItems.map((it) => {
      const reqQty = Number(it.quantity_requested) || 0;
      const issuedQty = Math.max(Number(it.quantity_issued) || 0, Number(it.movement_issued_qty) || 0);
      const remainingQty = Math.max(0, reqQty - issuedQty);
      return {
        ...it,
        quantity_requested: reqQty,
        issued_qty: issuedQty,
        remaining_qty: remainingQty > 0 ? remainingQty : reqQty
      };
    });

    res.json({
      status: 'success',
      data: {
        requisition,
        items
      }
    });
  } catch (err) {
    console.error('GuiaDespacho get requisition items error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/guia-despacho/logs
 * Lists prepared/emitted Guia Despacho batches for folio tracking and history.
 */
router.get('/logs', authenticateToken, requirePermission('guia_despacho', 'view'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { search, status, page = 1, limit = 50 } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const offset = (pageNum - 1) * limitNum;

    const whereClauses = [];
    const params = [];

    if (status) {
      whereClauses.push('g.status = ?');
      params.push(status);
    }
    if (req.siteFilter) {
      whereClauses.push('g.created_by = ?');
      params.push(req.user.userId);
    }
    if (search) {
      const term = `%${String(search).trim()}%`;
      whereClauses.push(`(
        COALESCE(g.guia_folio, '') LIKE ?
        OR COALESCE(g.requisition_nos, '') LIKE ?
        OR COALESCE(g.rut_receptor, '') LIKE ?
        OR COALESCE(g.razon_social, '') LIKE ?
        OR COALESCE(g.notes, '') LIKE ?
        OR EXISTS (
          SELECT 1 FROM guia_despacho_items gi
          WHERE gi.guia_log_id = g.id
            AND (COALESCE(gi.geo, '') LIKE ? OR COALESCE(gi.pn, '') LIKE ? OR COALESCE(gi.descripcion, '') LIKE ?)
        )
      )`);
      params.push(term, term, term, term, term, term, term, term);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const listStmt = await db.prepare(`
      SELECT g.*, COALESCE(u.name, g.created_by) AS created_by_name
      FROM guia_despacho_logs g
      LEFT JOIN users u ON u.user_id = g.created_by
      ${whereSql}
      ORDER BY g.created_at DESC, g.id DESC
      LIMIT ? OFFSET ?
    `);

    const countStmt = await db.prepare(`
      SELECT COUNT(*) AS total
      FROM guia_despacho_logs g
      ${whereSql}
    `);

    const [rowsRes, countRes] = await Promise.all([
      listStmt.bind(...params, limitNum, offset).all(),
      countStmt.bind(...params).first()
    ]);

    const total = Number(countRes && countRes.total) || 0;
    res.json({
      status: 'success',
      data: rowsRes.results || rowsRes,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum)
      }
    });
  } catch (err) {
    console.error('GuiaDespacho list logs error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/guia-despacho/logs/:id
 * Returns a single Guia Despacho batch log with its line items.
 */
router.get('/logs/:id', authenticateToken, requirePermission('guia_despacho', 'view'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const logStmt = await db.prepare(`
      SELECT g.*, COALESCE(u.name, g.created_by) AS created_by_name
      FROM guia_despacho_logs g
      LEFT JOIN users u ON u.user_id = g.created_by
      WHERE g.id = ?
    `);
    const log = await logStmt.bind(req.params.id).first();

    if (!log) {
      return res.status(404).json({ status: 'error', message: 'Guia Despacho log not found' });
    }

    const itemsStmt = await db.prepare(`
      SELECT * FROM guia_despacho_items
      WHERE guia_log_id = ?
      ORDER BY line_no ASC, id ASC
    `);
    const itemsRes = await itemsStmt.bind(log.id).all();

    res.json({
      status: 'success',
      data: {
        ...log,
        items: itemsRes.results || itemsRes
      }
    });
  } catch (err) {
    console.error('GuiaDespacho get log error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/guia-despacho/logs
 * Saves one or more Guia Despacho batches (enforces <= 60 lines per batch).
 */
router.post('/logs', authenticateToken, requirePermission('guia_despacho', 'edit'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const body = req.body || {};
    const dispatchGroupId = String(body.dispatch_group_id || uuidv4());
    const createdBy = req.user.userId;
    const status = ['draft', 'pending_folio'].includes(body.status) ? body.status : 'pending_folio';

    let batches = Array.isArray(body.batches) ? body.batches : null;
    if (!batches && Array.isArray(body.items)) {
      batches = [];
      for (let i = 0; i < body.items.length; i += MAX_LINES_PER_GUIA) {
        batches.push({
          batch_index: Math.floor(i / MAX_LINES_PER_GUIA) + 1,
          items: body.items.slice(i, i + MAX_LINES_PER_GUIA)
        });
      }
    }

    if (!batches || batches.length === 0) {
      return res.status(400).json({ status: 'error', message: 'At least one item batch is required' });
    }

    for (let i = 0; i < batches.length; i++) {
      const batchItems = batches[i] && batches[i].items;
      if (!Array.isArray(batchItems) || batchItems.length === 0) {
        return res.status(400).json({ status: 'error', message: `Batch ${i + 1} has no items` });
      }
      if (batchItems.length > MAX_LINES_PER_GUIA) {
        return res.status(400).json({
          status: 'error',
          message: `Batch ${i + 1} has ${batchItems.length} items, exceeding the maximum of ${MAX_LINES_PER_GUIA} lines per Guia`
        });
      }
    }

    const totalBatches = batches.length;
    const createdLogs = [];
    const referenciasJson = body.referencias ? JSON.stringify(body.referencias) : null;

    const insertLogStmt = await db.prepare(`
      INSERT INTO guia_despacho_logs (
        dispatch_group_id, batch_index, total_batches, requisition_nos,
        rut_receptor, razon_social, tipo_traslado, referencias_json,
        item_count, status, notes, created_by
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertItemStmt = await db.prepare(`
      INSERT INTO guia_despacho_items (
        guia_log_id, line_no, source_type, source_ref, product_id,
        geo, pn, descripcion, cantidad, unidad, precio, observacion
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (let bIdx = 0; bIdx < totalBatches; bIdx++) {
      const batch = batches[bIdx];
      const batchItems = batch.items;
      const batchNumber = batch.batch_index || (bIdx + 1);

      const reqSet = [];
      batchItems.forEach((it) => {
        if (it.source_type === 'requisition' && it.source_ref && reqSet.indexOf(it.source_ref) === -1) {
          reqSet.push(it.source_ref);
        }
      });
      const reqNosStr = batch.requisition_nos || reqSet.join(', ') || '';

      const logRes = await insertLogStmt.bind(
        dispatchGroupId,
        batchNumber,
        totalBatches,
        reqNosStr,
        String(body.rut_receptor || '').trim(),
        String(body.razon_social || '').trim(),
        String(body.tipo_traslado || '5').trim(),
        referenciasJson,
        batchItems.length,
        status,
        String(body.notes || '').trim(),
        createdBy
      ).run();

      const logId = logRes && logRes.meta ? logRes.meta.last_row_id : null;
      if (!logId) {
        throw new Error('Failed to insert guia_despacho_logs row');
      }

      for (let lineIdx = 0; lineIdx < batchItems.length; lineIdx++) {
        const it = batchItems[lineIdx];
        await insertItemStmt.bind(
          logId,
          it.line_no || (lineIdx + 1),
          it.source_type || 'product',
          it.source_ref || null,
          it.product_id || null,
          it.geo || null,
          it.pn || null,
          String(it.descripcion || '').trim().slice(0, 80) || 'ITEM',
          Number(it.cantidad) || 1,
          String(it.unidad || '1'),
          Number(it.precio) || 0,
          it.observacion || ''
        ).run();
      }

      createdLogs.push({
        id: logId,
        dispatch_group_id: dispatchGroupId,
        batch_index: batchNumber,
        total_batches: totalBatches,
        item_count: batchItems.length,
        requisition_nos: reqNosStr,
        status
      });
    }

    res.status(201).json({
      status: 'success',
      data: {
        dispatch_group_id: dispatchGroupId,
        total_batches: totalBatches,
        logs: createdLogs
      }
    });
  } catch (err) {
    console.error('GuiaDespacho create log error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PATCH /api/v1/guia-despacho/logs/:id/folio
 * Saves or updates the InputSoft Guia No (folio) on a Guia batch record.
 */
router.patch('/logs/:id/folio', authenticateToken, requirePermission('guia_despacho', 'edit'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const logId = req.params.id;
    const { guia_folio, emitted_at, notes } = req.body || {};
    const folio = String(guia_folio || '').trim();

    if (!folio) {
      return res.status(400).json({ status: 'error', message: 'Guia No (folio) is required' });
    }

    const existingStmt = await db.prepare('SELECT id FROM guia_despacho_logs WHERE id = ?');
    const existing = await existingStmt.bind(logId).first();
    if (!existing) {
      return res.status(404).json({ status: 'error', message: 'Guia Despacho log not found' });
    }

    const dupStmt = await db.prepare('SELECT id FROM guia_despacho_logs WHERE guia_folio = ? AND id != ? LIMIT 1');
    const dup = await dupStmt.bind(folio, logId).first();
    if (dup) {
      return res.status(409).json({ status: 'error', message: `Guia No "${folio}" is already assigned to another record (#${dup.id})` });
    }

    const updateStmt = await db.prepare(`
      UPDATE guia_despacho_logs
      SET guia_folio = ?,
          emitted_at = COALESCE(NULLIF(?, ''), CURRENT_TIMESTAMP),
          notes = COALESCE(?, notes),
          status = 'emitted',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);
    await updateStmt.bind(folio, emitted_at || '', notes !== undefined ? String(notes) : null, logId).run();

    const updatedStmt = await db.prepare('SELECT * FROM guia_despacho_logs WHERE id = ?');
    const updated = await updatedStmt.bind(logId).first();

    res.json({
      status: 'success',
      data: updated
    });
  } catch (err) {
    console.error('GuiaDespacho save folio error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /api/v1/guia-despacho/logs/:id
 * Deletes a draft or pending_folio log (emitted logs require admin role).
 */
router.delete('/logs/:id', authenticateToken, requirePermission('guia_despacho', 'edit'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const existing = await (await db.prepare('SELECT id, status, created_by FROM guia_despacho_logs WHERE id = ?')).bind(req.params.id).first();
    if (!existing) {
      return res.status(404).json({ status: 'error', message: 'Guia Despacho log not found' });
    }

    const userRole = String(req.user.role || '').toLowerCase();
    if (existing.status === 'emitted' && userRole !== 'admin') {
      return res.status(403).json({ status: 'error', message: 'Only admin can delete an emitted Guia record' });
    }

    await (await db.prepare('DELETE FROM guia_despacho_logs WHERE id = ?')).bind(req.params.id).run();
    res.json({ status: 'success', message: 'Guia log deleted' });
  } catch (err) {
    console.error('GuiaDespacho delete log error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

module.exports = router;
