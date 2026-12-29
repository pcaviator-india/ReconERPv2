/**
 * Shared stock helper — keeps `stock` (site_id + location_id + geo + product_name +
 * quantity + available_qty) and `stock_ledger` strictly consistent across:
 *   - Stock Count (ScannerJS -> saveStockCount)
 *   - Inventory Movements (bulkIssueItems, bulkReturnItems, REST /movements/bulk-issue)
 *   - Intra-Site Transfers (despatch, receive, cancel)
 *   - Guía de Despacho (create/despatch, receive)
 */

async function queryOne(db, sql, params = []) {
  const stmt = await db.prepare(sql);
  return await stmt.bind(...params).first();
}

async function exec(db, sql, params = []) {
  const stmt = await db.prepare(sql);
  return await stmt.bind(...params).run();
}

/**
 * Read `allowNegativeStock` flag from the `config` table.
 * Defaults to false (clamp at 0) when missing or invalid.
 */
async function isNegativeStockAllowed(db) {
  try {
    const row = await queryOne(
      db,
      "SELECT value FROM config WHERE key = 'allowNegativeStock' LIMIT 1"
    );
    if (!row || row.value === null || row.value === undefined) return false;
    return ['true', '1', 'yes'].includes(String(row.value).trim().toLowerCase());
  } catch (e) {
    return false;
  }
}

/**
 * Resolve a site by numeric ID, name, code, or suffix.
 * Returns { id, name } or null.
 */
async function resolveSite(db, siteIdOrName) {
  if (siteIdOrName === undefined || siteIdOrName === null) return null;
  const raw = String(siteIdOrName).trim();
  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    const byId = await queryOne(
      db,
      'SELECT id, name FROM sites WHERE id = ? LIMIT 1',
      [parseInt(raw, 10)]
    );
    if (byId) return byId;
  }

  const byName = await queryOne(
    db,
    `SELECT id, name FROM sites
     WHERE LOWER(TRIM(name)) = LOWER(?)
        OR LOWER(TRIM(COALESCE(code, ''))) = LOWER(?)
        OR LOWER(TRIM(COALESCE(suffix, ''))) = LOWER(?)
     LIMIT 1`,
    [raw, raw, raw]
  );
  return byName || null;
}

/**
 * Resolve a product by numeric id, geo, or pn.
 * Returns { id, geo, name } or null.
 */
async function resolveProduct(db, identifier) {
  if (identifier === undefined || identifier === null) return null;
  const raw = String(identifier).trim();
  if (!raw) return null;

  const byGeoOrPn = await queryOne(
    db,
    `SELECT id, geo, name FROM products
     WHERE geo = ? OR pn = ?
     LIMIT 1`,
    [raw, raw]
  );
  if (byGeoOrPn) return byGeoOrPn;

  if (/^\d+$/.test(raw)) {
    return await queryOne(
      db,
      'SELECT id, geo, name FROM products WHERE id = ? LIMIT 1',
      [parseInt(raw, 10)]
    );
  }
  return null;
}

/**
 * Find an existing active stock row matching either site_id OR location_id name.
 */
async function findStockRow(db, { itemId, siteId = null, locationId = '' }) {
  if (!itemId) return null;
  const loc = String(locationId || '').trim();

  if (siteId !== null && siteId !== undefined && loc) {
    return await queryOne(
      db,
      `SELECT id, item_id, site_id, location_id, location_type, quantity, reserved_qty, available_qty, geo, product_name
       FROM stock
       WHERE item_id = ?
         AND is_active = 1
         AND (site_id = ? OR LOWER(TRIM(COALESCE(location_id, ''))) = LOWER(?))
       ORDER BY (CASE WHEN site_id = ? THEN 0 ELSE 1 END), id ASC
       LIMIT 1`,
      [itemId, siteId, loc, siteId]
    );
  }

  if (siteId !== null && siteId !== undefined) {
    return await queryOne(
      db,
      `SELECT id, item_id, site_id, location_id, location_type, quantity, reserved_qty, available_qty, geo, product_name
       FROM stock
       WHERE item_id = ? AND is_active = 1 AND site_id = ?
       LIMIT 1`,
      [itemId, siteId]
    );
  }

  if (loc) {
    return await queryOne(
      db,
      `SELECT id, item_id, site_id, location_id, location_type, quantity, reserved_qty, available_qty, geo, product_name
       FROM stock
       WHERE item_id = ? AND is_active = 1 AND LOWER(TRIM(COALESCE(location_id, ''))) = LOWER(?)
       LIMIT 1`,
      [itemId, loc]
    );
  }

  return null;
}

