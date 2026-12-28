const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { authenticateToken, requirePermission } = require('../middleware/auth');

const router = express.Router();
const MAX_LINES_PER_GUIA = 60;

async function findSite(db, siteId, siteName) {
  if (siteId !== null && siteId !== undefined && siteId !== '') {
    const numId = parseInt(siteId, 10);
    if (!isNaN(numId) && numId > 0) {
      const byId = await (await db.prepare('SELECT id, name FROM sites WHERE id = ? LIMIT 1')).bind(numId).first();
      if (byId) return byId;
    }
  }
  const cleanName = String(siteName || '').trim();
  if (cleanName) {
    const byName = await (await db.prepare('SELECT id, name FROM sites WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1')).bind(cleanName).first();
    if (byName) return byName;
  }
  return null;
}

async function getStoreSite(db) {
  const exact = await (await db.prepare("SELECT id, name FROM sites WHERE LOWER(TRIM(name)) = 'store' LIMIT 1")).first();
  if (exact) return exact;
  return await (await db.prepare("SELECT id, name FROM sites WHERE LOWER(name) LIKE '%store%' OR LOWER(name) LIKE '%bodega%' ORDER BY id ASC LIMIT 1")).first();
}

function normalizeSiteMatch(val) {
  return String(val || '').trim().toLowerCase();
}

async function syncQuotesForGuiaDispatch(db, logId) {
  const itemsRes = await (await db.prepare(`
    SELECT source_ref, geo, SUM(COALESCE(cantidad, 0)) AS sent_qty
    FROM guia_despacho_items
    WHERE guia_log_id = ? AND source_type = 'requisition'
      AND TRIM(COALESCE(source_ref, '')) != ''
      AND TRIM(COALESCE(geo, '')) != ''
    GROUP BY source_ref, UPPER(TRIM(COALESCE(geo, '')))
  `)).bind(logId).all();
  const reqItems = itemsRes.results || itemsRes || [];
  if (!reqItems.length) return 0;

  const affectedQuoteIds = new Set();
  let updatedCount = 0;

  for (const ri of reqItems) {
    const reqNo = String(ri.source_ref || '').trim();
    const geoKey = String(ri.geo || '').trim().toUpperCase();
    const sentQty = Number(ri.sent_qty) || 0;
    if (!reqNo || !geoKey) continue;

    const matchingRes = await (await db.prepare(`
      SELECT qi.id, qi.quote_id, qi.status, COALESCE(qi.despatched_qty, 0) AS despatched_qty
      FROM quote_items qi
      JOIN quotes q ON q.id = qi.quote_id
      JOIN requisitions r
        ON q.requisition_id = r.id
        OR q.requisition_id = r.requisition_no
        OR TRIM(COALESCE(q.ref_id, '')) = r.requisition_no
        OR (q.ref_id LIKE '%,%' AND ',' || REPLACE(q.ref_id, ' ', '') || ',' LIKE '%,' || r.requisition_no || ',%')
      WHERE UPPER(TRIM(r.requisition_no)) = UPPER(?)
        AND UPPER(TRIM(COALESCE(qi.geo, ''))) = ?
        AND LOWER(TRIM(COALESCE(q.status, ''))) != 'deleted'
        AND LOWER(TRIM(COALESCE(qi.status, ''))) NOT IN ('deleted', 'not quoted')
    `)).bind(reqNo, geoKey).all();

    const matches = matchingRes.results || matchingRes || [];
    for (const qi of matches) {
      const st = String(qi.status || '').trim().toLowerCase();
      // Never downgrade Final Received or Partial Received back to Despatched
      const nextStatus = (st === 'final received' || st === 'partial received') ? qi.status : 'Despatched';
      const nextDespQty = Math.max(Number(qi.despatched_qty) || 0, sentQty);
      await (await db.prepare(`
        UPDATE quote_items
        SET status = ?, despatched_qty = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `)).bind(nextStatus, nextDespQty, qi.id).run();
      affectedQuoteIds.add(qi.quote_id);
      updatedCount++;
    }
  }

  for (const quoteId of affectedQuoteIds) {
    const q = await (await db.prepare('SELECT id, status FROM quotes WHERE id = ?')).bind(quoteId).first();
    if (!q) continue;
    const qStatus = String(q.status || '').trim().toLowerCase();
    if (qStatus === 'final received' || qStatus === 'partial received' || qStatus === 'deleted') continue;

    const allItemsRes = await (await db.prepare(`
      SELECT status FROM quote_items
      WHERE quote_id = ? AND LOWER(TRIM(COALESCE(status, ''))) NOT IN ('deleted', 'not quoted')
    `)).bind(quoteId).all();
    const allItems = allItemsRes.results || allItemsRes || [];
    if (allItems.length > 0 && allItems.every((x) => {
      const s = String(x.status || '').trim().toLowerCase();
      return s === 'despatched' || s === 'partial received' || s === 'final received';
    })) {
      await (await db.prepare("UPDATE quotes SET status = 'Despatched', updated_at = CURRENT_TIMESTAMP WHERE id = ?")).bind(quoteId).run();
    }
  }

  return updatedCount;
}

