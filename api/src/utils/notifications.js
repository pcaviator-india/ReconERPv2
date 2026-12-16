/**
 * Resolve a comma-separated emails string into a trimmed, deduplicated array.
 * @param {string|null|undefined} emails
 * @returns {string[]}
 */
function parseEmails(emails) {
  if (!emails) return [];
  return String(emails)
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e, i, arr) => e && arr.indexOf(e) === i);
}

/**
 * Check whether a user has in-app notifications enabled for a category.
 * Returns true when no preference row exists (default ON).
 * @param {object} db
 * @param {string} userId
 * @param {string} category
 * @returns {Promise<boolean>}
 */
async function isInAppEnabled(db, userId, category) {
  try {
    const stmt = await db.prepare(
      'SELECT in_app FROM notification_preferences WHERE user_id = ? AND category = ?'
    );
    const row = await stmt.bind(userId, category).first();
    if (!row) return true;
    return Number(row.in_app) === 1;
  } catch (err) {
    console.warn('[notifications] isInAppEnabled fallback to true:', err.message);
    return true;
  }
}

/**
 * Check whether a user is subscribed to a specific record (related_type/related_id).
 * Returns true when no subscription row exists (default ON = auto-subscribed on create).
 * @param {object} db
 * @param {string} userId
 * @param {string} relatedType  'requisition' | 'quote'
 * @param {string} relatedId
 * @returns {Promise<boolean>}
 */
async function isSubscribedToRecord(db, userId, relatedType, relatedId) {
  try {
    const stmt = await db.prepare(
      'SELECT subscribed FROM notification_subscriptions WHERE user_id = ? AND related_type = ? AND related_id = ?'
    );
    const row = await stmt.bind(userId, relatedType, relatedId).first();
    if (!row) return true;
    return Number(row.subscribed) === 1;
  } catch (err) {
    console.warn('[notifications] isSubscribedToRecord fallback to true:', err.message);
    return true;
  }
}

/**
 * Look up system user ids whose email matches one of the given emails,
 * excluding any email that matches a supplier email.
 * @param {object} db
 * @param {string[]} emails
 * @returns {Promise<string[]>} unique user_ids
 */
async function resolveRecipientUserIds(db, emails) {
  if (!emails || emails.length === 0) return [];

  const placeholders = emails.map(() => '?').join(',');
  const [userStmt, supplierStmt] = await Promise.all([
    db.prepare(`SELECT user_id, email FROM users WHERE LOWER(email) IN (${placeholders}) AND is_active = 1`),
    db.prepare(`SELECT email FROM suppliers WHERE email IS NOT NULL AND email <> '' AND LOWER(email) IN (${placeholders})`),
  ]);

  const [userRows, supplierRows] = await Promise.all([
    userStmt.bind(...emails).all(),
    supplierStmt.bind(...emails).all(),
  ]);

  const supplierEmails = new Set(
    (supplierRows.results || supplierRows).map((r) => String(r.email || '').trim().toLowerCase())
  );

  const filtered = [];
  const seen = new Set();
  for (const r of (userRows.results || userRows)) {
    const email = String(r.email || '').trim().toLowerCase();
    if (supplierEmails.has(email)) continue;
    if (!seen.has(r.user_id)) {
      seen.add(r.user_id);
      filtered.push(r.user_id);
    }
  }
  return filtered;
}

/**
 * Create a single notification row for a user, if preferences/subscription allow.
 * @param {object} db
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.title
 * @param {string} [params.body]
 * @param {string} [params.type='info']
 * @param {string} [params.category='general']
 * @param {string} [params.relatedType]
 * @param {string} [params.relatedId]
 * @returns {Promise<{id?: string, skipped?: boolean, reason?: string}>}
 */
