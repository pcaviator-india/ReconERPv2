function resolveSiteSuffix(siteRow, fallback = '') {
  if (!siteRow || typeof siteRow !== 'object') return fallback;
  const candidates = [siteRow.suffix, siteRow.code, siteRow.site_id];
  for (const value of candidates) {
    const trimmed = String(value == null ? '' : value).trim();
    if (trimmed) return trimmed;
  }
  return fallback;
}

function numberPart(value, fallback) {
  const normalized = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return normalized || fallback;
}

async function nextRequisitionNumber(db, siteSuffix, category) {
  await (await db.prepare(`
    CREATE TABLE IF NOT EXISTS requisition_sequences (
      sequence_key TEXT PRIMARY KEY,
      last_number INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `)).run();

  const [config, rows] = await Promise.all([
    (await db.prepare("SELECT value FROM config WHERE key = 'req_no_counter' LIMIT 1")).first(),
    (await db.prepare('SELECT requisition_no FROM requisitions')).all()
  ]);
  const configured = Number.parseInt(config && config.value, 10);
  const maxExisting = (rows.results || rows).reduce((max, row) => {
    const match = String(row.requisition_no || '').match(/^REQ-(\d+)/i);
    return match ? Math.max(max, Number.parseInt(match[1], 10)) : max;
  }, 0);
  const minimum = Number.isFinite(configured) ? Math.max(configured, maxExisting) : maxExisting;

  await (await db.prepare(`
    INSERT OR IGNORE INTO requisition_sequences (sequence_key, last_number)
    VALUES ('requisition_no', ?)
  `)).bind(minimum).run();

  const result = await (await db.prepare(`
    UPDATE requisition_sequences
    SET last_number = MAX(last_number, ?) + 1, updated_at = CURRENT_TIMESTAMP
    WHERE sequence_key = 'requisition_no'
    RETURNING last_number
  `)).bind(minimum).first();

  const nextNumber = Number(result && result.last_number);
  if (!Number.isSafeInteger(nextNumber) || nextNumber <= 0) {
    throw new Error('Unable to allocate requisition number');
  }

  const suffix = numberPart(siteSuffix, 'REQ');
  const categoryPart = numberPart(category, 'GENERAL');
  return `REQ-${nextNumber}-${suffix}-${categoryPart}`;
}

module.exports = { nextRequisitionNumber, resolveSiteSuffix };