async function createSiteTransferForCatalogItems(db, log, folio, emittedAt, userId) {
  if (log.site_transfer_id) return log.site_transfer_id;

  const catalogRes = await (await db.prepare(`
    SELECT gi.*, COALESCE(p.cost, 0) AS catalog_cost
    FROM guia_despacho_items gi
    LEFT JOIN products p ON p.id = gi.product_id
    WHERE gi.guia_log_id = ?
      AND COALESCE(gi.source_type, 'product') != 'requisition'
      AND gi.product_id IS NOT NULL
  `)).bind(log.id).all();
  const catalogItems = catalogRes.results || catalogRes || [];
  if (!catalogItems.length) return null;

  const fromSite = await findSite(db, log.source_site_id, log.source_site);
  const toSite = await findSite(db, log.target_site_id, log.target_site);
  if (!fromSite || !toSite || fromSite.id === toSite.id) return null;

  // Ensure unique despatch_no in site_transfers
  const existingTransfer = await (await db.prepare('SELECT id FROM site_transfers WHERE despatch_no = ? LIMIT 1')).bind(folio).first();
  if (existingTransfer) {
    await (await db.prepare('UPDATE guia_despacho_logs SET site_transfer_id = ? WHERE id = ?')).bind(existingTransfer.id, log.id).run();
    return existingTransfer.id;
  }

  const transferNo = `TRF-GD-${folio}-${Date.now().toString().slice(-4)}`;
  const despatchDate = emittedAt || new Date().toISOString();

  const trRes = await (await db.prepare(`
    INSERT INTO site_transfers (
      transfer_no, from_site_id, to_site_id, start_date, despatch_no,
      status, created_by, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'despatched', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `)).bind(
    transferNo,
    fromSite.id,
    toSite.id,
    despatchDate,
    folio,
    userId,
    `Auto-created from Guía Despacho #${folio}`
  ).run();

  const transferId = trRes && trRes.meta ? trRes.meta.last_row_id : null;
  if (!transferId) return null;

  for (const item of catalogItems) {
    const qtySent = Math.max(0, Number(item.cantidad) || 0);
    if (qtySent <= 0) continue;

    const srcStock = await (await db.prepare(
      'SELECT id, quantity, available_qty FROM stock WHERE item_id = ? AND site_id = ? AND is_active = 1 LIMIT 1'
    )).bind(item.product_id, fromSite.id).first();

    // Store real catalog cost internally on site_transfer_items (never exposed to site users)
    const unitCost = Number(item.catalog_cost) || 0;

    await (await db.prepare(`
      INSERT INTO site_transfer_items (
        transfer_id, item_id, stock_id, quantity_sent, quantity_received,
        quantity_discrepancy, unit_cost, notes
      ) VALUES (?, ?, ?, ?, 0, ?, ?, ?)
    `)).bind(
      transferId,
      item.product_id,
      srcStock ? srcStock.id : null,
      qtySent,
      qtySent,
      unitCost,
      item.observacion || `Guía #${folio}`
    ).run();

    // Deduct stock at source site when stock record exists
    if (srcStock) {
      await (await db.prepare(
        'UPDATE stock SET quantity = MAX(0, quantity - ?), available_qty = MAX(0, available_qty - ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?'
      )).bind(qtySent, qtySent, srcStock.id).run();
    }

    await (await db.prepare(`
      INSERT INTO stock_ledger (
        item_id, location_type, location_id, qty_change, transaction_type,
        reference_id, reference_type, comments, user_name, created_at
      ) VALUES (?, 'site', ?, ?, 'transfer_out', ?, 'site_transfer', ?, ?, ?)
    `)).bind(
      item.product_id,
      fromSite.id,
      -qtySent,
      transferId,
      `Guía Despacho #${folio} transfer out to ${toSite.name}`,
      userId,
      despatchDate
    ).run();

    await (await db.prepare(`
      INSERT INTO inventory_movements (
        movement_id, type, item_id, stock_id, quantity, site_id, performed_by, notes, created_at
      ) VALUES (?, 'transfer_out', ?, ?, ?, ?, ?, ?, ?)
    `)).bind(
      uuidv4(),
      item.product_id,
      srcStock ? srcStock.id : null,
      qtySent,
      fromSite.id,
      userId,
      `Guía #${folio} (${transferNo}) transfer out to ${toSite.name}`,
      despatchDate
    ).run();
  }

  await (await db.prepare('UPDATE guia_despacho_logs SET site_transfer_id = ? WHERE id = ?')).bind(transferId, log.id).run();
  return transferId;
}

