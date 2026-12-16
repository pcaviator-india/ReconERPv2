const express = require('express');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const fs = require('fs');
const path = require('path');
let PDFDocument = null;
try {
  PDFDocument = require('pdfkit');
} catch (e) {
  // pdfkit not loaded
}

/**
 * GET /api/v1/purchase-orders
 * List POs. Query: ?supplier_id=&site_id=&status=&page=&limit=
 */
router.get('/', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { supplier_id, site_id, status, page = 1, limit = 50 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let whereClauses = [];
    let params = [];

    if (supplier_id) { whereClauses.push('po.supplier_id = ?'); params.push(supplier_id); }
    if (site_id) { whereClauses.push('po.site_id = ?'); params.push(site_id); }
    if (status) { whereClauses.push('po.status = ?'); params.push(status); }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const stmt = await db.prepare(`
      SELECT po.*, s.name as supplier_name, u.name as created_by_name,
             (SELECT COUNT(*) FROM po_items pi WHERE pi.po_id = po.id) as item_count
      FROM purchase_orders po
      LEFT JOIN suppliers s ON po.supplier_id = s.id
      LEFT JOIN users u ON po.created_by = u.user_id
      ${whereSql}
      ORDER BY po.created_at DESC, po.id DESC
      LIMIT ? OFFSET ?
    `);
    const countStmt = await db.prepare(`SELECT COUNT(*) as total FROM purchase_orders po ${whereSql}`);

    const [result, countResult] = await Promise.all([
      stmt.bind(...params, parseInt(limit), offset).all(),
      countStmt.bind(...params).first()
    ]);

    res.json({
      status: 'success',
      data: result.results || result,
      pagination: { page: parseInt(page), limit: parseInt(limit), total: countResult.total, pages: Math.ceil(countResult.total / parseInt(limit)) }
    });
  } catch (err) {
    console.error('Get purchase orders error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/purchase-orders/:id
 * PO header + items + source quotes
 */
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;

    const poStmt = await db.prepare(`
      SELECT po.*, s.name as supplier_name, u.name as created_by_name
      FROM purchase_orders po
      LEFT JOIN suppliers s ON po.supplier_id = s.id
      LEFT JOIN users u ON po.created_by = u.user_id
      WHERE po.id = ?
    `);
    const po = await poStmt.bind(req.params.id).first();

    if (!po) {
      return res.status(404).json({ status: 'error', message: 'Purchase order not found' });
    }

    const itemsStmt = await db.prepare(`
      SELECT pi.*, qi.quote_no, q.supplier_id as quote_supplier_id
      FROM po_items pi
      LEFT JOIN quote_items qi ON pi.quote_item_id = qi.id
      LEFT JOIN quotes q ON qi.quote_id = q.id
      WHERE pi.po_id = ?
      ORDER BY pi.id
    `);
    const items = await itemsStmt.bind(req.params.id).all();

    const quotesStmt = await db.prepare(`
      SELECT pq.quote_id, q.quote_no, q.status as quote_status
      FROM po_quotes pq
      LEFT JOIN quotes q ON pq.quote_id = q.id
      WHERE pq.po_id = ?
    `);
    const linkedQuotes = await quotesStmt.bind(req.params.id).all();

    res.json({
      status: 'success',
      data: {
        ...po,
        items: items.results || items,
        quotes: linkedQuotes.results || linkedQuotes
      }
    });
  } catch (err) {
    console.error('Get purchase order error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/purchase-orders
 * Create PO from selected quote IDs. All quotes must belong to the same supplier.
 * Body: { supplier_id, site_id, quote_ids: [], notes }
 */
router.post('/', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { supplier_id, site_id, quote_ids = [], notes, currency } = req.body;
    const createdBy = req.user.userId;
    const poCurrency = String(currency || '').trim() || 'CLP';

    if (!supplier_id) {
      return res.status(400).json({ status: 'error', message: 'supplier_id is required' });
    }
    if (!Array.isArray(quote_ids) || quote_ids.length === 0) {
      return res.status(400).json({ status: 'error', message: 'At least one quote_id is required' });
    }

    // Validate all quotes belong to the same supplier
    const placeholders = quote_ids.map(() => '?').join(',');
    const quotesStmt = await db.prepare(`SELECT id, supplier_id FROM quotes WHERE id IN (${placeholders})`);
    const quotes = await quotesStmt.bind(...quote_ids).all();
    const quoteRows = quotes.results || quotes;

    if (quoteRows.length !== quote_ids.length) {
      return res.status(400).json({ status: 'error', message: 'Some quotes not found' });
    }
    const mismatched = quoteRows.find(q => String(q.supplier_id) !== String(supplier_id));
    if (mismatched) {
      return res.status(400).json({ status: 'error', message: 'All quotes must belong to the same supplier' });
    }

    const id = uuidv4();
    const countStmt = await db.prepare('SELECT COUNT(*) as count FROM purchase_orders');
    const countResult = await countStmt.first();
    const poNo = `PO-${String(countResult.count + 1).padStart(6, '0')}`;

    const insertPo = await db.prepare(`
      INSERT INTO purchase_orders (id, po_no, supplier_id, site_id, created_by, notes, currency, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'draft')
    `);
    await insertPo.bind(id, poNo, supplier_id, site_id || null, createdBy, notes || '', poCurrency).run();

    // Link quotes
    const insertPq = await db.prepare(`INSERT INTO po_quotes (po_id, quote_id) VALUES (?, ?)`);
    for (const qid of quote_ids) {
      await insertPq.bind(id, qid).run();
    }

    // Create PO items from quote_items
    const insertItem = await db.prepare(`
      INSERT INTO po_items (po_id, quote_item_id, product_id, geo, pn, description_es, quantity, unit_price, total_price, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `);
    for (const q of quoteRows) {
      const itemsStmt = await db.prepare(`SELECT * FROM quote_items WHERE quote_id = ?`);
      const items = await itemsStmt.bind(q.id).all();
      const itemRows = items.results || items;
      for (const it of itemRows) {
        await insertItem.bind(id, it.id, it.product_id, it.geo, it.pn, it.description_es, it.quantity, it.unit_price, it.total_price).run();
      }
    }

    res.status(201).json({ status: 'success', data: { id, po_no: poNo }, message: 'Purchase order created' });
  } catch (err) {
    console.error('Create purchase order error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/purchase-orders/:id/pdf
 * Generate and download a PO PDF document
 */
router.get('/:id/pdf', authenticateToken, async (req, res) => {
  try {
    const db = req.app.locals.db;

    if (!PDFDocument) {
      return res.status(500).json({ status: 'error', message: 'PDF generation unavailable' });
    }

    // Fetch PO header with supplier info
    const poStmt = await db.prepare(`
      SELECT po.*, s.name as supplier_name, u.name as created_by_name
      FROM purchase_orders po
      LEFT JOIN suppliers s ON po.supplier_id = s.id
      LEFT JOIN users u ON po.created_by = u.user_id
      WHERE po.id = ?
    `);
    const po = await poStmt.bind(req.params.id).first();
    if (!po) {
      return res.status(404).json({ status: 'error', message: 'Purchase order not found' });
    }

    // Fetch PO items
    const itemsStmt = await db.prepare(`
      SELECT pi.*, qi.quote_no, q.supplier_id as quote_supplier_id
      FROM po_items pi
      LEFT JOIN quote_items qi ON pi.quote_item_id = qi.id
      LEFT JOIN quotes q ON qi.quote_id = q.id
      WHERE pi.po_id = ?
      ORDER BY pi.id
    `);
    const itemsResult = await itemsStmt.bind(req.params.id).all();
    const items = itemsResult.results || itemsResult;

    // Build PDF
    const doc = new PDFDocument({ size: 'A4', margin: 50 });

    const fileName = `PO-${po.po_no || po.id}.pdf`;
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Type', 'application/pdf');
    doc.pipe(res);

    // Header
    doc.fontSize(20).text('PURCHASE ORDER', { align: 'center' });
    doc.moveDown();
    doc.fontSize(12).text(`PO Number: ${po.po_no || 'N/A'}`, { align: 'right' });
    doc.text(`Date: ${new Date(po.created_at).toLocaleDateString()}`, { align: 'right' });
    doc.moveDown();

    // Supplier info
    doc.fontSize(14).text('Supplier:', { underline: true });
    doc.fontSize(11).text(po.supplier_name || 'N/A');
    if (po.site_id) doc.text(`Site ID: ${po.site_id}`);
    if (po.created_by_name) doc.text(`Created by: ${po.created_by_name}`);
    doc.moveDown();

    // Items table header
    const tableTop = doc.y;
    doc.fontSize(11).text('GEO', 50, tableTop);
    doc.text('P/N', 150, tableTop);
    doc.text('Description', 220, tableTop);
    doc.text('Qty', 420, tableTop, { align: 'right' });
    doc.text('Unit Price', 470, tableTop, { align: 'right' });
    doc.text('Total', 540, tableTop, { align: 'right' });
    doc.moveDown(0.5);

    let grandTotal = 0;
    let y = tableTop + 20;
    for (const it of items) {
      const lineTotal = Number(it.total_price || 0);
      grandTotal += lineTotal;
      doc.fontSize(10).text(it.geo || '', 50, y);
      doc.text(it.pn || '', 150, y);
      doc.text(it.description_es || '', 220, y, { width: 190 });
      doc.text(Number(it.quantity || 0).toString(), 420, y, { align: 'right' });
      doc.text(Number(it.unit_price || 0).toLocaleString(undefined, { minimumFractionDigits: 0 }), 470, y, { align: 'right' });
      doc.text(lineTotal.toLocaleString(undefined, { minimumFractionDigits: 0 }), 540, y, { align: 'right' });
      y += 20;
    }

    // Totals
    y += 10;
    doc.fontSize(11).text(`Grand Total:`, 420, y, { align: 'right' });
    doc.fontSize(12).text(grandTotal.toLocaleString(undefined, { minimumFractionDigits: 0 }), 540, y, { align: 'right' });

    doc.end();
  } catch (err) {
    console.error('Get purchase order PDF error:', err);
    if (!res.headersSent) {
      res.status(500).json({ status: 'error', message: 'Internal server error' });
    }
  }
});

module.exports = router;