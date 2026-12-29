const express = require('express');
const router = express.Router();
const { authenticateToken, requirePermission } = require('../middleware/auth');

function normalizeCurrencyPayload(body = {}) {
  const name = String(body.name || '').trim();
  const rawCode = body.code != null ? String(body.code).trim().toUpperCase() : '';
  const code = rawCode || null;
  const rawSymbol = body.symbol != null ? String(body.symbol).trim() : '';
  const symbol = rawSymbol || null;
  const active = (body.active === 0 || body.active === '0' || body.active === false || String(body.active).toLowerCase() === 'false') ? 0 : 1;
  return { name, code, symbol, active };
}

async function findDuplicateCurrency(db, name, code, excludeId = null) {
  const normalizedName = name.toLowerCase();
  const normalizedCode = (code || '').toLowerCase();
  const sql = excludeId != null
    ? `SELECT id FROM currencies WHERE id != ? AND (lower(trim(name)) = ? OR (? != '' AND lower(trim(COALESCE(code, ''))) = ?)) LIMIT 1`
    : `SELECT id FROM currencies WHERE (lower(trim(name)) = ? OR (? != '' AND lower(trim(COALESCE(code, ''))) = ?)) LIMIT 1`;
  const params = excludeId != null
    ? [excludeId, normalizedName, normalizedCode, normalizedCode]
    : [normalizedName, normalizedCode, normalizedCode];
  return (await db.prepare(sql)).bind(...params).first();
}

async function countCurrencyReferences(db, currency) {
  const tokens = [currency.name, currency.code]
    .map((v) => String(v || '').trim().toLowerCase())
    .filter((v, i, arr) => v && arr.indexOf(v) === i);
  if (tokens.length === 0) return 0;

  const placeholders = tokens.map(() => '?').join(', ');
  const tables = ['quotes', 'purchase_orders', 'purchase_limits'];
  let total = 0;
  for (const table of tables) {
    const row = await (await db.prepare(
      `SELECT COUNT(*) AS cnt FROM ${table} WHERE lower(trim(COALESCE(currency, ''))) IN (${placeholders})`
    )).bind(...tokens).first();
    total += Number(row && row.cnt) || 0;
    if (total > 0) return total;
  }
  return total;
}

/**
 * GET /api/v1/reference/validation
 * Returns all reference data in one call
 */
