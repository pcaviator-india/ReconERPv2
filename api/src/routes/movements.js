const express = require('express');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const { authenticateToken, requireRole } = require('../middleware/auth');
const { adjustStock } = require('../utils/stock-helper');

/**
 * GET /api/v1/movements
 * Query params: type, site, from_date, to_date, requisition_id, page, limit
 */
router.get('/', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { type, site, from_date, to_date, requisition_id, page = 1, limit = 50 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let whereClauses = [];
    let params = [];

    if (type) {
      whereClauses.push('m.type = ?');
      params.push(type);
    }
    if (site) {
      whereClauses.push('m.site_id = ?');
      params.push(site);
    }
    if (from_date) {
      whereClauses.push('m.created_at >= ?');
      params.push(from_date);
    }
    if (to_date) {
      whereClauses.push('m.created_at <= ?');
      params.push(to_date);
    }
    if (requisition_id) {
      whereClauses.push('m.requisition_id = ?');
      params.push(requisition_id);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const stmt = await db.prepare(`
      SELECT m.*, p.geo, p.description, p.unit, u.name as performed_by_name
      FROM inventory_movements m
      JOIN products p ON m.item_id = p.id
      LEFT JOIN users u ON m.performed_by = u.user_id
      ${whereSql}
      ORDER BY m.created_at DESC
      LIMIT ? OFFSET ?
    `);

    const countStmt = await db.prepare(`
      SELECT COUNT(*) as total FROM inventory_movements m ${whereSql}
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
    console.error('Get movements error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PATCH /api/v1/movements/bulk-site
 * Admin only: update the source site (inventory_movements.site) for multiple movements.
 * Body: { movementIds: string[], site: string }
 */
router.patch('/bulk-site', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { movementIds, site } = req.body || {};
    const cleanSite = String(site || '').trim();

    if (!cleanSite) {
      return res.status(400).json({ status: 'error', message: 'Target site is required' });
    }
    if (!Array.isArray(movementIds) || movementIds.length === 0) {
      return res.status(400).json({ status: 'error', message: 'At least one movementId is required' });
    }

    const cleanIds = Array.from(new Set(movementIds.map(id => String(id || '').trim()).filter(Boolean)));
    if (!cleanIds.length) {
      return res.status(400).json({ status: 'error', message: 'No valid movementIds provided' });
    }

    // Batch in chunks to stay well within SQLite/D1 bound parameter limits
    const chunkSize = 100;
    let updated = 0;
    for (let i = 0; i < cleanIds.length; i += chunkSize) {
      const chunk = cleanIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const stmt = await db.prepare(`
        UPDATE inventory_movements SET site = ? WHERE movement_id IN (${placeholders})
      `);
      const result = await stmt.bind(cleanSite, ...chunk).run();
      updated += Number((result && (result.changes ?? result.meta?.changes)) || 0);
    }

    res.json({
      status: 'success',
      updated,
      site: cleanSite,
      message: `Updated source site to "${cleanSite}" for ${updated} movement(s)`
    });
  } catch (err) {
    console.error('Bulk update movement site error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PATCH /api/v1/movements/group
 * Admin only: edit full movement details (header + line items) for a single row or a multi-row movement group.
 * Body: {
 *   primaryMovementId: string,
 *   applyHeaderToAll: boolean,
 *   header: { site, sector, person, maquina, generador, vehiculo, condition, comments },
 *   items: [{ movementId, geo, type, qty }]
 * }
 */
router.patch('/group', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { primaryMovementId, applyHeaderToAll = true, header = {}, items = [] } = req.body || {};
    const primaryId = String(primaryMovementId || '').trim();

    if (!primaryId) {
      return res.status(400).json({ status: 'error', message: 'primaryMovementId is required' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ status: 'error', message: 'At least one item is required' });
    }

    const cleanHeader = {
      site: String(header.site ?? '').trim(),
      sector: String(header.sector ?? '').trim(),
      person: String(header.person ?? '').trim(),
      maquina: String(header.maquina ?? '').trim(),
      generador: String(header.generador ?? '').trim(),
      vehiculo: String(header.vehiculo ?? '').trim(),
      condition: String(header.condition ?? '').trim(),
      comments: String(header.comments ?? '').trim()
    };

    if (!cleanHeader.site) {
      return res.status(400).json({ status: 'error', message: 'Source site is required' });
    }

    // Validate every item before writing
    const cleanItems = [];
    for (const it of items) {
      const movId = String(it.movementId || '').trim();
      const geo = String(it.geo || '').trim();
      const type = String(it.type || '').trim().toUpperCase();
      const qty = Number(it.qty);

      if (!movId || !geo) {
        return res.status(400).json({ status: 'error', message: 'Each item must have movementId and geo' });
      }
      if (!['ISSUE', 'RETURN'].includes(type)) {
        return res.status(400).json({ status: 'error', message: `Invalid movement type "${type}" for ${movId}` });
      }
      if (!Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json({ status: 'error', message: `Quantity must be greater than 0 for ${movId}` });
      }

      cleanItems.push({ movementId: movId, geo, type, qty });
    }

    let updated = 0;
    for (const it of cleanItems) {
      const existsStmt = await db.prepare(`SELECT movement_id FROM inventory_movements WHERE movement_id = ?`);
      const existing = await existsStmt.bind(it.movementId).first();
      if (!existing) {
        return res.status(404).json({ status: 'error', message: `Movement ${it.movementId} not found` });
      }

      const updateHeader = applyHeaderToAll || it.movementId === primaryId;
      if (updateHeader) {
        const stmt = await db.prepare(`
          UPDATE inventory_movements
          SET geo = ?, type = ?, qty = ?, quantity = ?,
              site = ?, sector = ?, person = ?, maquina = ?,
              generador = ?, vehiculo = ?, condition = ?, comments = ?
          WHERE movement_id = ?
        `);
        await stmt.bind(
          it.geo, it.type, it.qty, it.qty,
          cleanHeader.site, cleanHeader.sector, cleanHeader.person, cleanHeader.maquina,
          cleanHeader.generador, cleanHeader.vehiculo, cleanHeader.condition, cleanHeader.comments,
          it.movementId
        ).run();

        // Keep item_status in sync for ISSUE rows
        if (it.type === 'ISSUE') {
          const statusStmt = await db.prepare(`
            UPDATE item_status
            SET status = 'IN_USE', person = ?, sector = ?, condition = ?
            WHERE geo = ?
          `);
          await statusStmt.bind(cleanHeader.person, cleanHeader.sector, cleanHeader.condition, it.geo).run();
        }
      } else {
        const stmt = await db.prepare(`
          UPDATE inventory_movements
          SET geo = ?, type = ?, qty = ?, quantity = ?
          WHERE movement_id = ?
        `);
        await stmt.bind(it.geo, it.type, it.qty, it.qty, it.movementId).run();
      }

      updated++;
    }

    res.json({
      status: 'success',
      updated,
      applyHeaderToAll: !!applyHeaderToAll,
      header: cleanHeader,
      items: cleanItems,
      message: `Updated ${updated} movement row(s)`
    });
  } catch (err) {
    console.error('Update movement group error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PATCH /api/v1/movements/:movementId/site
 * Admin only: update the source site (inventory_movements.site) for a single movement.
 * Body: { site: string }
 */
router.patch('/:movementId/site', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const movementId = String(req.params.movementId || '').trim();
    const cleanSite = String((req.body && req.body.site) || '').trim();

    if (!movementId || !cleanSite) {
      return res.status(400).json({ status: 'error', message: 'movementId and site are required' });
    }

    const existsStmt = await db.prepare(`SELECT movement_id, site FROM inventory_movements WHERE movement_id = ?`);
    const existing = await existsStmt.bind(movementId).first();
    if (!existing) {
      return res.status(404).json({ status: 'error', message: 'Movement not found' });
    }

    const updateStmt = await db.prepare(`UPDATE inventory_movements SET site = ? WHERE movement_id = ?`);
    await updateStmt.bind(cleanSite, movementId).run();

    res.json({
      status: 'success',
      movementId,
      previousSite: existing.site || '',
      site: cleanSite,
      message: `Updated source site to "${cleanSite}"`
    });
  } catch (err) {
    console.error('Update movement site error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/movements/:movementId
 */
router.get('/:movementId', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const stmt = await db.prepare(`
      SELECT m.*, p.geo, p.description, p.unit, u.name as performed_by_name
      FROM inventory_movements m
      JOIN products p ON m.item_id = p.id
      LEFT JOIN users u ON m.performed_by = u.user_id
      WHERE m.movement_id = ?
    `);

    const result = await stmt.bind(req.params.movementId).first();

    if (!result) {
      return res.status(404).json({ status: 'error', message: 'Movement not found' });
    }

    res.json({ status: 'success', data: result });
  } catch (err) {
    console.error('Get movement error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/movements/bulk-issue
 * Bulk issue items for a requisition
 * Body: { requisition_id, items: [{ item_id, stock_id, quantity, site_id }], notes }
 */
router.post('/bulk-issue', authenticateToken, async (req, res) => {
  try {
    const { requisition_id, items, notes } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ status: 'error', message: 'Items are required' });
    }

    const db = req.app.locals.db;
    const userId = req.user.userId;
    const results = [];

    for (const item of items) {
      const movementId = uuidv4();

      // Check available stock
      const stockStmt = await db.prepare(`
        SELECT id, quantity FROM stock
        WHERE id = ? AND is_active = 1
      `);
      const stock = await stockStmt.bind(item.stock_id).first();

      if (!stock) {
        return res.status(400).json({
          status: 'error',
          message: `Stock record not found for item ${item.item_id}`
        });
      }

      if (stock.quantity < item.quantity) {
        return res.status(400).json({
          status: 'error',
          message: `Insufficient stock for item ${item.item_id}. Available: ${stock.quantity}, Requested: ${item.quantity}`
        });
      }

      // Create movement record
      const insertMovement = await db.prepare(`
        INSERT INTO inventory_movements (movement_id, type, item_id, stock_id, quantity, site_id, requisition_id, performed_by, notes)
        VALUES (?, 'issue', ?, ?, ?, ?, ?, ?, ?)
      `);

      await insertMovement.bind(
        movementId,
        item.item_id,
        item.stock_id,
        item.quantity,
        item.site_id,
        requisition_id || null,
        userId,
        notes || ''
      ).run();

      // Update stock quantity + available_qty and append stock_ledger entry
      await adjustStock(db, {
        itemId: item.item_id,
        siteId: item.site_id,
        locationType: 'Site',
        delta: -Number(item.quantity || 0),
        userName: userId,
        txType: 'issue',
        referenceId: movementId,
        referenceType: 'inventory_movement',
        comments: notes || ''
      });

      results.push({ movement_id: movementId, item_id: item.item_id, quantity: item.quantity });
    }

    // Update requisition status to issued
    if (requisition_id) {
      const updateReq = await db.prepare(`
        UPDATE requisitions SET status = 'issued', updated_at = CURRENT_TIMESTAMP WHERE id = ?
      `);
      await updateReq.bind(requisition_id).run();
    }

    res.status(201).json({
      status: 'success',
      data: results,
      message: `Successfully issued ${results.length} item(s)`
    });
  } catch (err) {
    console.error('Bulk issue error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

module.exports = router;