async function syncQuotesForGuiaReceive(db, reqNo, geo, totalReceivedForReqItem, totalSentForReqItem) {
  const geoKey = String(geo || '').trim().toUpperCase();
  if (!reqNo || !geoKey) return 0;

  const matchingRes = await (await db.prepare(`
    SELECT qi.id, qi.quote_id, qi.status,
           COALESCE(qi.despatched_qty, 0) AS despatched_qty,
           COALESCE(qi.received_qty, 0) AS received_qty
    FROM quote_items qi
    JOIN quotes q ON q.id = qi.quote_id
    JOIN requisitions r
      ON q.requisition_id = r.id
      OR q.requisition_id = r.requisition_no
      OR TRIM(COALESCE(q.ref_id, '')) = r.requisition_no
      OR (q.ref_id LIKE '%,%' AND ',' || REPLACE(q.ref_id, ' ', '') || ',' LIKE '%,' || r.requisition_no || ',%')
    WHERE UPPER(TRIM(r.requisition_no)) = UPPER(?)
      AND UPPER(TRIM(COALESCE(qi.geo, ''))) = ?
      AND LOWER(TRIM(COALESCE(q.status, ''))) != 'deleted'
      AND LOWER(TRIM(COALESCE(qi.status, ''))) NOT IN ('deleted', 'not quoted')
  `)).bind(reqNo, geoKey).all();

  const matches = matchingRes.results || matchingRes || [];
  const affectedQuoteIds = new Set();
  const isFull = totalReceivedForReqItem >= totalSentForReqItem && totalSentForReqItem > 0;
  const targetStatus = isFull ? 'Final Received' : 'Partial Received';

  for (const qi of matches) {
    const st = String(qi.status || '').trim().toLowerCase();
    // Never downgrade Final Received
    const nextStatus = st === 'final received' ? 'Final Received' : targetStatus;
    const nextRecQty = Math.max(Number(qi.received_qty) || 0, totalReceivedForReqItem);
    const nextDespQty = Math.max(Number(qi.despatched_qty) || 0, totalSentForReqItem);

    await (await db.prepare(`
      UPDATE quote_items
      SET status = ?, received_qty = ?, despatched_qty = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `)).bind(nextStatus, nextRecQty, nextDespQty, qi.id).run();
    affectedQuoteIds.add(qi.quote_id);
  }

  for (const quoteId of affectedQuoteIds) {
    const allItemsRes = await (await db.prepare(`
      SELECT status FROM quote_items
      WHERE quote_id = ? AND LOWER(TRIM(COALESCE(status, ''))) NOT IN ('deleted', 'not quoted')
    `)).bind(quoteId).all();
    const allItems = allItemsRes.results || allItemsRes || [];
    if (!allItems.length) continue;

    const allFinal = allItems.every((x) => String(x.status || '').trim().toLowerCase() === 'final received');
    const anyPartialOrFinal = allItems.some((x) => {
      const s = String(x.status || '').trim().toLowerCase();
      return s === 'partial received' || s === 'final received';
    });

    if (allFinal) {
      await (await db.prepare("UPDATE quotes SET status = 'Final Received', updated_at = CURRENT_TIMESTAMP WHERE id = ?")).bind(quoteId).run();
    } else if (anyPartialOrFinal) {
      await (await db.prepare("UPDATE quotes SET status = 'Partial Received', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND LOWER(TRIM(COALESCE(status, ''))) != 'final received'")).bind(quoteId).run();
    }
  }

  return matches.length;
}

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
        source_site_id, source_site, target_site_id, target_site,
        rut_receptor, razon_social, tipo_traslado, referencias_json,
        item_count, status, notes, created_by
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertItemStmt = await db.prepare(`
      INSERT INTO guia_despacho_items (
        guia_log_id, line_no, source_type, source_ref, product_id,
        geo, pn, descripcion, cantidad, unidad, precio, observacion
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Resolve default Store site once
    const storeSite = await getStoreSite(db);

    for (let bIdx = 0; bIdx < totalBatches; bIdx++) {
      const batch = batches[bIdx];
      const batchItems = batch.items;
      const batchNumber = batch.batch_index || (bIdx + 1);

      const reqSet = [];
      let hasReqItems = false;
      batchItems.forEach((it) => {
        if (it.source_type === 'requisition') {
          hasReqItems = true;
          if (it.source_ref && reqSet.indexOf(it.source_ref) === -1) {
            reqSet.push(it.source_ref);
          }
        }
      });
      const reqNosStr = batch.requisition_nos || reqSet.join(', ') || '';

      // Resolve source site: REQs always ship from "Store"; direct/catalog transfers can be any site
      let sourceSiteObj = null;
      if (hasReqItems && storeSite) {
        sourceSiteObj = storeSite;
      } else {
        sourceSiteObj = await findSite(db, body.source_site_id, body.source_site) || storeSite;
      }

      // Resolve destination site: explicit body value, or auto-derived from first linked REQ
      let targetSiteObj = await findSite(db, body.target_site_id, body.target_site);
      if (!targetSiteObj && reqSet.length > 0) {
        const reqRow = await (await db.prepare(`
          SELECT r.site_id, COALESCE(NULLIF(r.site, ''), s.name, '') AS site_name
          FROM requisitions r
          LEFT JOIN sites s ON s.id = r.site_id
          WHERE r.requisition_no = ?
          LIMIT 1
        `)).bind(reqSet[0]).first();
        if (reqRow) {
          targetSiteObj = await findSite(db, reqRow.site_id, reqRow.site_name);
        }
      }

      const logRes = await insertLogStmt.bind(
        dispatchGroupId,
        batchNumber,
        totalBatches,
        reqNosStr,
        sourceSiteObj ? sourceSiteObj.id : null,
        sourceSiteObj ? sourceSiteObj.name : String(body.source_site || '').trim() || null,
        targetSiteObj ? targetSiteObj.id : null,
        targetSiteObj ? targetSiteObj.name : String(body.target_site || '').trim() || null,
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
          String(it.descripcion || '').trim().slice(0, 70) || 'ITEM',
          Number(it.cantidad) || 1,
          String(it.unidad || '1'),
          1, // Price is always forced to 1 on Guia Despacho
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
        source_site: sourceSiteObj ? sourceSiteObj.name : null,
        target_site: targetSiteObj ? targetSiteObj.name : null,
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

    // Trigger A: Sync matching QuoteMgmt items -> Despatched (non-blocking)
    let quotesUpdated = 0;
    try {
      quotesUpdated = await syncQuotesForGuiaDispatch(db, updated.id);
    } catch (syncErr) {
      console.warn('GuiaDespacho quote dispatch sync warning:', syncErr.message);
    }

    // Trigger B: Auto-create site_transfers row + deduct source stock for manual/catalog items (non-blocking)
    let siteTransferId = updated.site_transfer_id || null;
    try {
      siteTransferId = await createSiteTransferForCatalogItems(
        db, updated, folio, updated.emitted_at || emitted_at || new Date().toISOString(), req.user.userId
      );
    } catch (trErr) {
      console.warn('GuiaDespacho auto site_transfer warning:', trErr.message);
    }

    res.json({
      status: 'success',
      data: {
        ...updated,
        site_transfer_id: siteTransferId,
        quotes_updated: quotesUpdated
      }
    });
  } catch (err) {
    console.error('GuiaDespacho save folio error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/guia-despacho/incoming
 * Lists emitted Guias de Despacho for receiving at destination site.
 * Site-scoped users are strictly locked to their assigned site (no prices exposed).
 */
router.get('/incoming', authenticateToken, requirePermission('guia_receive', 'view'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { site, receive_status, search, page = 1, limit = 100 } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
    const offset = (pageNum - 1) * limitNum;

    const whereClauses = ["g.status = 'emitted'"];
    const params = [];

    if (req.siteFilter) {
      whereClauses.push('LOWER(TRIM(COALESCE(g.target_site, \'\'))) = LOWER(TRIM(?))');
      params.push(req.siteFilter);
    } else if (site) {
      whereClauses.push('(LOWER(TRIM(COALESCE(g.target_site, \'\'))) = LOWER(TRIM(?)) OR CAST(g.target_site_id AS TEXT) = ?)');
      params.push(site, String(site));
    }

    if (receive_status === 'open') {
      whereClauses.push("COALESCE(g.receive_status, 'pending') IN ('pending', 'partial')");
    } else if (receive_status && ['pending', 'partial', 'received'].includes(receive_status)) {
      whereClauses.push("COALESCE(g.receive_status, 'pending') = ?");
      params.push(receive_status);
    }

    if (search) {
      const term = `%${String(search).trim()}%`;
      whereClauses.push(`(
        COALESCE(g.guia_folio, '') LIKE ?
        OR COALESCE(g.requisition_nos, '') LIKE ?
        OR COALESCE(g.target_site, '') LIKE ?
        OR EXISTS (
          SELECT 1 FROM guia_despacho_items gi
          WHERE gi.guia_log_id = g.id
            AND (COALESCE(gi.geo, '') LIKE ? OR COALESCE(gi.pn, '') LIKE ? OR COALESCE(gi.descripcion, '') LIKE ?)
        )
      )`);
      params.push(term, term, term, term, term, term);
    }

    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

    const listStmt = await db.prepare(`
      SELECT g.id, g.dispatch_group_id, g.batch_index, g.total_batches,
             g.requisition_nos, g.source_site_id, g.source_site,
             g.target_site_id, g.target_site, g.site_transfer_id,
             g.guia_folio, g.emitted_at, g.item_count, g.status,
             COALESCE(g.receive_status, 'pending') AS receive_status,
             g.received_by, g.received_at, g.receive_notes, g.notes, g.created_at,
             (SELECT COALESCE(SUM(gi.cantidad), 0) FROM guia_despacho_items gi WHERE gi.guia_log_id = g.id) AS total_qty_sent,
             (SELECT COALESCE(SUM(COALESCE(gi.received_qty, 0)), 0) FROM guia_despacho_items gi WHERE gi.guia_log_id = g.id) AS total_qty_received
      FROM guia_despacho_logs g
      ${whereSql}
      ORDER BY g.emitted_at DESC, g.id DESC
      LIMIT ? OFFSET ?
    `);

    const countStmt = await db.prepare(`
      SELECT COUNT(*) AS total FROM guia_despacho_logs g ${whereSql}
    `);

    const [rowsRes, countRes] = await Promise.all([
      listStmt.bind(...params, limitNum, offset).all(),
      countStmt.bind(...params).first()
    ]);

    const total = Number(countRes && countRes.total) || 0;
    res.json({
      status: 'success',
      data: rowsRes.results || rowsRes,
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) }
    });
  } catch (err) {
    console.error('GuiaDespacho incoming list error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/guia-despacho/incoming/items
 * Returns items for 1 or more selected emitted Guias (no prices/costs exposed to sites).
 */
router.post('/incoming/items', authenticateToken, requirePermission('guia_receive', 'view'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const rawIds = Array.isArray(req.body && req.body.guia_log_ids) ? req.body.guia_log_ids : [];
    const logIds = rawIds.map((v) => parseInt(v, 10)).filter((v) => !isNaN(v) && v > 0);
    if (!logIds.length) {
      return res.json({ status: 'success', data: [] });
    }

    const placeholders = logIds.map(() => '?').join(',');
    const logsRes = await (await db.prepare(`
      SELECT id, guia_folio, target_site, status FROM guia_despacho_logs WHERE id IN (${placeholders})
    `)).bind(...logIds).all();
    const logs = logsRes.results || logsRes || [];

    const allowedIds = [];
    for (const l of logs) {
      if (l.status !== 'emitted') continue;
      if (req.siteFilter && normalizeSiteMatch(l.target_site) !== normalizeSiteMatch(req.siteFilter)) {
        return res.status(403).json({ status: 'error', message: 'Access denied: one or more Guias belong to another site' });
      }
      allowedIds.push(l.id);
    }
    if (!allowedIds.length) {
      return res.json({ status: 'success', data: [] });
    }

    const allowedPh = allowedIds.map(() => '?').join(',');
    const itemsRes = await (await db.prepare(`
      SELECT gi.id AS guia_item_id, gi.guia_log_id, gi.line_no,
             gi.source_type, gi.source_ref, gi.product_id,
             gi.geo, gi.pn, gi.descripcion, gi.cantidad, gi.unidad, gi.observacion,
             COALESCE(gi.received_qty, 0) AS received_qty,
             COALESCE(gi.receive_status, 'pending') AS receive_status,
             gi.received_by, gi.received_at, gi.receive_notes,
             g.guia_folio, g.target_site, g.source_site, g.emitted_at
      FROM guia_despacho_items gi
      JOIN guia_despacho_logs g ON g.id = gi.guia_log_id
      WHERE gi.guia_log_id IN (${allowedPh})
      ORDER BY COALESCE(gi.source_ref, 'ZZZ') ASC, g.guia_folio ASC, gi.line_no ASC
    `)).bind(...allowedIds).all();

    const rows = (itemsRes.results || itemsRes || []).map((it) => {
      const sentQty = Number(it.cantidad) || 0;
      const recQty = Number(it.received_qty) || 0;
      return {
        ...it,
        cantidad: sentQty,
        received_qty: recQty,
        remaining_qty: Math.max(0, sentQty - recQty)
      };
    });

    res.json({ status: 'success', data: rows });
  } catch (err) {
    console.error('GuiaDespacho incoming items error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/guia-despacho/receive
 * Receives selected items across 1+ Guias, updates ViewEditReq (Final Received / Partial Received),
 * syncs QuoteMgmt statuses & received_qty, and adds destination stock for manual/catalog items.
 */
router.post('/receive', authenticateToken, requirePermission('guia_receive', 'edit'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const userId = req.user.userId;
    const body = req.body || {};
    const itemsInput = Array.isArray(body.items) ? body.items : [];
    const globalNotes = String(body.receive_notes || '').trim();
    const receiveDate = new Date().toISOString();

    if (!itemsInput.length) {
      return res.status(400).json({ status: 'error', message: 'No items selected to receive' });
    }

    const itemIds = itemsInput.map((x) => parseInt(x.guia_item_id, 10)).filter((v) => !isNaN(v) && v > 0);
    if (!itemIds.length) {
      return res.status(400).json({ status: 'error', message: 'Invalid item IDs' });
    }

    const ph = itemIds.map(() => '?').join(',');
    const dbItemsRes = await (await db.prepare(`
      SELECT gi.*, g.guia_folio, g.status AS log_status,
             g.source_site_id, g.source_site,
             g.target_site_id, g.target_site,
             g.site_transfer_id
      FROM guia_despacho_items gi
      JOIN guia_despacho_logs g ON g.id = gi.guia_log_id
      WHERE gi.id IN (${ph})
    `)).bind(...itemIds).all();
    const dbItems = dbItemsRes.results || dbItemsRes || [];
    const dbItemMap = new Map(dbItems.map((it) => [Number(it.id), it]));

    const touchedLogIds = new Set();
    const touchedReqNos = new Set();
    const touchedReqGeos = [];
    const touchedTransferIds = new Set();
    let updatedItemsCount = 0;

    for (const inp of itemsInput) {
      const gid = parseInt(inp.guia_item_id, 10);
      const gi = dbItemMap.get(gid);
      if (!gi) continue;
      if (gi.log_status !== 'emitted') continue;

      if (req.siteFilter && normalizeSiteMatch(gi.target_site) !== normalizeSiteMatch(req.siteFilter)) {
        return res.status(403).json({ status: 'error', message: `Access denied for Guía #${gi.guia_folio} (different site)` });
      }

      const qtyNow = parseFloat(inp.receive_qty);
      if (isNaN(qtyNow) || qtyNow <= 0) continue;

      const sentQty = Number(gi.cantidad) || 0;
      const prevRec = Number(gi.received_qty) || 0;
      const newTotalRec = prevRec + qtyNow;
      const nextItemRecStatus = newTotalRec >= sentQty ? 'received' : 'partial';
      const itemNotes = inp.notes !== undefined && String(inp.notes).trim() !== ''
        ? String(inp.notes).trim()
        : (globalNotes || gi.receive_notes || null);

      await (await db.prepare(`
        UPDATE guia_despacho_items
        SET received_qty = ?, receive_status = ?, received_by = ?, received_at = ?, receive_notes = ?
        WHERE id = ?
      `)).bind(newTotalRec, nextItemRecStatus, userId, receiveDate, itemNotes, gi.id).run();

      touchedLogIds.add(gi.guia_log_id);
      updatedItemsCount++;

      // REQ item -> track for ViewEditReq & QuoteMgmt sync
      if (gi.source_type === 'requisition' && gi.source_ref) {
        touchedReqNos.add(gi.source_ref);
        touchedReqGeos.push({ reqNo: gi.source_ref, geo: gi.geo || '' });
      } else if (gi.product_id) {
        // Manual / catalog item -> update site_transfer_items + add destination stock
        const toSite = await findSite(db, gi.target_site_id, gi.target_site);
        if (toSite) {
          const destStock = await (await db.prepare(
            'SELECT id, quantity FROM stock WHERE item_id = ? AND site_id = ? AND is_active = 1 LIMIT 1'
          )).bind(gi.product_id, toSite.id).first();

          if (destStock) {
            await (await db.prepare(
              'UPDATE stock SET quantity = quantity + ?, available_qty = available_qty + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
            )).bind(qtyNow, qtyNow, destStock.id).run();
          } else {
            const product = await (await db.prepare('SELECT name FROM products WHERE id = ?')).bind(gi.product_id).first();
            await (await db.prepare(`
              INSERT INTO stock (item_id, site_id, product_name, quantity, available_qty, is_active, last_updated, updated_by, created_at)
              VALUES (?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, ?, CURRENT_TIMESTAMP)
            `)).bind(gi.product_id, toSite.id, product ? product.name : gi.descripcion, qtyNow, qtyNow, userId).run();
          }

          await (await db.prepare(`
            INSERT INTO stock_ledger (
              item_id, location_type, location_id, qty_change, transaction_type,
              reference_id, reference_type, comments, user_name, created_at
            ) VALUES (?, 'site', ?, ?, 'transfer_in', ?, 'site_transfer', ?, ?, ?)
          `)).bind(
            gi.product_id,
            toSite.id,
            qtyNow,
            gi.site_transfer_id || gi.guia_log_id,
            `Guía Despacho #${gi.guia_folio} received at ${toSite.name}`,
            userId,
            receiveDate
          ).run();

          await (await db.prepare(`
            INSERT INTO inventory_movements (
              movement_id, type, item_id, stock_id, quantity, site_id, performed_by, notes, created_at
            ) VALUES (?, 'transfer_in', ?, ?, ?, ?, ?, ?, ?)
          `)).bind(
            uuidv4(),
            gi.product_id,
            destStock ? destStock.id : null,
            qtyNow,
            toSite.id,
            userId,
            `Guía #${gi.guia_folio} received at ${toSite.name}`,
            receiveDate
          ).run();
        }

        if (gi.site_transfer_id) {
          const sti = await (await db.prepare(
            'SELECT id, quantity_sent FROM site_transfer_items WHERE transfer_id = ? AND item_id = ? LIMIT 1'
          )).bind(gi.site_transfer_id, gi.product_id).first();
          if (sti) {
            const disc = Math.max(0, (Number(sti.quantity_sent) || 0) - newTotalRec);
            await (await db.prepare(
              'UPDATE site_transfer_items SET quantity_received = ?, quantity_discrepancy = ? WHERE id = ?'
            )).bind(newTotalRec, disc, sti.id).run();
          }
          touchedTransferIds.add(gi.site_transfer_id);
        }
      }
    }

    // Recalculate guia_despacho_logs.receive_status
    for (const logId of touchedLogIds) {
      const logItemsRes = await (await db.prepare(
        "SELECT COALESCE(receive_status, 'pending') AS receive_status FROM guia_despacho_items WHERE guia_log_id = ?"
      )).bind(logId).all();
      const logItems = logItemsRes.results || logItemsRes || [];
      const allRec = logItems.length > 0 && logItems.every((x) => x.receive_status === 'received');
      const anyRec = logItems.some((x) => x.receive_status === 'received' || x.receive_status === 'partial');
      const nextLogRecStatus = allRec ? 'received' : (anyRec ? 'partial' : 'pending');

      await (await db.prepare(`
        UPDATE guia_despacho_logs
        SET receive_status = ?, received_by = ?, received_at = ?,
            receive_notes = COALESCE(NULLIF(?, ''), receive_notes),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `)).bind(nextLogRecStatus, userId, receiveDate, globalNotes, logId).run();
    }

    // Sync site_transfers header status
    for (const trId of touchedTransferIds) {
      const stiRes = await (await db.prepare(
        'SELECT quantity_sent, quantity_received FROM site_transfer_items WHERE transfer_id = ?'
      )).bind(trId).all();
      const stiRows = stiRes.results || stiRes || [];
      const allRec = stiRows.length > 0 && stiRows.every((x) => (Number(x.quantity_received) || 0) >= (Number(x.quantity_sent) || 0));
      if (allRec) {
        await (await db.prepare(`
          UPDATE site_transfers
          SET status = 'received', finish_date = ?, received_at = ?, received_by = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `)).bind(receiveDate, receiveDate, userId, trId).run();
      }
    }

    // Sync requisition_items, requisitions (ViewEditReq) & quotes/quote_items (QuoteMgmt)
    const seenReqGeo = new Set();
    let reqItemsUpdated = 0;
    let quotesUpdated = 0;

    for (const pair of touchedReqGeos) {
      const key = `${pair.reqNo.toUpperCase()}|${pair.geo.toUpperCase()}`;
      if (seenReqGeo.has(key)) continue;
      seenReqGeo.add(key);

      const totals = await (await db.prepare(`
        SELECT SUM(COALESCE(gi.cantidad, 0)) AS total_sent,
               SUM(COALESCE(gi.received_qty, 0)) AS total_received
        FROM guia_despacho_items gi
        JOIN guia_despacho_logs g ON g.id = gi.guia_log_id
        WHERE gi.source_type = 'requisition'
          AND g.status = 'emitted'
          AND UPPER(TRIM(COALESCE(gi.source_ref, ''))) = UPPER(TRIM(?))
          AND UPPER(TRIM(COALESCE(gi.geo, ''))) = UPPER(TRIM(?))
      `)).bind(pair.reqNo, pair.geo).first();

      const totalSent = Number(totals && totals.total_sent) || 0;
      const totalRec = Number(totals && totals.total_received) || 0;
      const nextReqStatus = (totalRec >= totalSent && totalSent > 0) ? 'Final Received' : 'Partial Received';

      const reqRow = await (await db.prepare(
        'SELECT id FROM requisitions WHERE UPPER(TRIM(requisition_no)) = UPPER(TRIM(?)) LIMIT 1'
      )).bind(pair.reqNo).first();

      if (reqRow) {
        await (await db.prepare(`
          UPDATE requisition_items
          SET status = ?, quantity_issued = MAX(COALESCE(quantity_issued, 0), ?)
          WHERE requisition_id = ?
            AND UPPER(TRIM(COALESCE(geo, ''))) = UPPER(TRIM(?))
            AND LOWER(TRIM(COALESCE(status, ''))) != 'deleted'
        `)).bind(nextReqStatus, totalRec, reqRow.id, pair.geo).run();
        reqItemsUpdated++;
      }

      quotesUpdated += await syncQuotesForGuiaReceive(db, pair.reqNo, pair.geo, totalRec, totalSent);
    }

    // Update parent requisition headers
    for (const reqNo of touchedReqNos) {
      const reqRow = await (await db.prepare(
        'SELECT id FROM requisitions WHERE UPPER(TRIM(requisition_no)) = UPPER(TRIM(?)) LIMIT 1'
      )).bind(reqNo).first();
      if (!reqRow) continue;

      const riRes = await (await db.prepare(`
        SELECT status FROM requisition_items
        WHERE requisition_id = ? AND LOWER(TRIM(COALESCE(status, ''))) != 'deleted'
      `)).bind(reqRow.id).all();
      const riRows = riRes.results || riRes || [];
      if (!riRows.length) continue;

      const allFinal = riRows.every((x) => String(x.status || '').trim().toLowerCase() === 'final received');
      const anyPartialOrFinal = riRows.some((x) => {
        const s = String(x.status || '').trim().toLowerCase();
        return s === 'partial received' || s === 'final received';
      });
      if (allFinal) {
        await (await db.prepare("UPDATE requisitions SET status = 'Final Received', updated_at = CURRENT_TIMESTAMP WHERE id = ?")).bind(reqRow.id).run();
      } else if (anyPartialOrFinal) {
        await (await db.prepare("UPDATE requisitions SET status = 'Partial Received', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND LOWER(TRIM(COALESCE(status, ''))) != 'final received'")).bind(reqRow.id).run();
      }
    }

    res.json({
      status: 'success',
      message: `Received ${updatedItemsCount} item(s). Updated ${reqItemsUpdated} REQ line(s) and ${quotesUpdated} quote line(s).`,
      data: {
        updated_items: updatedItemsCount,
        req_items_updated: reqItemsUpdated,
        quote_items_updated: quotesUpdated
      }
    });
  } catch (err) {
    console.error('GuiaDespacho receive error:', err);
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