router.get('/validation', async (req, res) => {
  try {
    const db = req.app.locals.db;

    const [sites, categories, brands, suppliers, subCategories, currencies, subAreas] = await Promise.all([
      db.prepare(`SELECT id, site_id, name, code,
        COALESCE(NULLIF(TRIM(suffix), ''), NULLIF(TRIM(code), ''), NULLIF(TRIM(site_id), '')) AS suffix,
        email, active, address, latitude, longitude FROM sites WHERE active = 1 ORDER BY name`).all(),
      db.prepare('SELECT id, name, active FROM categories WHERE active = 1 ORDER BY name').all(),
      db.prepare('SELECT id, name, active FROM brands WHERE active = 1 ORDER BY name').all(),
      db.prepare('SELECT id, name, contact_person, email, phone, active FROM suppliers WHERE active = 1 ORDER BY name').all(),
      db.prepare('SELECT id, category_id, name, active FROM sub_categories WHERE active = 1 ORDER BY name').all(),
      db.prepare('SELECT id, name, code, symbol, active FROM currencies WHERE active = 1 ORDER BY name').all(),
      db.prepare('SELECT id, name, email, site, suffix, active FROM sub_areas WHERE active = 1 ORDER BY name').all()
    ]);

    res.json({
      status: 'success',
      data: {
        sites: sites.results || sites,
        categories: categories.results || categories,
        brands: brands.results || brands,
        suppliers: suppliers.results || suppliers,
        subCategories: subCategories.results || subCategories,
        currencies: currencies.results || currencies,
        subAreas: subAreas.results || subAreas
      }
    });
  } catch (err) {
    console.error('Get validation data error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/reference/sites
 */
router.get('/sites', async (req, res) => {
  try {
    const db = req.app.locals.db;
    const stmt = await db.prepare(`SELECT id, site_id, name, code,
      COALESCE(NULLIF(TRIM(suffix), ''), NULLIF(TRIM(code), ''), NULLIF(TRIM(site_id), '')) AS suffix,
      email, active, address, latitude, longitude FROM sites WHERE active = 1 ORDER BY name`);
    const result = await stmt.all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get sites error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/reference/categories
 */
router.get('/categories', async (req, res) => {
  try {
    const db = req.app.locals.db;
    const stmt = await db.prepare('SELECT id, name, active FROM categories WHERE active = 1 ORDER BY name');
    const result = await stmt.all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get categories error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/reference/brands
 */
router.get('/brands', async (req, res) => {
  try {
    const db = req.app.locals.db;
    const stmt = await db.prepare('SELECT id, name, active FROM brands WHERE active = 1 ORDER BY name');
    const result = await stmt.all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get brands error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/v1/reference/suppliers
 */
router.get('/suppliers', async (req, res) => {
  try {
    const db = req.app.locals.db;
    const stmt = await db.prepare('SELECT id, name, contact_person, email, phone, active FROM suppliers WHERE active = 1 ORDER BY name');
    const result = await stmt.all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get suppliers error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

const authIfIncludeInactive = (req, res, next) => {
  const inc = String(req.query.includeInactive || '').trim().toLowerCase();
  if (inc === '1' || inc === 'true') {
    return authenticateToken(req, res, () => requirePermission('admin_currencies', 'view')(req, res, next));
  }
  return next();
};

/**
 * GET /api/v1/reference/currencies
 * Returns active currencies (or all currencies with ?includeInactive=1 for Admin).
 */
router.get('/currencies', authIfIncludeInactive, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const inc = String(req.query.includeInactive || '').trim().toLowerCase();
    const includeInactive = inc === '1' || inc === 'true';
    const sql = includeInactive
      ? 'SELECT id, name, code, symbol, active, created_at FROM currencies ORDER BY name'
      : 'SELECT id, name, code, symbol, active FROM currencies WHERE active = 1 ORDER BY name';
    const stmt = await db.prepare(sql);
    const result = await stmt.all();
    res.json({ status: 'success', data: result.results || result });
  } catch (err) {
    console.error('Get currencies error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * POST /api/v1/reference/currencies
 */
router.post('/currencies', authenticateToken, requirePermission('admin_currencies', 'edit'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { name, code, symbol, active } = normalizeCurrencyPayload(req.body);
    if (!name) {
      return res.status(400).json({ status: 'error', message: 'Currency name is required' });
    }
    const duplicate = await findDuplicateCurrency(db, name, code);
    if (duplicate) {
      return res.status(409).json({ status: 'error', message: 'A currency with that name or code already exists' });
    }
    const insertStmt = await db.prepare(
      'INSERT INTO currencies (name, code, symbol, active) VALUES (?, ?, ?, ?)'
    );
    const insertRes = await insertStmt.bind(name, code, symbol, active).run();
    const createdId = (insertRes && insertRes.meta && insertRes.meta.last_row_id) || (insertRes && insertRes.lastInsertRowid) || null;
    const created = createdId
      ? await (await db.prepare('SELECT id, name, code, symbol, active, created_at FROM currencies WHERE id = ?')).bind(createdId).first()
      : await (await db.prepare('SELECT id, name, code, symbol, active, created_at FROM currencies WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1')).bind(name).first();
    res.status(201).json({ status: 'success', data: created, message: 'Currency created' });
  } catch (err) {
    console.error('Create currency error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * PUT /api/v1/reference/currencies/:id
 */
router.put('/currencies/:id', authenticateToken, requirePermission('admin_currencies', 'edit'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ status: 'error', message: 'Invalid currency ID' });
    }
    const existing = await (await db.prepare('SELECT id, name, code, symbol, active FROM currencies WHERE id = ?')).bind(id).first();
    if (!existing) {
      return res.status(404).json({ status: 'error', message: 'Currency not found' });
    }
    const { name, code, symbol, active } = normalizeCurrencyPayload(req.body);
    if (!name) {
      return res.status(400).json({ status: 'error', message: 'Currency name is required' });
    }
    const duplicate = await findDuplicateCurrency(db, name, code, id);
    if (duplicate) {
      return res.status(409).json({ status: 'error', message: 'A currency with that name or code already exists' });
    }
    await (await db.prepare(
      'UPDATE currencies SET name = ?, code = ?, symbol = ?, active = ? WHERE id = ?'
    )).bind(name, code, symbol, active, id).run();
    const updated = await (await db.prepare('SELECT id, name, code, symbol, active, created_at FROM currencies WHERE id = ?')).bind(id).first();
    res.json({ status: 'success', data: updated, message: 'Currency updated' });
  } catch (err) {
    console.error('Update currency error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * DELETE /api/v1/reference/currencies/:id
 * Marks currency inactive (active = 0) if referenced in existing records; otherwise deletes it.
 */
router.delete('/currencies/:id', authenticateToken, requirePermission('admin_currencies', 'edit'), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ status: 'error', message: 'Invalid currency ID' });
    }
    const existing = await (await db.prepare('SELECT id, name, code, symbol, active FROM currencies WHERE id = ?')).bind(id).first();
    if (!existing) {
      return res.status(404).json({ status: 'error', message: 'Currency not found' });
    }

    const refCount = await countCurrencyReferences(db, existing);
    if (refCount > 0) {
      await (await db.prepare('UPDATE currencies SET active = 0 WHERE id = ?')).bind(id).run();
      const updated = await (await db.prepare('SELECT id, name, code, symbol, active, created_at FROM currencies WHERE id = ?')).bind(id).first();
      return res.json({
        status: 'success',
        action: 'deactivated',
        data: updated,
        message: 'Currency is in use by existing records and was marked as Inactive instead of deleted.'
      });
    }

    await (await db.prepare('DELETE FROM currencies WHERE id = ?')).bind(id).run();
    res.json({ status: 'success', action: 'deleted', message: 'Currency deleted' });
  } catch (err) {
    console.error('Delete currency error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

module.exports = router;