async function createNotification(db, { userId, title, body = null, type = 'info', category = 'general', relatedType = null, relatedId = null }) {
  const enabled = await isInAppEnabled(db, userId, category);
  if (!enabled) {
    return { skipped: true, reason: 'in_app disabled for category' };
  }

  if (relatedType && relatedId) {
    const subscribed = await isSubscribedToRecord(db, userId, relatedType, relatedId);
    if (!subscribed) {
      return { skipped: true, reason: 'unsubscribed from record' };
    }
  }

  const stmt = await db.prepare(`
    INSERT INTO notifications (user_id, title, body, type, category, related_type, related_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const result = await stmt.bind(
    userId,
    title,
    body || null,
    type,
    category,
    relatedType || null,
    relatedId || null
  ).run();

  return { id: result.meta.last_row_id };
}

/**
 * Emit a real-time notification event to a user via socket.io (local/Node only).
 * Safe to call when io is null (Cloudflare Workers).
 * @param {object} appLocals
 * @param {string} userId
 * @param {object} notification
 */
function emitToUser(appLocals, userId, notification) {
  try {
    const io = appLocals && appLocals.io;
    const toUser = appLocals && appLocals.toUser;
    if (io && toUser && typeof toUser === 'function') {
      toUser(userId, 'notification', notification);
    }
  } catch (err) {
    console.warn('[notifications] emitToUser failed:', err.message);
  }
}

/**
 * Notify recipients of a requisition event.
 * Recipients = system users matched from requisition.emails (supplier emails excluded).
 * @param {object} db
 * @param {object} appLocals
 * @param {object} requisition  { id, requisition_no, emails, created_by, ... }
 * @param {string} event  'created' | 'edited' | 'approved' | 'deleted'
 * @param {string} [actorUserId]
 * @returns {Promise<{sent: number, skipped: number}>}
 */
async function notifyRequisitionEvent(db, appLocals, requisition, event, actorUserId) {
  const emails = parseEmails(requisition.emails);
  const recipientIds = await resolveRecipientUserIds(db, emails);

  const meta = requisition.requisition_no ? `REQ ${requisition.requisition_no}` : `requisition #${requisition.id}`;
  const templates = {
    created: {
      title: `Requirement created: ${meta}`,
      body: `A new requirement has been created.`,
      type: 'info',
      category: 'req_created',
    },
    edited: {
      title: `Requirement edited: ${meta}`,
      body: `Requirement ${meta} was modified.`,
      type: 'warning',
      category: 'req_edited',
    },
    approved: {
      title: `Requirement approved: ${meta}`,
      body: `Requirement ${meta} has been approved.`,
      type: 'success',
      category: 'req_approved',
    },
    deleted: {
      title: `Requirement deleted: ${meta}`,
      body: `Requirement ${meta} was deleted.`,
      type: 'error',
      category: 'req_deleted',
    },
  };
  const t = templates[event] || templates.created;

  let sent = 0;
  let skipped = 0;
  for (const userId of recipientIds) {
    if (actorUserId && userId === actorUserId) {
      skipped += 1;
      continue;
    }
    const result = await createNotification(db, {
      userId,
      title: t.title,
      body: t.body,
      type: t.type,
      category: t.category,
      relatedType: 'requisition',
      relatedId: requisition.id,
    });
    if (result.skipped) {
      skipped += 1;
      continue;
    }
    sent += 1;
    emitToUser(appLocals, userId, {
      id: result.id,
      title: t.title,
      body: t.body,
      type: t.type,
      category: t.category,
      related_type: 'requisition',
      related_id: requisition.id,
      created_at: new Date().toISOString(),
    });
  }
  return { sent, skipped };
}

/**
 * Notify recipients of a quote event.
 * Recipients = system users matched from quote.emails (supplier emails excluded).
 * @param {object} db
 * @param {object} appLocals
 * @param {object} quote  { id, quote_no, emails, created_by, ... }
 * @param {string} event  'created' | 'edited' | 'approved' | 'sent' | 'despatched' | 'received' | 'final_received' | 'deleted'
 * @param {string} [actorUserId]
 * @returns {Promise<{sent: number, skipped: number}>}
 */
async function notifyQuoteEvent(db, appLocals, quote, event, actorUserId) {
  const emails = parseEmails(quote.emails);
  const recipientIds = await resolveRecipientUserIds(db, emails);

  const meta = quote.quote_no ? `Quote ${quote.quote_no}` : `quote #${quote.id}`;
  const templates = {
    created: {
      title: `Quote created: ${meta}`,
      body: `A new quote has been created.`,
      type: 'info',
      category: 'quote_created',
    },
    edited: {
      title: `Quote edited: ${meta}`,
      body: `Quote ${meta} was modified.`,
      type: 'warning',
      category: 'quote_edited',
    },
    approved: {
      title: `Quote approved: ${meta}`,
      body: `Quote ${meta} has been approved.`,
      type: 'success',
      category: 'quote_approved',
    },
    sent: {
      title: `Quote sent to supplier: ${meta}`,
      body: `Quote ${meta} has been sent to the supplier.`,
      type: 'info',
      category: 'quote_sent',
    },
    despatched: {
      title: `Quote despatched: ${meta}`,
      body: `Quote ${meta} has been despatched.`,
      type: 'info',
      category: 'quote_despatched',
    },
    received: {
      title: `Quote received (partial): ${meta}`,
      body: `Quote ${meta} has been partially received.`,
      type: 'success',
      category: 'quote_received',
    },
    final_received: {
      title: `Quote fully received: ${meta}`,
      body: `Quote ${meta} has been fully received.`,
      type: 'success',
      category: 'quote_final_received',
    },
    deleted: {
      title: `Quote deleted: ${meta}`,
      body: `Quote ${meta} was deleted.`,
      type: 'error',
      category: 'quote_deleted',
    },
  };
  const t = templates[event] || templates.created;

  let sent = 0;
  let skipped = 0;
  for (const userId of recipientIds) {
    if (actorUserId && userId === actorUserId) {
      skipped += 1;
      continue;
    }
    const result = await createNotification(db, {
      userId,
      title: t.title,
      body: t.body,
      type: t.type,
      category: t.category,
      relatedType: 'quote',
      relatedId: quote.id,
    });
    if (result.skipped) {
      skipped += 1;
      continue;
    }
    sent += 1;
    emitToUser(appLocals, userId, {
      id: result.id,
      title: t.title,
      body: t.body,
      type: t.type,
      category: t.category,
      related_type: 'quote',
      related_id: quote.id,
      created_at: new Date().toISOString(),
    });
  }
  return { sent, skipped };
}

/**
 * Auto-subscribe email-matched system users to a newly created record.
 * @param {object} db
 * @param {string[]} emails
 * @param {string} relatedType  'requisition' | 'quote'
 * @param {string} relatedId
 */
async function autoSubscribeEmails(db, emails, relatedType, relatedId) {
  const recipientIds = await resolveRecipientUserIds(db, emails);
  if (recipientIds.length === 0) return;

  const upsert = await db.prepare(`
    INSERT INTO notification_subscriptions (user_id, related_type, related_id, subscribed)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(user_id, related_type, related_id) DO UPDATE SET subscribed = 1, updated_at = CURRENT_TIMESTAMP
  `);
  for (const userId of recipientIds) {
    await upsert.bind(userId, relatedType, relatedId).run();
  }
}

module.exports = {
  parseEmails,
  isInAppEnabled,
  isSubscribedToRecord,
  resolveRecipientUserIds,
  createNotification,
  emitToUser,
  notifyRequisitionEvent,
  notifyQuoteEvent,
  autoSubscribeEmails,
};