/**
 * Upsert a stock row and append a matching stock_ledger entry.
 *
 * Pass EITHER:
 *   - `delta`: relative change (positive to add, negative to deduct; clamped at 0)
 *   - `setQuantity`: absolute target quantity (e.g. StockCount replace mode)
 *
 * Always keeps `site_id`, `location_id`, `geo`, `product_name`, `quantity`,
 * and `available_qty` consistent.
 */
async function adjustStock(db, {
  itemId,
  product = null,
  siteId = null,
  locationId = '',
  locationType = 'Site',
  delta = null,
  setQuantity = null,
  userName = 'System',
  txType = 'ADJUST',
  referenceId = null,
  referenceType = null,
  comments = '',
  createdAt = null,
  ledgerSkipIfZero = false
}) {
  if (!itemId && product && product.id) {
    itemId = product.id;
  }
  if (!itemId) return null;

  const prod = product || await resolveProduct(db, itemId);
  const site = (siteId !== null && siteId !== undefined && locationId)
    ? { id: siteId, name: String(locationId).trim() }
    : await resolveSite(db, siteId !== null && siteId !== undefined ? siteId : locationId);

  const resolvedSiteId = site ? site.id : (siteId || null);
  const resolvedLocId = site ? site.name : String(locationId || '').trim();
  const geo = prod && prod.geo ? String(prod.geo) : '';
  const productName = prod && prod.name ? String(prod.name) : '';

  const existing = await findStockRow(db, {
    itemId,
    siteId: resolvedSiteId,
    locationId: resolvedLocId
  });

  const allowNegative = await isNegativeStockAllowed(db);
  const oldQty = existing ? (Number(existing.quantity) || 0) : 0;
  const reserved = existing ? (Number(existing.reserved_qty) || 0) : 0;

  let newQty;
  if (setQuantity !== null && setQuantity !== undefined) {
    const target = Number(setQuantity) || 0;
    newQty = allowNegative ? target : Math.max(0, target);
  } else {
    const rawNew = oldQty + (Number(delta) || 0);
    newQty = allowNegative ? rawNew : Math.max(0, rawNew);
  }

  const actualDelta = newQty - oldQty;
  const rawAvail = newQty - reserved;
  const newAvail = allowNegative ? rawAvail : Math.max(0, rawAvail);
  const ts = createdAt || new Date().toISOString();

  let stockId;
  if (existing) {
    stockId = existing.id;
    await exec(
      db,
      `UPDATE stock
       SET site_id = COALESCE(?, site_id),
           location_id = CASE WHEN ? != '' THEN ? ELSE location_id END,
           location_type = COALESCE(NULLIF(location_type, ''), ?),
           geo = COALESCE(NULLIF(geo, ''), ?),
           product_name = COALESCE(NULLIF(product_name, ''), ?),
           quantity = ?,
           available_qty = ?,
           updated_by = ?,
           last_updated = ?
       WHERE id = ?`,
      [
        resolvedSiteId,
        resolvedLocId,
        resolvedLocId,
        locationType,
        geo,
        productName,
        newQty,
        newAvail,
        userName,
        ts,
        stockId
      ]
    );
  } else {
    const ins = await exec(
      db,
      `INSERT INTO stock (
         item_id, site_id, product_name, location_type, location_id, geo,
         quantity, reserved_qty, available_qty, is_active, last_updated, updated_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 1, ?, ?, ?)`,
      [
        itemId,
        resolvedSiteId,
        productName,
        locationType,
        resolvedLocId,
        geo,
        newQty,
        newAvail,
        ts,
        userName,
        ts
      ]
    );
    stockId = (ins && ins.meta && ins.meta.last_row_id) || null;
  }

  if (!ledgerSkipIfZero || actualDelta !== 0) {
    await exec(
      db,
      `INSERT INTO stock_ledger (
         item_id, location_type, location_id, geo, product_name,
         qty_change, new_balance, transaction_type, reference_id, reference_type,
         comments, user_name, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        itemId,
        locationType,
        resolvedLocId || (resolvedSiteId !== null ? String(resolvedSiteId) : ''),
        geo,
        productName,
        actualDelta,
        newQty,
        txType,
        referenceId !== null && referenceId !== undefined ? String(referenceId) : null,
        referenceType,
        comments,
        userName,
        ts
      ]
    );
  }

  return {
    stockId,
    itemId,
    siteId: resolvedSiteId,
    locationId: resolvedLocId,
    oldQty,
    newQty,
    availableQty: newAvail,
    delta: actualDelta
  };
}

module.exports = {
  resolveSite,
  resolveProduct,
  findStockRow,
  isNegativeStockAllowed,
  adjustStock
};
