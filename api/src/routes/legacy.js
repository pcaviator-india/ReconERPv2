const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const { nextRequisitionNumber, resolveSiteSuffix } = require('../utils/requisition-number');
const { resolveSite, resolveProduct, adjustStock } = require('../utils/stock-helper');
const {
  notifyQuoteEvent,
  notifyRequisitionEvent,
  autoSubscribeEmails,
  parseEmails,
} = require('../utils/notifications');
let PDFDocument = null;
try {
  PDFDocument = require('pdfkit');
} catch (e) {
  // pdfkit not loaded
}

let graphTokenCache = { token: null, expiresAt: 0 };

async function getGraphAccessToken() {
  if (graphTokenCache.token && Date.now() < graphTokenCache.expiresAt) return graphTokenCache.token;
  const tenantId = process.env.GRAPH_TENANT_ID;
  const clientId = process.env.GRAPH_CLIENT_ID;
  const clientSecret = process.env.GRAPH_CLIENT_SECRET;
  if (!tenantId || !clientId || !clientSecret) return null;

  const response = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials'
    })
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) {
    throw new Error(`Graph token request failed (${response.status})`);
  }
  graphTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) * 1000) - 60000
  };
  return data.access_token;
}

function escapeEmailHtml(val) {
  return String(val == null ? '' : val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function extractSupplierNotesText(item) {
  if (!item) return '';
  const parts = [];
  if (Array.isArray(item.reqSupplierNotes)) {
    item.reqSupplierNotes.forEach((n) => {
      const note = String((n && n.notes) || '').trim();
      if (!note) return;
      const ref = String((n && n.ref) || '').trim();
      parts.push(ref ? `${ref}: ${note}` : note);
    });
  }
  if (!parts.length && item.supplierNotes != null) {
    const single = String(item.supplierNotes).trim();
    if (single) parts.push(single);
  }
  return parts.join(' | ');
}

function buildReqItemsTable(items, opts = {}) {
  if (!Array.isArray(items) || items.length === 0) return '';
  const supplierFacing = Boolean(opts && opts.supplierFacing);
  const showSupplierNotesCol = supplierFacing
    ? items.some((i) => extractSupplierNotesText(i) !== '')
    : false;
  const showNotesCol = !supplierFacing || showSupplierNotesCol;

  const rows = items.map(i => {
    const geo = escapeEmailHtml(String(i.geo || i.product_geo || '').trim());
    const pn = escapeEmailHtml(String(i.pn || i.p || i.product_pn || '').trim());
    const desc = escapeEmailHtml(String(i.es || i.req_desc || i.desc || i.description || i.en || '').trim());
    const qty = Number(i.qty || i.quantity || i.quantity_requested || i.cant || 0);
    const notesRaw = supplierFacing
      ? extractSupplierNotesText(i)
      : String(i.itemNotes || i.notes || '').trim();
    const notesHtml = escapeEmailHtml(notesRaw).replace(/\r?\n/g, '<br>');
    // Item images: stored as JSON array string or comma-separated Drive URLs
    let imagesHtml = '';
    try {
      const imgs = Array.isArray(i.images) ? i.images : (typeof i.images === 'string' && i.images.trim() ? JSON.parse(i.images) : null);
      if (Array.isArray(imgs) && imgs.length) {
        imagesHtml = imgs.map(u => `<img src="${escapeEmailHtml(String(u).trim())}" style="max-width:60px;max-height:60px;margin:2px;border:1px solid #ddd;" alt="item image">`).join('');
      }
    } catch (e) {
      // If images is a raw URL string, show it directly
      if (typeof i.images === 'string' && i.images.trim() && i.images.startsWith('http')) {
        imagesHtml = `<img src="${escapeEmailHtml(i.images.trim())}" style="max-width:60px;max-height:60px;margin:2px;border:1px solid #ddd;" alt="item image">`;
      }
    }
    return `<tr>
      <td style="border:1px solid #ddd;padding:4px;">${geo}</td>
      <td style="border:1px solid #ddd;padding:4px;">${pn}</td>
      <td style="border:1px solid #ddd;padding:4px;">${desc}</td>
      <td style="border:1px solid #ddd;padding:4px;text-align:center;">${qty}</td>
      ${showNotesCol ? `<td style="border:1px solid #ddd;padding:4px;">${notesHtml || '—'}</td>` : ''}
      <td style="border:1px solid #ddd;padding:4px;text-align:center;">${imagesHtml || '—'}</td>
    </tr>`;
  }).join('');
  const notesHeader = supplierFacing ? 'Notas / Notes (Proveedor)' : 'Notes';
  return `
    <table style="border-collapse:collapse;width:100%;font-family:Arial,sans-serif;font-size:12px;margin:12px 0;">
      <thead>
        <tr style="background:#f2f2f2;">
          <th style="border:1px solid #ddd;padding:4px;text-align:left;">Geo</th>
          <th style="border:1px solid #ddd;padding:4px;text-align:left;">P/N</th>
          <th style="border:1px solid #ddd;padding:4px;text-align:left;">Description</th>
          <th style="border:1px solid #ddd;padding:4px;text-align:center;">Qty</th>
          ${showNotesCol ? `<th style="border:1px solid #ddd;padding:4px;text-align:left;">${notesHeader}</th>` : ''}
          <th style="border:1px solid #ddd;padding:4px;text-align:center;">Images</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

async function sendRequirementEmail(db, shipment, orderId, authenticatedUser) {
  const sender = String(authenticatedUser && authenticatedUser.email || '').trim().toLowerCase();
  if (!sender || !/@recondrilling\.com$/i.test(sender)) {
    return {
      emailSent: false,
      emailError: 'Email was not sent: the logged-in user must have a recondrilling.com email address.'
    };
  }

  const token = await getGraphAccessToken();
  if (!token) return { emailSent: false, emailError: 'Microsoft Graph credentials are not configured.' };

  const recipients = (value) => String(value || '')
    .split(/[;, \n]+/)
    .map((email) => email.trim())
    .filter(Boolean)
    .map((address) => ({ emailAddress: { address } }));

  // Build the full email body: header info + user's message + item table + signature + company logo
  const userBody = shipment.body || '';
  const itemsTable = buildReqItemsTable(shipment.items);
  const createdBy = String(shipment.createdBy || shipment.userName || '').trim();
  const solicitedBy = String(shipment.solicitedBy || shipment.userName || '').trim();
  const headerInfo = `
    <div style="margin-bottom:12px;font-size:12px;color:#555;">
      <strong>Req No:</strong> ${orderId}<br>
      ${createdBy ? `<strong>Created By:</strong> ${createdBy}<br>` : ''}
      ${solicitedBy ? `<strong>Solicitated By:</strong> ${solicitedBy}<br>` : ''}
    </div>`;
  const signatureHtml = shipment.signature ? `<div style="margin-top:16px;font-size:11px;color:#555;">${shipment.signature}</div>` : '';

  // Company logo at bottom with signature (from config table)
  const logoRow = await queryOne(db, "SELECT value FROM config WHERE key = 'company_logo' LIMIT 1");
  const logoUrl = logoRow ? String(logoRow.value || '').trim() : '';
  const logoBottomHtml = logoUrl ? `<div style="margin-top:16px;text-align:center;"><img src="${logoUrl}" style="max-height:50px;max-width:160px;" alt="Company Logo"></div>` : '';

  const emailContent = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;">
      ${headerInfo}
      ${userBody ? `<div style="margin-bottom:12px;">${userBody}</div>` : ''}
      <h3 style="font-size:14px;margin:0 0 8px 0;">Items</h3>
      ${itemsTable || '<p style="font-size:12px;color:#666;">No items.</p>'}
      ${signatureHtml}
      ${logoBottomHtml}
    </div>`;

  const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: {
        subject: shipment.subject || `REQ ${orderId} - Material Requirement`,
        body: { contentType: 'HTML', content: emailContent || 'Material Requirement Created' },
        toRecipients: recipients(shipment.to),
        ccRecipients: recipients(shipment.cc)
      },
      saveToSentItems: true
    })
  });
  if (!response.ok) {
    const detail = await response.text();
    return { emailSent: false, emailError: `Graph send failed (${response.status}): ${detail.slice(0, 300)}` };
  }
  return { emailSent: true, emailService: 'Microsoft Graph' };
}

// Normalize statement results across drivers:
// better-sqlite3 -> { results: [...] }, D1/Cloudflare -> [...] directly.
const allRows = (result) => result && result.results !== undefined ? result.results : result;

// Movement_Val asset types â†’ their column in the `movement_val` table.
// Mirrors GestionActivosGS.getSheetColForType().
const ASSET_TYPE_COLUMN = {
  maquinaria: 'maquinaria',
  generadores: 'generadores',
  vehiculos: 'vehiculos'
};

// GestionActivosGS.isAuthorizedRole â€” only admin/manager may edit assets.
const isAuthorizedRole = (role) => {
  const r = String(role || '').trim().toLowerCase();
  return r === 'admin' || r === 'manager';
};

// Maps a raw lifecycle status string to the canonical stage name.
// Ported from CÃ³digo.js normalizeStage() inside getLifecycleReportData.
const normalizeLifecycleStage = (s) => {
  if (!s) return '';
  const x = String(s).toLowerCase();
  // "Not Quoted" must be matched BEFORE the bare "quot" check.
  if ((x.includes('not') && x.includes('quot')) || x.includes('no cotiz') || x.includes('sin cotiz')) return 'Not Quoted';
  if (x.includes('final')) return 'Final Received';
  if (x.includes('po') || x.includes('orden') || x.includes('ordered') || x.includes('comprad')) return 'PO Created';
  if (x.includes('approv') || x.includes('aprob')) return 'Approved';
  if (x.includes('despatch') || x.includes('despach')) return 'Despatched';
  if (x.includes('received') || x.includes('recib')) return 'Received';
  if (x.includes('quot') || x.includes('cotiz')) return 'Quoted';
  if (x.includes('rfq') || x.includes('sent')) return 'Sent';
  if (x.includes('pend')) return 'Pending';
  return s;
};

// Requirement-level stage precedence (highest first).
const LIFECYCLE_PRECEDENCE = [
  'Final Received', 'PO Created', 'Despatched', 'Approved',
  'Quoted', 'Sent', 'Pending', 'Not Quoted', 'Created'
];

// Builds the lifecycle entries from the requirement map built by
// getLifecycleReportData(). Ported from CÃ³digo.js.
const buildLifecycleEntries = (reqMap) => {
  return Object.keys(reqMap).map((orderId) => {
    const req = reqMap[orderId];
    // STORE orders cap at "Received".
    const isStore = String(req.site || '').trim().toLowerCase() === 'store';
    const stages = new Set();
    let totalQuotedValue = 0;

    req.items.forEach((it) => {
      let itemStage = 'Pending';
      if (it.quotes && it.quotes.length) {
        let latest = it.quotes[0];
        let latestTime = latest.timestampIso ? new Date(latest.timestampIso).getTime() : 0;
        for (let j = 1; j < it.quotes.length; j++) {
          const cand = it.quotes[j];
          const candTime = cand.timestampIso ? new Date(cand.timestampIso).getTime() : 0;
          if (candTime > latestTime) { latest = cand; latestTime = candTime; }
        }
        itemStage = latest.estado || latest.status || itemStage;
        totalQuotedValue += Number(latest.total) || 0;
      }
      let norm = normalizeLifecycleStage(itemStage);
      if (isStore && (norm === 'Final Received' || norm === 'Despatched')) norm = 'Received';
      stages.add(norm || itemStage || 'Pending');
      it.lastKnownStage = norm || itemStage;
    });

    let reqStage = 'Created';
    for (let p = 0; p < LIFECYCLE_PRECEDENCE.length; p++) {
      if ([...stages].some((s) => s === LIFECYCLE_PRECEDENCE[p])) {
        reqStage = LIFECYCLE_PRECEDENCE[p];
        break;
      }
    }
    if (isStore && (reqStage === 'Final Received' || reqStage === 'Despatched')) reqStage = 'Received';

    const quoteIdsArr = Array.from(req.quoteIds || []);
    const suppliersArr = Array.from(req.suppliers || []);

    return {
      orderId: req.orderId,
      createdDate: req.createdDate,
      site: req.site,
      category: req.category,
      creator: req.creator,
      items: req.items,
      quotesCount: quoteIdsArr.length,
      quoteIds: quoteIdsArr,
      supplierCount: suppliersArr.length,
      suppliers: suppliersArr,
      totalQuoted: totalQuotedValue,
      stage: reqStage,
      currentStage: reqStage,
      lastUpdated: req.lastUpdated || req.createdDate || ''
    };
  }).sort((a, b) => {
    const ta = a.lastUpdated ? new Date(a.lastUpdated).getTime() : 0;
    const tb = b.lastUpdated ? new Date(b.lastUpdated).getTime() : 0;
    return tb - ta;
  });
};

// db.prepare() is async; these helpers await it, bind params, and execute.
const queryAll = async (db, sql, params = []) => {
  const stmt = await db.prepare(sql);
  return allRows(await stmt.bind(...params).all());
};
const queryOne = async (db, sql, params = []) => {
  const stmt = await db.prepare(sql);
  return stmt.bind(...params).first();
};
const exec = async (db, sql, params = []) => {
  const stmt = await db.prepare(sql);
  return stmt.bind(...params).run();
};

const PO_REMINDER_STATUS_FLOW = [
  'Pending', 'Not Quoted', 'Quoted', 'Approved',
  'Sent', 'Received', 'Despatched', 'Final Received'
];

function extractManagedFileId_(url) {
  const s = String(url || '').trim();
  const m = s.match(/\/files\/([^/?#]+)\/download/i);
  return m ? decodeURIComponent(m[1]) : '';
}

function normalizeDocDedupKey_(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  const managedId = extractManagedFileId_(raw);
  if (managedId) return `file:${managedId}`;
  const driveMatch = raw.match(/\/d\/([a-zA-Z0-9_-]{10,})/) || raw.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (driveMatch) return `drive:${driveMatch[1]}`;
  return `url:${raw.replace(/\/+$/, '')}`;
}

function classifyAttachmentKind_(name, mime) {
  const m = String(mime || '').toLowerCase();
  const n = String(name || '').toLowerCase();
  if (m.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(n)) return 'image';
  if (m.includes('pdf') || /\.pdf$/i.test(n)) return 'pdf';
  return 'file';
}

async function resolvePoAttachmentInfo_(db, r2, url, fallbackName) {
  const rawUrl = String(url || '').trim();
  if (!rawUrl) return null;
  const fileId = extractManagedFileId_(rawUrl);
  if (fileId) {
    const fileRow = await queryOne(
      db,
      'SELECT id, original_name, r2_key, content_type, size FROM files WHERE id = ? LIMIT 1',
      [fileId]
    );
    if (!fileRow) {
      return { ok: false, label: fallbackName || fileId, reason: 'File record not found.' };
    }
    const label = fileRow.original_name || fallbackName || fileId;
    const mimeType = fileRow.content_type || 'application/octet-stream';
    const kind = classifyAttachmentKind_(label, mimeType);
    if (r2) {
      const head = await r2.head(fileRow.r2_key);
      if (!head) {
        return { ok: false, label, reason: 'File missing from R2 storage.' };
      }
      let previewImg = '';
      if (kind === 'image' && (head.size || fileRow.size || 0) <= 2 * 1024 * 1024) {
        try {
          const obj = await r2.get(fileRow.r2_key);
          if (obj) {
            const buf = Buffer.from(await obj.arrayBuffer());
            previewImg = `data:${mimeType};base64,${buf.toString('base64')}`;
          }
        } catch (_) { /* optional thumbnail preview */ }
      }
      return {
        ok: true,
        url: rawUrl,
        label,
        kind,
        openUrl: rawUrl,
        mimeType,
        sizeBytes: head.size || fileRow.size || 0,
        etag: head.etag || '',
        previewImg,
      };
    }
    return {
      ok: true,
      url: rawUrl,
      label,
      kind,
      openUrl: rawUrl,
      mimeType,
      sizeBytes: fileRow.size || 0,
      etag: '',
      previewImg: '',
    };
  }
  return {
    ok: true,
    url: rawUrl,
    label: fallbackName || rawUrl,
    kind: classifyAttachmentKind_(rawUrl, ''),
    openUrl: rawUrl,
    mimeType: '',
    sizeBytes: 0,
    etag: '',
    previewImg: '',
  };
}

async function resolvePoGraphAttachments_(db, r2, manualAttachments, docEntries) {
  const graphAttachments = [];
  const attachmentFailures = [];
  const manuals = Array.isArray(manualAttachments)
    ? manualAttachments.filter((m) => m && m.contentBase64)
    : (manualAttachments && manualAttachments.contentBase64 ? [manualAttachments] : []);
  const entries = Array.isArray(docEntries) ? docEntries : [];
  const seenContent = new Set();

  for (const manual of manuals) {
    const b64 = String(manual.contentBase64);
    if (seenContent.has(b64)) continue;
    seenContent.add(b64);
    graphAttachments.push({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: String(manual.name || 'quotation_attachment'),
      contentType: String(manual.mimeType || 'application/octet-stream'),
      contentBytes: b64,
    });
  }

  const seenAttachmentKeys = new Set();
  for (const entry of entries) {
    const rawUrl = String((entry && entry.url) || '').trim();
    const fallbackName = String((entry && entry.name) || 'quotation_attachment').trim();
    if (!rawUrl) continue;

    const fileId = extractManagedFileId_(rawUrl);
    const dedupKey = normalizeDocDedupKey_(rawUrl);
    if (seenAttachmentKeys.has(dedupKey)) continue;
    seenAttachmentKeys.add(dedupKey);

    if (fileId) {
      const fileRow = await queryOne(
        db,
        'SELECT id, original_name, r2_key, content_type FROM files WHERE id = ? LIMIT 1',
        [fileId]
      );
      const label = (fileRow && fileRow.original_name) || fallbackName || fileId;
      if (!fileRow) {
        if (!manuals.length) attachmentFailures.push({ label, reason: 'File record not found.' });
        continue;
      }
      if (!r2) {
        if (!manuals.length) attachmentFailures.push({ label, reason: 'R2 storage unavailable in local dev.' });
        continue;
      }
      try {
        const obj = await r2.get(fileRow.r2_key);
        if (!obj) {
          if (!manuals.length) attachmentFailures.push({ label, reason: 'File missing from R2 storage.' });
          continue;
        }
        const buf = Buffer.from(await obj.arrayBuffer());
        const b64 = buf.toString('base64');
        if (seenContent.has(b64)) continue;
        seenContent.add(b64);
        graphAttachments.push({
          '@odata.type': '#microsoft.graph.fileAttachment',
          name: label,
          contentType: fileRow.content_type || 'application/octet-stream',
          contentBytes: b64,
        });
      } catch (err) {
        if (!manuals.length) {
          attachmentFailures.push({ label, reason: err && err.message ? err.message : 'Failed to read file.' });
        }
      }
      continue;
    }

    if (/^https?:\/\//i.test(rawUrl)) {
      try {
        const resp = await fetch(rawUrl, { signal: AbortSignal.timeout(8000) });
        if (!resp.ok) {
          if (!manuals.length) attachmentFailures.push({ label: fallbackName || rawUrl, reason: `HTTP ${resp.status}` });
        } else {
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf.length > 10 * 1024 * 1024) {
            if (!manuals.length) attachmentFailures.push({ label: fallbackName || rawUrl, reason: 'Attachment exceeds 10 MB.' });
          } else {
            const b64 = buf.toString('base64');
            if (seenContent.has(b64)) continue;
            seenContent.add(b64);
            const ct = resp.headers.get('content-type') || 'application/octet-stream';
            graphAttachments.push({
              '@odata.type': '#microsoft.graph.fileAttachment',
              name: fallbackName || 'quotation_attachment',
              contentType: ct.split(';')[0].trim(),
              contentBytes: b64,
            });
          }
        }
      } catch (err) {
        if (!manuals.length) {
          attachmentFailures.push({ label: fallbackName || rawUrl, reason: err && err.message ? err.message : 'Fetch failed.' });
        }
      }
    }
  }
  return { graphAttachments, attachmentFailures };
}

async function buildPoReminderMail_(db, payload, authenticatedUser, r2, draftOnly) {
  payload = payload || {};
  const reqQuoteId = String(payload.quoteId || '').trim();
  const reqOrderId = String(payload.orderId || '').trim();
  const reqSupplier = String(payload.supplier || '').trim();
  const reqCategory = String(payload.category || '').trim();
  const reqQuoteIds = Array.from(new Set(
    (Array.isArray(payload.quoteIds) ? payload.quoteIds : [])
      .concat(reqQuoteId ? [reqQuoteId] : [])
      .map((v) => String(v || '').trim())
      .filter(Boolean)
  ));
  const reqQuoteDbIds = Array.from(new Set(
    (Array.isArray(payload.quoteDbIds) ? payload.quoteDbIds : [])
      .map((v) => String(v || '').trim())
      .filter(Boolean)
  ));
  if (!reqQuoteIds.length && !reqQuoteDbIds.length && !reqOrderId) {
    return { success: false, message: 'Missing quote reference.' };
  }

  const quoteRowsById = new Map();
  const addQuoteRows = (rows) => {
    (rows || []).forEach((r) => {
      if (r && r.id && !quoteRowsById.has(r.id)) quoteRowsById.set(r.id, r);
    });
  };

  if (reqQuoteDbIds.length || reqQuoteIds.length) {
    const conds = [];
    const params = [];
    if (reqQuoteDbIds.length) {
      conds.push(`q.id IN (${reqQuoteDbIds.map(() => '?').join(',')})`);
      params.push(...reqQuoteDbIds);
    }
    if (reqQuoteIds.length) {
      conds.push(`LOWER(TRIM(COALESCE(q.quote_no, ''))) IN (${reqQuoteIds.map(() => 'LOWER(?)').join(',')})`);
      params.push(...reqQuoteIds);
      conds.push(`q.id IN (${reqQuoteIds.map(() => '?').join(',')})`);
      params.push(...reqQuoteIds);
    }
    const matched = await queryAll(db, `
      SELECT q.*, r.requisition_no, r.site AS req_site, r.sub_area, r.sub_area_no,
             r.requested_by, r.emails AS req_emails,
             s.name AS supplier_name, s.email AS supplier_email
      FROM quotes q
      LEFT JOIN requisitions r
        ON q.requisition_id = r.id OR q.requisition_id = r.requisition_no OR q.ref_id = r.requisition_no
      LEFT JOIN suppliers s ON q.supplier_id = s.id
      WHERE ${conds.join(' OR ')}
      ORDER BY q.created_at ASC, q.id ASC
    `, params);
    addQuoteRows(matched);
  }

  // Only fall back to orderId/supplier lookup when no exact quote rows matched by id/quote_no.
  // Otherwise a second quote for the same supplier & requisition (e.g. in "Sent" status)
  // can get merged in and falsely block an "Approved" PO reminder.
  if (reqOrderId && !quoteRowsById.size) {
    const orderRows = await queryAll(db, `
      SELECT q.*, r.requisition_no, r.site AS req_site, r.sub_area, r.sub_area_no,
             r.requested_by, r.emails AS req_emails,
             s.name AS supplier_name, s.email AS supplier_email
      FROM quotes q
      LEFT JOIN requisitions r
        ON q.requisition_id = r.id OR q.requisition_id = r.requisition_no OR q.ref_id = r.requisition_no
      LEFT JOIN suppliers s ON q.supplier_id = s.id
      WHERE TRIM(COALESCE(r.requisition_no, '')) = ?
         OR TRIM(COALESCE(q.requisition_id, '')) = ?
         OR TRIM(COALESCE(q.ref_id, '')) = ?
      ORDER BY q.updated_at DESC, q.created_at DESC
    `, [reqOrderId, reqOrderId, reqOrderId]);
    if (reqSupplier) {
      const supMatches = orderRows.filter((r) => {
        const supOk = String(r.supplier_name || r.supplier || '').trim().toLowerCase() === reqSupplier.toLowerCase();
        if (!supOk) return false;
        if (reqCategory) {
          const cat = String(r.category || '').trim().toUpperCase();
          if (cat && cat !== reqCategory.toUpperCase()) return false;
        }
        return true;
      });
      addQuoteRows(supMatches);
    } else if (!quoteRowsById.size && orderRows.length) {
      addQuoteRows([orderRows[0]]);
    }
  }

  const allQuoteRows = Array.from(quoteRowsById.values());
  if (!allQuoteRows.length) {
    return { success: false, message: 'Quote not found.' };
  }

  const nonDeletedQuotes = allQuoteRows.filter((qr) => String(qr.status || '').trim() !== 'Deleted');
  const activeQuoteRows = nonDeletedQuotes.length ? nonDeletedQuotes : allQuoteRows;
  const quoteRow = activeQuoteRows[activeQuoteRows.length - 1];
  const activeQuoteDbIds = activeQuoteRows.map((qr) => qr.id);
  const quoteNoByDbId = new Map(activeQuoteRows.map((qr) => [qr.id, String(qr.quote_no || qr.id || '').trim()]));
  const quoteReqIdByDbId = new Map(activeQuoteRows.map((qr) => [qr.id, String(qr.requisition_id || '').trim()]));

  const qPlaceholders = activeQuoteDbIds.map(() => '?').join(',');
  const rawItems = await queryAll(db, `
    SELECT qi.*,
           COALESCE(NULLIF(qi.pn, ''), p.pn, '') AS resolved_pn,
           COALESCE(NULLIF(qi.description_es, ''), p.description_es, qi.description_en, '') AS resolved_desc
    FROM quote_items qi
    LEFT JOIN products p ON p.geo = qi.geo
    WHERE qi.quote_id IN (${qPlaceholders})
    ORDER BY qi.id ASC
  `, activeQuoteDbIds);

  // Join requisition_items notes across any linked requisitions
  const linkedReqIds = Array.from(new Set(activeQuoteRows.map((qr) => String(qr.requisition_id || '').trim()).filter(Boolean)));
  const reqItemNotesMap = new Map();
  if (linkedReqIds.length) {
    const rPlaceholders = linkedReqIds.map(() => '?').join(',');
    const riRows = await queryAll(db, `
      SELECT requisition_id, geo, item_notes, supplier_notes, pn, description_es
      FROM requisition_items
      WHERE requisition_id IN (${rPlaceholders})
    `, linkedReqIds);
    riRows.forEach((ri) => {
      const key = `${ri.requisition_id}|${String(ri.geo || '').trim().toUpperCase()}`;
      if (!reqItemNotesMap.has(key)) reqItemNotesMap.set(key, ri);
    });
  }

  const allItems = rawItems.map((it) => {
    const reqId = quoteReqIdByDbId.get(it.quote_id) || '';
    const ri = reqItemNotesMap.get(`${reqId}|${String(it.geo || '').trim().toUpperCase()}`);
    return {
      ...it,
      resolved_pn: it.resolved_pn || (ri && ri.pn) || '',
      resolved_desc: it.resolved_desc || (ri && ri.description_es) || '',
      req_item_notes: (ri && ri.item_notes) || '',
      req_supplier_notes: (ri && ri.supplier_notes) || '',
    };
  });

  // Dominant status guard: must be Approved
  let bestIdx = -1;
  let bestStatus = 'Pending';
  let deletedCount = 0;
  const statusPool = allItems.length
    ? allItems.map((it) => it.status || quoteRow.status || 'Pending')
    : activeQuoteRows.map((qr) => qr.status || 'Pending');
  statusPool.forEach((rawStatus) => {
    const s = String(rawStatus || '').trim();
    const norm = PO_REMINDER_STATUS_FLOW.includes(s) ? s : (s === 'Deleted' ? 'Deleted' : 'Pending');
    if (norm === 'Deleted') { deletedCount++; return; }
    const idx = PO_REMINDER_STATUS_FLOW.indexOf(norm);
    if (idx > bestIdx) { bestIdx = idx; bestStatus = norm; }
  });
  if (bestIdx === -1 && deletedCount > 0) bestStatus = 'Deleted';
  if (bestStatus !== 'Approved') {
    return {
      success: false,
      message: `Status guard: quote is not in Approved status (current: ${bestStatus}).`,
      dominantStatus: bestStatus,
    };
  }

  const items = allItems.filter((it) => String(it.status || '').trim() !== 'Deleted');
  const uniqueQuoteIds = Array.from(new Set(
    activeQuoteRows.map((qr) => String(qr.quote_no || qr.id || '').trim()).filter(Boolean)
  ));
  const quoteId = String(quoteRow.quote_no || reqQuoteId || quoteRow.id || '').trim();
  const quoteIdDisplay = uniqueQuoteIds.length > 1 ? uniqueQuoteIds.join(', ') : quoteId;
  const orderId = String(quoteRow.requisition_no || reqOrderId || quoteRow.ref_id || '').trim();
  const supplierName = String(quoteRow.supplier_name || quoteRow.supplier || reqSupplier || '').trim();
  const siteName = String(quoteRow.req_site || quoteRow.site || '').trim();
  const categoryName = String(quoteRow.category || (items[0] && items[0].category) || reqCategory || '').trim();
  const subAreaName = String(quoteRow.sub_area || '').trim();
  const subAreaNo = String(quoteRow.sub_area_no || '').trim();
  const supplierEmailLower = String(quoteRow.supplier_email || '').trim().toLowerCase();

  // Internal recipients: quote.emails / comprador / requisition.emails, excluding supplier email
  const candidateEmails = parseEmails(
    activeQuoteRows
      .flatMap((qr) => [qr.emails, qr.comprador, qr.req_emails])
      .filter(Boolean)
      .join(',')
  );
  const internalEmails = candidateEmails.filter((em) => em.toLowerCase() !== supplierEmailLower);
  const toEmail = internalEmails.join(', ');

  let requesterName = String(quoteRow.requested_by || '').trim();
  if (requesterName) {
    const reqUser = await queryOne(
      db,
      'SELECT name FROM users WHERE LOWER(user_id) = LOWER(?) OR LOWER(email) = LOWER(?) LIMIT 1',
      [requesterName, requesterName]
    );
    if (reqUser && reqUser.name) requesterName = String(reqUser.name).trim();
  }

  const senderEmail = String(
    (authenticatedUser && authenticatedUser.email) || payload.currentUserEmail || ''
  ).trim();

  let approvedByEmail = String(quoteRow.last_modified_by || '').trim();
  if (!approvedByEmail) {
    const logRow = await queryOne(
      db,
      'SELECT editor_email FROM quote_logs WHERE quote_id = ? OR order_id = ? ORDER BY id DESC LIMIT 1',
      [quoteId, orderId]
    );
    if (logRow && logRow.editor_email) approvedByEmail = String(logRow.editor_email).trim();
  }
  if (!approvedByEmail) approvedByEmail = senderEmail;

  let approvedByName = approvedByEmail;
  if (approvedByEmail) {
    const appUser = await queryOne(
      db,
      'SELECT name, email FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(user_id) = LOWER(?) LIMIT 1',
      [approvedByEmail, approvedByEmail]
    );
    if (appUser) {
      if (appUser.name) approvedByName = String(appUser.name).trim();
      if (appUser.email) approvedByEmail = String(appUser.email).trim();
    }
  }

  let totalNet = 0;
  const freightByQuoteId = new Map();
  const noteCellStyle = 'padding:6px 8px;border:1px solid #ddd;max-width:220px;word-wrap:break-word;overflow-wrap:break-word;';
  const trHtml = items.map((it) => {
    const geo = String(it.geo || '').trim();
    const pn = String(it.resolved_pn || it.pn || '').trim();
    const desc = String(it.resolved_desc || it.description_es || it.description_en || '').trim();
    const quotedQty = Number(it.quantity || 0) || 0;
    const approvedQty = Number(it.approved_qty) > 0 ? Number(it.approved_qty) : quotedQty;
    const status = String(it.status || quoteRow.status || 'Approved').trim();
    const isFrozen = ['Approved', 'Sent', 'Received', 'Despatched', 'Final Received', 'Deleted'].includes(status);
    const qty = isFrozen ? approvedQty : quotedQty;
    const reduced = isFrozen && approvedQty !== quotedQty;
    const qtyHtml = `${qty}${reduced ? `<br><span style='color:#a06a00;font-size:.85em;'>(${quotedQty} cotizado)</span>` : ''}`;
    const price = Number(it.unit_price || 0) || 0;
    const discPct = Math.min(100, Math.max(0, Number(it.discount_pct || 0) || 0));
    const netUnit = price > 0 ? Math.round(price * (1 - discPct / 100) * 100) / 100 : 0;
    const lineTotal = price > 0 ? Math.round(netUnit * qty * 100) / 100 : (Number(it.total_price || 0) || 0);
    if (!freightByQuoteId.has(it.quote_id) && Number(it.freight || 0) > 0) {
      freightByQuoteId.set(it.quote_id, Number(it.freight) || 0);
    }
    totalNet += lineTotal;
    const itemNotesHtml = escapeEmailHtml(it.req_item_notes || '').replace(/\r?\n/g, '<br>') || '&mdash;';
    const suppNotesHtml = escapeEmailHtml(it.req_supplier_notes || '').replace(/\r?\n/g, '<br>') || '&mdash;';
    return (
      '<tr>' +
      `<td style='padding:6px 8px;border:1px solid #ddd;'>${escapeEmailHtml(geo)}</td>` +
      `<td style='padding:6px 8px;border:1px solid #ddd;'>${escapeEmailHtml(pn)}</td>` +
      `<td style='padding:6px 8px;border:1px solid #ddd;'>${escapeEmailHtml(desc)}</td>` +
      `<td style='${noteCellStyle}'>${itemNotesHtml}</td>` +
      `<td style='${noteCellStyle}'>${suppNotesHtml}</td>` +
      `<td style='padding:6px 8px;border:1px solid #ddd;text-align:right;'>${qtyHtml}</td>` +
      `<td style='padding:6px 8px;border:1px solid #ddd;text-align:right;'>${price.toFixed(2)}</td>` +
      `<td style='padding:6px 8px;border:1px solid #ddd;text-align:right;'>${lineTotal.toFixed(2)}</td>` +
      `<td style='padding:6px 8px;border:1px solid #ddd;'>${escapeEmailHtml(status)}</td>` +
      '</tr>'
    );
  }).join('');

  let quoteFreight = 0;
  activeQuoteRows.forEach((qr) => {
    const f = freightByQuoteId.has(qr.id) ? freightByQuoteId.get(qr.id) : (Number(qr.freight || 0) || 0);
    quoteFreight += f;
  });
  totalNet = Math.round((totalNet + quoteFreight) * 100) / 100;

  // Collect ALL unique supplier quote documents across all active items and all matched quote rows
  const docEntries = [];
  const seenDocKeys = new Set();
  const addDocUrl = async (rawVal, refQuoteNo) => {
    const parts = String(rawVal || '')
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const u of parts) {
      const fId = extractManagedFileId_(u);
      const dedupKey = normalizeDocDedupKey_(u);
      if (seenDocKeys.has(dedupKey)) continue;
      seenDocKeys.add(dedupKey);
      const baseRef = String(refQuoteNo || quoteId || orderId).replace(/[^A-Za-z0-9_-]/g, '_');
      let fileName = `Cotizacion_${baseRef}_adjunto${docEntries.length ? '_' + (docEntries.length + 1) : ''}`;
      if (fId) {
        const fRow = await queryOne(db, 'SELECT original_name, size FROM files WHERE id = ? LIMIT 1', [fId]);
        if (fRow) {
          if (fRow.original_name) fileName = String(fRow.original_name).trim();
          const sz = Number(fRow.size) || 0;
          if (fRow.original_name && sz > 0) {
            const sigKey = `namesize:${String(fRow.original_name).trim().toLowerCase()}|${sz}`;
            if (seenDocKeys.has(sigKey)) continue;
            seenDocKeys.add(sigKey);
          }
        }
      }
      docEntries.push({ url: u, name: fileName });
    }
  };

  for (const it of items) {
    if (it.quoted_doc_url) {
      await addDocUrl(it.quoted_doc_url, quoteNoByDbId.get(it.quote_id) || quoteId);
    }
  }
  for (const qr of activeQuoteRows) {
    if (qr.quoted_doc_url) {
      await addDocUrl(qr.quoted_doc_url, qr.quote_no || qr.id || quoteId);
    }
  }

  const pdfUrl = String(
    (activeQuoteRows.find((qr) => qr.pdf_url) || {}).pdf_url || ''
  ).trim();
  const primaryDocUrl = (docEntries[0] && docEntries[0].url) || pdfUrl;
  const primaryDocName = (docEntries[0] && docEntries[0].name) || `Cotizacion_${String(quoteId || orderId).replace(/[^A-Za-z0-9_-]/g, '_')}_adjunto`;

  const dash = (v) => (v ? escapeEmailHtml(v) : '-');
  const headerCells = ['GEO', 'P/N', 'Descripción', 'Notas', 'Notas Proveedor', 'Cant.', 'Precio Unit.', 'Total', 'Estado']
    .map((h, i) => `<th style="padding:6px 8px;border:1px solid #ddd;${(i === 3 || i === 4) ? 'max-width:220px;word-wrap:break-word;' : ''}">${h}</th>`)
    .join('');

  const attachmentsBodyHtml = docEntries.length
    ? docEntries
        .map((d) => `<p style="margin: 2px 0 0 0; font-size: 12px; color: #666;">• Documento de cotización del proveedor: ${escapeEmailHtml(d.name)}</p>`)
        .join('')
    : (pdfUrl
        ? `<p style="margin: 2px 0 0 0; font-size: 12px; color: #666;">• Documento de cotización del proveedor: ${escapeEmailHtml(primaryDocName)}</p>`
        : '<p style="margin: 2px 0 0 0; font-size: 12px; color: #a06a00;">• No se encontró un documento de cotización adjunto para esta cotización.</p>');

  const emailBody =
    '<div style="font-family: Arial, sans-serif; color: #333; max-width: 700px;">' +
    '<p style="margin: 0 0 10px 0;">Estimados,</p>' +
    '<p style="margin: 0 0 8px 0;">Junto con saludar, por favor apoyo para la generación de la OC correspondiente a la ' +
    `cotización "${dash(quoteIdDisplay)}", de "${dash(supplierName)}", la cual ha sido aprobada por "${dash(approvedByName)}".</p>` +
    `<p style="margin: 0 0 12px 0;">Solicitado por "${dash(requesterName)}"</p>` +
    `<p style="margin: 0 0 2px 0;"><strong>Quote ID:</strong> ${dash(quoteIdDisplay)}</p>` +
    `<p style="margin: 0 0 2px 0;"><strong>Req ID:</strong> ${dash(orderId)}</p>` +
    `<p style="margin: 0 0 2px 0;"><strong>Sub Area:</strong> ${dash(subAreaName)}${subAreaNo ? ` (${escapeEmailHtml(subAreaNo)})` : ''}</p>` +
    `<p style="margin: 0 0 2px 0;"><strong>Proveedor:</strong> ${dash(supplierName)}</p>` +
    `<p style="margin: 0 0 2px 0;"><strong>Faena:</strong> ${dash(siteName)}</p>` +
    `<p style="margin: 0 0 12px 0;"><strong>Categoria:</strong> ${dash(categoryName)}</p>` +
    `<p style="margin: 12px 0 6px 0;"><strong>Lista Productos (${items.length} posiciones):</strong></p>` +
    '<table style="border-collapse:collapse;font-size:13px;" width="100%"><thead><tr style="background:#0b4f8a;color:#fff;">' +
    `${headerCells}</tr></thead><tbody>${trHtml}</tbody>` +
    `<tfoot><tr><td colspan="8" style="padding:6px 8px;border:1px solid #ddd;text-align:right;">Total Neto: <strong>${totalNet.toFixed(2)}</strong></td><td style="border:1px solid #ddd;"></td></tr></tfoot></table>` +
    '<p style="margin-top: 14px; font-size: 12px; color: #666;"><strong>Adjuntos:</strong></p>' +
    attachmentsBodyHtml +
    '</div>';

  const mail = {
    type: 'PoReminder',
    refId: quoteId || orderId,
    to: payload.to ? String(payload.to) : toEmail,
    cc: payload.cc ? String(payload.cc) : '',
    subject: payload.subject ? String(payload.subject) : `Recordatorio creación OC: ${quoteIdDisplay || orderId}${supplierName ? ' - ' + supplierName : ''}`,
    body: payload.body ? String(payload.body) : emailBody,
    replyTo: 'noreply@recon.cl',
    senderEmail,
    fallbackProvider: String(payload.fallbackProvider || ''),
    attachments: docEntries.map((d) => ({ url: d.url, name: d.name })),
  };

  const meta = {
    quoteId,
    quoteIds: uniqueQuoteIds,
    quoteDbIds: activeQuoteDbIds,
    orderId,
    supplierName,
    siteName,
    categoryName,
    subAreaName,
    subAreaNo,
    requesterName,
    approvedByName,
    approvedByEmail,
    senderEmail,
    hasDoc: Boolean(primaryDocUrl),
    docUrl: primaryDocUrl,
    docUrls: docEntries.map((d) => d.url),
    docFileName: primaryDocName,
    pdfUrl,
    rowCount: items.length,
    totalNet,
    toEmail,
    attachments: [],
  };

  if (draftOnly) {
    const seenEtags = new Set();
    for (const d of docEntries) {
      const attInfo = await resolvePoAttachmentInfo_(db, r2, d.url, d.name);
      if (!attInfo) continue;
      if (attInfo.ok && attInfo.etag) {
        if (seenEtags.has(attInfo.etag)) continue;
        seenEtags.add(attInfo.etag);
      }
      meta.attachments.push(attInfo);
    }
    return { success: true, mail, meta };
  }

  // Dispatch via Microsoft Graph
  const sender = String((authenticatedUser && authenticatedUser.email) || payload.currentUserEmail || '').trim().toLowerCase();
  if (!sender || !/@recondrilling\.com$/i.test(sender)) {
    return {
      success: false,
      emailSent: false,
      message: 'Email was not sent: the logged-in user must have a recondrilling.com email address.',
    };
  }
  const token = await getGraphAccessToken();
  if (!token) {
    return {
      success: false,
      emailSent: false,
      message: 'Microsoft Graph credentials are not configured.',
    };
  }

  const toList = parseEmails(mail.to);
  const ccList = parseEmails(mail.cc);
  if (!toList.length) {
    return {
      success: false,
      emailSent: false,
      message: 'To: is empty — add at least one recipient.',
    };
  }

  const manualInput = Array.isArray(payload.manualAttachments) && payload.manualAttachments.length
    ? payload.manualAttachments
    : payload.manualAttachment;

  let sendDocEntries = docEntries;
  if (payload.filterAttachments) {
    const allowedSet = new Set(
      (Array.isArray(payload.includedDocUrls) ? payload.includedDocUrls : [])
        .map((u) => normalizeDocDedupKey_(u))
        .filter(Boolean)
    );
    sendDocEntries = docEntries.filter((d) => allowedSet.has(normalizeDocDedupKey_(d.url)));
  }

  const { graphAttachments, attachmentFailures } = await resolvePoGraphAttachments_(
    db,
    r2,
    manualInput,
    sendDocEntries
  );

  const logoRow = await queryOne(db, "SELECT value FROM config WHERE key = 'company_logo' LIMIT 1");
  const logoUrl = logoRow ? String(logoRow.value || '').trim() : '';
  const finalBody = mail.body + (logoUrl ? `<div style="margin-top:16px;text-align:center;"><img src="${escapeEmailHtml(logoUrl)}" style="max-height:50px;max-width:160px;" alt="Company Logo"></div>` : '');

  const graphMessage = {
    subject: mail.subject,
    body: { contentType: 'HTML', content: finalBody },
    toRecipients: toList.map((address) => ({ emailAddress: { address } })),
    ccRecipients: ccList.map((address) => ({ emailAddress: { address } })),
  };
  if (graphAttachments.length > 0) {
    graphMessage.attachments = graphAttachments;
  }

  const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: graphMessage,
      saveToSentItems: true,
    }),
  });

  if (!response.ok) {
    const detail = await response.text();
    return {
      success: false,
      emailSent: false,
      message: `Graph send failed (${response.status}): ${detail.slice(0, 300)}`,
    };
  }

  return {
    success: true,
    emailSent: true,
    service: 'Microsoft Graph',
    to: toList.join(', '),
    attachmentFailures,
  };
}

async function resolveReqCreateAccess_(db, user) {
  const role = String((user && user.role) || '').trim().toLowerCase();
  const userSite = String((user && user.site) || '').trim();
  const isAdminOrGm = role === 'admin' || role === 'administrator' || role.includes('admin') || role === 'gm';

  if (isAdminOrGm) {
    return { canView: true, canEdit: true, allSites: true, userSite };
  }

  const lookupRole = role === 'operator' ? 'user' : role;
  try {
    const perm = await queryOne(
      db,
      'SELECT can_view, can_edit, site_scope FROM role_permissions WHERE role_id = ? AND module_key = ? LIMIT 1',
      [lookupRole, 'req_create']
    );
    if (perm) {
      return {
        canView: Boolean(perm.can_view),
        canEdit: Boolean(perm.can_edit),
        allSites: String(perm.site_scope || '').toLowerCase() === 'all',
        userSite,
      };
    }
  } catch (err) {
    console.warn('[resolveReqCreateAccess_] Permission lookup fallback:', err.message);
  }

  if (role === 'driver') {
    return { canView: false, canEdit: false, allSites: false, userSite };
  }
  const elevated = role === 'manager' || role === 'office';
  return { canView: true, canEdit: true, allSites: elevated, userSite };
}

function siteMatchesUser_(userSite, candidates) {
  const target = String(userSite || '').trim().toLowerCase();
  if (!target) return false;
  return (candidates || []).some((c) => String(c || '').trim().toLowerCase() === target);
}

/**
 * POST /api/v1/legacy/:fn  { args: [...] }
 *
 * Compatibility endpoint for GAS server functions that have not been
 * ported to a dedicated REST route yet. The gas-shim.js client falls
 * back here for any google.script.run.<fn>() call it cannot map.
 *
 * Responses use raw GAS-style return values (arrays/objects/null),
 * NOT the { status, data } envelope â€” the frontend expects the raw
 * value, exactly as google.script.run delivered it.
 *
 * Every function carries the GAS argument signature and the GAS return
 * field names, so the frontend works unchanged. Coverage of the 96 GAS
 * functions the frontend calls is checked by scripts/legacy-coverage.js:
 * each one is either in IMPLEMENTED (SQL-backed) or in
 * KNOWN_UNIMPLEMENTED below ({ __legacy: true }).
 */

const IMPLEMENTED = {
  // InvMovGS.getPeople â€” active people list from the People sheet.
  // GAS shape: {id, name, department, active, sector, rut, email}
  getPeople: async (db) => {
    const rows = await queryAll(db, `
      SELECT id, name, department, active, sector, rut, email
      FROM people
      ORDER BY LOWER(name)
    `);
    return rows.map((r) => ({
      id: r.id,
      name: r.name || '',
      department: r.department || '',
      active: Number(r.active) === 1,
      sector: r.sector || '',
      rut: r.rut || '',
      email: r.email || ''
    }));
  },

  // Recreates InvMovGS.getAllActiveAssignments(): aggregate ISSUE/RETURN
  // movements per person__geo, keep pairs whose net active qty > 0.
  getAllActiveAssignments: async (db) => {
    const rows = await queryAll(db, `
      SELECT movement_id, movement_timestamp, geo, type, condition,
             COALESCE(qty, quantity, 0) AS q, person, sector, maquina, generador, vehiculo
      FROM inventory_movements
      WHERE person IS NOT NULL AND person != '' AND geo IS NOT NULL AND geo != ''
      ORDER BY movement_timestamp ASC
    `);

    const map = {};
    rows.forEach((r) => {
      const movementId = r.movement_id || '';
      const timestamp = r.movement_timestamp ? new Date(r.movement_timestamp).toLocaleString() : '';
      const geo = String(r.geo || '').trim();
      const action = String(r.type || '').trim().toUpperCase();
      const qty = parseFloat(r.q) || 0;
      const person = String(r.person || '').trim().toUpperCase();
      const condition = String(r.condition || '').trim().toUpperCase();

      // GAS rule: issued consumables are excluded
      if (action === 'ISSUE' && condition === 'CONSUMABLE') return;
      if (!geo || !person) return;

      const key = `${person}__${geo}`;
      if (!map[key]) {
        map[key] = {
          geo, person, issued: 0, returned: 0, active: 0,
          sector: '', maquina: '', generador: '', vehiculo: '',
          movementId: '', timestamp: ''
        };
      }
      map[key].movementId = movementId;
      map[key].timestamp = timestamp;
      map[key].sector = String(r.sector || '').trim();
      map[key].maquina = String(r.maquina || '').trim();
      map[key].generador = String(r.generador || '').trim();
      map[key].vehiculo = String(r.vehiculo || '').trim();

      if (action === 'ISSUE') map[key].issued += qty;
      else if (action === 'RETURN') map[key].returned += qty;
      map[key].active = map[key].issued - map[key].returned;
    });

    return Object.values(map).filter((x) => x.active > 0);
  },

  // Recreates CÃ³digo.js getRequirementsHistory(): one row per requisition
  // ITEM (the Ordenes sheet had one row per item), newest first, with the
  // exact GAS field names. Excludes Draft rows (GAS: estado !== "Draft"
  // and order not starting with "DRAFT-"). Row numbers emulate the sheet
  // rowNum (used by the edit modal to pair items back to rows).
  getRequirementsHistory: async (db) => {
    const rows = await queryAll(db, `
      SELECT r.id, r.requisition_no, r.created_at, r.updated_at,
             r.requested_by, r.status AS req_status, r.notes AS req_notes,
             r.site, r.pdf_url, r.sub_area, r.sub_area_no, r.emails,
             r.last_modified_by, r.last_modified_date, r.mod_count,
             r.category AS req_category,
             s.name AS site_name,
             ri.id AS item_id, ri.quantity_requested, ri.original_quantity, ri.status AS item_status,
             COALESCE(issue_totals.sent_qty, 0) AS sent_qty,
             COALESCE(quote_qty_totals.despatched_qty, 0) AS despatched_qty,
             COALESCE(quote_qty_totals.final_received_qty, 0) AS final_received_qty,
             COALESCE(gd_totals.guia_folios, '') AS guia_folios,
             COALESCE(gd_totals.gd_sent_qty, 0) AS gd_sent_qty,
             COALESCE(gd_totals.gd_received_qty, 0) AS gd_received_qty,
             ri.notes AS item_notes_legacy, ri.item_notes, ri.supplier_notes, ri.images,
             ri.geo AS ri_geo, ri.pn AS ri_pn, ri.description_es AS ri_desc_es,
             p_id.geo AS product_geo, p_id.pn AS product_pn,
             p_geo.geo AS geo_product_geo, p_geo.pn AS geo_product_pn,
             COALESCE(p_id.name, p_geo.name) AS product_name,
             COALESCE(p_id.description, p_geo.description) AS description,
             COALESCE(c_id.name, c_geo.name) AS category_name
      FROM requisitions r
      JOIN requisition_items ri ON ri.requisition_id = r.id
      LEFT JOIN sites s ON s.id = r.site_id
      LEFT JOIN products p_id ON p_id.id = ri.product_id
      LEFT JOIN products p_geo ON p_geo.geo = ri.geo
      LEFT JOIN categories c_id ON c_id.id = p_id.category_id
      LEFT JOIN categories c_geo ON c_geo.id = p_geo.category_id
      LEFT JOIN (
        SELECT requisition_id, geo, SUM(COALESCE(qty, quantity, 0)) AS sent_qty
        FROM inventory_movements
        WHERE UPPER(type) = 'ISSUE'
        GROUP BY requisition_id, geo
      ) issue_totals
        ON issue_totals.requisition_id = r.id
       AND issue_totals.geo = COALESCE(ri.geo, p_id.geo, p_geo.geo)
      LEFT JOIN (
        SELECT target_req.id AS requisition_id,
               UPPER(TRIM(COALESCE(qi.geo, ''))) AS geo_key,
               SUM(
                 COALESCE(
                   NULLIF(qi.despatched_qty, 0),
                   CASE
                     WHEN LOWER(TRIM(COALESCE(NULLIF(qi.status, ''), q.status, ''))) = 'despatched'
                     THEN COALESCE(NULLIF(qi.received_qty, 0), NULLIF(qi.approved_qty, 0), qi.quantity, 0)
                     ELSE COALESCE(NULLIF(qi.approved_qty, 0), qi.quantity, NULLIF(qi.received_qty, 0), 0)
                   END
                 )
               ) AS despatched_qty,
               SUM(
                 CASE
                   WHEN LOWER(TRIM(COALESCE(NULLIF(qi.status, ''), q.status, ''))) = 'final received'
                   THEN COALESCE(NULLIF(qi.received_qty, 0), NULLIF(qi.approved_qty, 0), qi.quantity, 0)
                   ELSE 0
                 END
               ) AS final_received_qty
        FROM quote_items qi
        JOIN quotes q ON q.id = qi.quote_id
        JOIN requisitions target_req
          ON q.requisition_id = target_req.id
          OR q.requisition_id = target_req.requisition_no
          OR TRIM(COALESCE(q.ref_id, '')) = target_req.requisition_no
          OR (q.ref_id LIKE '%,%' AND ',' || REPLACE(q.ref_id, ' ', '') || ',' LIKE '%,' || target_req.requisition_no || ',%')
        WHERE LOWER(TRIM(COALESCE(NULLIF(qi.status, ''), q.status, ''))) IN ('despatched', 'final received', 'partial received')
          AND LOWER(TRIM(COALESCE(q.status, ''))) != 'deleted'
          AND TRIM(COALESCE(qi.geo, '')) != ''
        GROUP BY target_req.id, UPPER(TRIM(COALESCE(qi.geo, '')))
      ) quote_qty_totals
        ON quote_qty_totals.requisition_id = r.id
       AND quote_qty_totals.geo_key = UPPER(TRIM(COALESCE(ri.geo, p_id.geo, p_geo.geo, '')))
      LEFT JOIN (
        SELECT UPPER(TRIM(COALESCE(gi.source_ref, ''))) AS req_no_key,
               UPPER(TRIM(COALESCE(gi.geo, ''))) AS geo_key,
               GROUP_CONCAT(DISTINCT NULLIF(TRIM(COALESCE(g.guia_folio, '')), '')) AS guia_folios,
               SUM(CASE WHEN g.status = 'emitted' THEN COALESCE(gi.cantidad, 0) ELSE 0 END) AS gd_sent_qty,
               SUM(CASE WHEN g.status = 'emitted' THEN COALESCE(gi.received_qty, 0) ELSE 0 END) AS gd_received_qty
        FROM guia_despacho_items gi
        JOIN guia_despacho_logs g ON g.id = gi.guia_log_id
        WHERE gi.source_type = 'requisition'
          AND g.status = 'emitted'
          AND TRIM(COALESCE(gi.source_ref, '')) != ''
          AND TRIM(COALESCE(gi.geo, '')) != ''
        GROUP BY UPPER(TRIM(COALESCE(gi.source_ref, ''))), UPPER(TRIM(COALESCE(gi.geo, '')))
      ) gd_totals
        ON gd_totals.req_no_key = UPPER(TRIM(COALESCE(r.requisition_no, '')))
       AND gd_totals.geo_key = UPPER(TRIM(COALESCE(ri.geo, p_id.geo, p_geo.geo, '')))
      ORDER BY r.created_at DESC, ri.id ASC
    `);

    const out = [];
    let rowNum = rows.length + 1; // newest row keeps the highest rowNum
    rows.forEach((row) => {
      const order = row.requisition_no || '';
      const estado = row.item_status || row.req_status || 'Pending';
      // GAS parity: skip drafts
      if (estado === 'Draft' || String(order).trim().startsWith('DRAFT-')) return;
      if (!order) return;

      const parseFlexibleDate = (str) => {
        if (!str) return null;
        const s = String(str).trim();
        const dmyMatch = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
        if (dmyMatch) {
          const day = parseInt(dmyMatch[1], 10);
          const month = parseInt(dmyMatch[2], 10) - 1;
          const year = parseInt(dmyMatch[3], 10);
          const hour = dmyMatch[4] ? parseInt(dmyMatch[4], 10) : 0;
          const min = dmyMatch[5] ? parseInt(dmyMatch[5], 10) : 0;
          const sec = dmyMatch[6] ? parseInt(dmyMatch[6], 10) : 0;
          const d = new Date(year, month, day, hour, min, sec);
          if (!isNaN(d.getTime())) return d;
        }
        const d = new Date(s.includes(' ') && !s.includes('T') ? s.replace(' ', 'T') : s);
        return !isNaN(d.getTime()) ? d : null;
      };

      const validDate = parseFlexibleDate(row.created_at);
      const validMod = parseFlexibleDate(row.updated_at);

      const formatDisplayDate = (d, rawFallback) => {
        if (!d) return rawFallback || '';
        return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
      };

      out.push({
        rowNum: rowNum--,
        order,
        fecha: formatDisplayDate(validDate, row.created_at),
        fechaIso: validDate ? validDate.toISOString() : '',
        pn: row.ri_pn || row.product_pn || row.geo_product_pn || '',
        geo: row.ri_geo || row.product_geo || row.geo_product_geo || '',
        faena: row.site || row.site_name || '',
        desc: row.ri_desc_es || row.description || row.product_name || '',
        cant: row.quantity_requested != null ? row.quantity_requested : 0,
        sentQty: (Number(row.sent_qty) || 0) || Math.max(Number(row.despatched_qty) || 0, Number(row.gd_sent_qty) || 0),
        despatchedQty: Math.max(Number(row.despatched_qty) || 0, Number(row.gd_sent_qty) || 0),
        finalReceivedQty: Math.max(Number(row.final_received_qty) || 0, Number(row.gd_received_qty) || 0),
        guiaFolios: row.guia_folios ? String(row.guia_folios).split(',').map((s) => s.trim()).filter(Boolean) : [],
        guiaFoliosStr: row.guia_folios || '',
        originalQty: row.original_quantity != null ? row.original_quantity : (row.quantity_requested != null ? row.quantity_requested : 0),
        estado,
        user: row.requested_by || '',
        category: row.req_category || row.category_name || 'General',
        pdfUrl: row.pdf_url || '',
        subArea: row.sub_area || '',
        emails: row.emails || '',
        subAreaNo: row.sub_area_no || '',
        notes: row.req_notes || '',
        itemNotes: row.item_notes || row.item_notes_legacy || '',
        supplierNotes: row.supplier_notes || '',
        images: row.images || '',
        reqLastModifiedBy: row.last_modified_by || '',
        reqLastModified: row.last_modified_date || (validMod
          ? `${String(validMod.getDate()).padStart(2, '0')}-${String(validMod.getMonth() + 1).padStart(2, '0')}-${validMod.getFullYear()} ${String(validMod.getHours()).padStart(2, '0')}:${String(validMod.getMinutes()).padStart(2, '0')}`
          : ''),
        reqLastModifiedIso: validMod ? validMod.toISOString() : '',
        reqModCount: Number(row.mod_count) || 0
      });
    });
    out.sort((a, b) => {
      const aTime = Date.parse(a.fechaIso) || 0;
      const bTime = Date.parse(b.fechaIso) || 0;
      return bTime - aTime;
    });
    return out;
  },

  // ===== Newly ported GAS functions (SQL-backed) =====
  // Raw GAS-style return values so gas-shim.js clients work via
  // POST /api/v1/legacy/:fn.

  // ControlCombustibleGS.getFuelBalance â€” balance = purchased - consumed.
  // The GAS original summed column C of "CompraCombustible" (purchases) and
  // column E of "ControlCombustible" (consumption).
  getFuelBalance: async (db) => {
    const bought = await queryOne(db, `SELECT COALESCE(SUM(litros), 0) AS total FROM fuel_purchases`);
    const used = await queryOne(db, `SELECT COALESCE(SUM(liters), 0) AS total FROM fuel_entries`);
    const totalBought = Number(bought && bought.total) || 0;
    const totalUsed = Number(used && used.total) || 0;
    return {
      balance: totalBought - totalUsed,
      totalBought,
      totalUsed
    };
  },

  // ControlCombustibleGS.getFuelHistory â€” last 50 consumption rows, newest
  // first. GAS returned positional arrays:
  //   [Date, Proyecto, TipoActivo, ID/Patente, Litros, KM, Nombre, User]
  getFuelHistory: async (db) => {
    const rows = await queryAll(db, `
      SELECT entry_date, proyecto, tipo_activo, asset_id, liters,
             odometer_km, driver, user_email
      FROM fuel_entries
      ORDER BY entry_date DESC, id DESC
      LIMIT 50
    `);
    return rows.map((r) => {
      const d = r.entry_date ? new Date(String(r.entry_date).replace(' ', 'T')) : null;
      const dateStr = d && !isNaN(d.getTime())
        ? d.toISOString().slice(0, 16).replace('T', ' ')
        : String(r.entry_date || '');
      return [
        dateStr,
        r.proyecto || '',
        r.tipo_activo || '',
        r.asset_id || '',
        r.liters || 0,
        r.odometer_km || '',
        r.driver || '',
        r.user_email || ''
      ];
    });
  },

  // ControlCombustibleGS.getFuelPurchaseHistory â€” purchase history.
  getFuelPurchaseHistory: async (db) => {
    const rows = await queryAll(db, `
      SELECT purchase_date, proveedor, litros, factura, user_name
      FROM fuel_purchases
      ORDER BY purchase_date DESC, id DESC
    `);
    return rows.map((x) => {
      const d = x.purchase_date ? new Date(String(x.purchase_date).replace(' ', 'T')) : null;
      const iso = d && !isNaN(d.getTime()) ? d.toISOString() : String(x.purchase_date || '');
      return {
        fecha: iso ? iso.slice(0, 16).replace('T', ' ') : '',
        fechaISO: iso,
        fechaObj: x.purchase_date,
        proveedor: x.proveedor || '',
        litros: x.litros || 0,
        factura: x.factura || '',
        usuario: x.user_name || ''
      };
    });
  },

  // MinMaxGS.getMinMaxData â€” per-site min/max + global fallback + sites.
  getMinMaxData: async (db) => {
    const [minRows, prodRows, siteRows] = await Promise.all([
      queryAll(db, `SELECT site, geo_code AS geo, min_qty AS min, max_qty AS max, last_updated, updated_by FROM min_max`),
      queryAll(db, `SELECT geo, min_qty AS min, max_qty AS max FROM products WHERE is_active = 1`),
      queryAll(db, `SELECT name AS site FROM sites WHERE active = 1 ORDER BY name`)
    ]);
    return {
      rows: (minRows || []).map((x) => ({
        site: x.site, geo: x.geo,
        min: Number(x.min) || 0, max: Number(x.max) || 0,
        lastUpdated: x.last_updated || '', updatedBy: x.updated_by || ''
      })),
      products: (prodRows || []).map((x) => ({
        geo: x.geo, globalMin: Number(x.min) || 0, globalMax: Number(x.max) || 0
      })),
      sites: (siteRows || []).map((x) => x.site)
    };
  },

  // MinMaxGS.getSiteMinMaxMap â€” site -> geo -> {min, max}.
  getSiteMinMaxMap: async (db) => {
    const rows = await queryAll(db, `SELECT site, geo_code AS geo, min_qty AS min, max_qty AS max FROM min_max`);
    const map = {};
    (rows || []).forEach((x) => {
      if (!map[x.site]) map[x.site] = {};
      map[x.site][x.geo] = { min: Number(x.min) || 0, max: Number(x.max) || 0 };
    });
    return map;
  },

  // InvMovGS.getPersonById â€” person by id or name.
  getPersonById: async (db, args) => {
    const id = args[0];
    const r = await queryOne(db, `
      SELECT id, name, department, active, sector, rut, biometric_template, email
      FROM people
      WHERE id = ? OR name = ?
      LIMIT 1
    `, [String(id == null ? '' : id), String(id == null ? '' : id)]);
    if (!r) return null;
    return {
      id: r.id,
      name: r.name || '',
      department: r.department || '',
      active: Number(r.active) === 1,
      sector: r.sector || '',
      rut: r.rut || '',
      biometricTemplate: r.biometric_template || '',
      email: r.email || ''
    };
  },

  // ScannerGS.getScannerData(startDateStr, endDateStr) â€” count history.
  // GAS shape: {history: [[countId, dateIso, userName, status, location]]}
  getScannerData: async (db, args) => {
    const [startDateStr, endDateStr] = args;
    const rows = await queryAll(db, `
      SELECT count_id, count_date, user_name, status, location, stock_mode
      FROM stock_counts
      ORDER BY count_date DESC
    `);

    let history = rows.map((r) => {
      const d = r.count_date ? new Date(String(r.count_date).replace(' ', 'T')) : null;
      return [
        r.count_id,
        d && !isNaN(d.getTime()) ? d.toISOString() : (r.count_date || ''),
        r.user_name || '',
        r.status || '',
        r.location || '',
        r.stock_mode || 'add'
      ];
    });

    // Inclusive date-range filter.
    if (startDateStr || endDateStr) {
      const from = startDateStr ? new Date(`${startDateStr}T00:00:00`) : null;
      const to = endDateStr ? new Date(`${endDateStr}T23:59:59`) : null;
      history = history.filter((row) => {
        const d = new Date(row[1]);
        if (isNaN(d.getTime())) return false;
        if (from && d < from) return false;
        if (to && d > to) return false;
        return true;
      });
    }

    return { history: history.slice(0, 50) };
  },

  // ScannerGS.getItemsByCountId(countId) â€” the items of a stock count.
  // GAS shape: [{barcode, geo, pn, en, es, qty}]
  getItemsByCountId: async (db, args) => {
    const countId = args[0];
    const rows = await queryAll(db, `
      SELECT sci.barcode, sci.geo, sci.product_number, sci.desc_en, sci.desc_es, sci.quantity
      FROM stock_count_items sci
      JOIN stock_counts sc ON sc.count_id = sci.count_id
      WHERE sci.count_id = ?
    `, [countId]);
    return rows.map((r) => ({
      barcode: r.barcode || '',
      geo: r.geo || '',
      pn: r.product_number || '',
      en: r.desc_en || '',
      es: r.desc_es || '',
      qty: Number(r.quantity) || 0
    }));
  },

  // BundlesGS.getBundles â€” list of bundles.
  // GAS shape: [{bundleId, name, isActive, itemCount}]
  getBundles: async (db) => {
    const rows = await queryAll(db, `
      SELECT b.id, b.bundle_id, b.name, b.is_active,
             (SELECT COUNT(*) FROM bundle_items bi WHERE bi.bundle_id = b.id) AS item_count
      FROM bundles b
      ORDER BY b.created_at DESC
    `);
    return rows.map((r) => ({
      bundleId: r.bundle_id,
      name: r.name || '',
      isActive: Number(r.is_active) === 1,
      itemCount: Number(r.item_count) || 0
    }));
  },

  // BundlesGS.getBundleItems â€” items in a bundle.
  // GAS shape: {bundle: {bundleId, name, isActive}, items: [{geo, qty}]}
  getBundleItems: async (db, args) => {
    const bundleId = args[0];
    const b = await queryOne(db, `SELECT id, bundle_id, name, is_active FROM bundles WHERE bundle_id = ? LIMIT 1`, [bundleId]);
    if (!b) return { bundle: { bundleId, name: '', isActive: false }, items: [] };
    const items = await queryAll(db, `SELECT geo_code, qty FROM bundle_items WHERE bundle_id = ?`, [b.id]);
    return {
      bundle: { bundleId: b.bundle_id, name: b.name || '', isActive: Number(b.is_active) === 1 },
      items: items.map((i) => ({ geo: i.geo_code, qty: Number(i.qty) || 0 }))
    };
  },

  // BundlesGS.getBundleDetails â€” bundle header + items.
  // The frontend reads `data.bundle.bundleId` directly, so a missing bundle
  // returns an empty structure instead of throwing (GAS threw "Bundle not
  // found", which the UI surfaced as an unhandled error).
  getBundleDetails: async (db, args) => {
    const bundleId = args[0];
    const b = await queryOne(db, `SELECT id, bundle_id, name, is_active FROM bundles WHERE bundle_id = ? LIMIT 1`, [bundleId]);
    if (!b) {
      return { bundle: { bundleId: String(bundleId || ''), name: '', isActive: false }, items: [] };
    }
    const items = await queryAll(db, `SELECT geo_code, qty FROM bundle_items WHERE bundle_id = ?`, [b.id]);
    return {
      bundle: { bundleId: b.bundle_id, name: b.name || '', isActive: Number(b.is_active) === 1 },
      items: items.map((i) => ({ geo: i.geo_code, qty: Number(i.qty) || 0 }))
    };
  },

  // CÃ³digo.js.getBundlesForSearch â€” bundles matching a search term.
  getBundlesForSearch: async (db, args) => {
    const term = String(args[0] || '').trim();
    const params = [];
    let where = '';
    if (term) {
      where = 'WHERE LOWER(b.bundle_id) LIKE ? OR LOWER(IFNULL(b.name, \'\')) LIKE ?';
      params.push(`%${term.toLowerCase()}%`, `%${term.toLowerCase()}%`);
    }
    const rows = await queryAll(db, `
      SELECT b.id, b.bundle_id, b.name, b.is_active,
             (SELECT COUNT(*) FROM bundle_items bi WHERE bi.bundle_id = b.id) AS item_count
      FROM bundles b
      ${where}
      ORDER BY b.created_at DESC
      LIMIT 50
    `, params);
    return rows.map((r) => ({
      bundleId: r.bundle_id,
      name: r.name || '',
      isActive: Number(r.is_active) === 1,
      itemCount: Number(r.item_count) || 0
    }));
  },

  // LocationMapGS.getSectors â€” distinct LocationIDs (Sectors).
  // GAS shape: array of unique non-empty strings.
  getSectors: async (db) => {
    const rows = await queryAll(db, `
      SELECT DISTINCT location_id FROM item_location_map
      WHERE location_id IS NOT NULL AND TRIM(location_id) != ''
      ORDER BY location_id
    `);
    return rows.map((r) => String(r.location_id).trim());
  },

  // LocationMapGS.getRackConfig â€” rack definitions.
  // GAS shape: [{locationId, rackId, hasSides, noOfShelves}]
  getRackConfig: async (db) => {
    const rows = await queryAll(db, `
      SELECT location_id, rack_id, has_sides, no_of_shelves
      FROM item_location_map
      ORDER BY location_id, rack_id
    `);
    return rows.map((r) => ({
      locationId: r.location_id || '',
      rackId: r.rack_id || '',
      hasSides: Number(r.has_sides) === 1,
      noOfShelves: r.no_of_shelves != null ? parseInt(r.no_of_shelves, 10) : 0
    }));
  },

  // LocationMapGS.searchItemsByLocation(locationId, query)
  // GAS shape: [{itemID, productName, quantity, availableQty, rackID, sideCode, shelfLevel}]
  searchItemsByLocation: async (db, args) => {
    const locationId = String(args[0] || '').trim();
    const query = String(args[1] || '').trim().toLowerCase();

    const rows = await queryAll(db, `
      SELECT st.item_id, p.geo, p.name AS product_name, st.quantity,
             st.available_qty, st.location_id,
             ilm.rack_id, ilm.side_code, ilm.shelf_level
      FROM stock st
      JOIN products p ON p.id = st.item_id
      LEFT JOIN item_location_map ilm
        ON LOWER(IFNULL(ilm.location_id, '')) = LOWER(st.location_id)
       AND (IFNULL(ilm.item_id, '') = CAST(st.item_id AS TEXT) OR IFNULL(ilm.item_id, '') = p.geo)
      WHERE st.is_active = 1
        AND LOWER(IFNULL(st.location_id, '')) = LOWER(?)
        AND COALESCE(st.available_qty, st.quantity, 0) > 0
    `, [locationId]);

    return rows
      .map((r) => ({
        itemID: r.geo || String(r.item_id),
        productName: r.product_name || '',
        quantity: Number(r.quantity) || 0,
        availableQty: Number(r.available_qty) || 0,
        rackID: r.rack_id || '',
        sideCode: r.side_code || '',
        shelfLevel: r.shelf_level || ''
      }))
      .filter((item) => {
        if (!query) return true;
        return String(item.itemID).toLowerCase().includes(query)
          || String(item.productName).toLowerCase().includes(query);
      });
  },

  // CreateReqGS.getLiveStockMap â€” available stock grouped by geo.
  getLiveStockMap: async (db) => {
    const rows = await queryAll(db, `SELECT p.geo, SUM(COALESCE(s.available_qty, s.quantity, 0)) AS qty FROM stock s JOIN products p ON p.id = s.item_id WHERE s.is_active = 1 AND p.is_active = 1 GROUP BY p.geo`);
    const map = {};
    (rows || []).forEach((x) => { map[x.geo] = Number(x.qty) || 0; });
    return map;
  },










  // InvMovGS.getMovementValidation â€” the distinct validation lists used to
  // populate the movement dropdowns.
  // GAS shape: {Sector: [], Maquina: [], Generador: [], Vehiculo: []}
  getMovementValidation: async (db) => {
    const rows = await queryAll(db, `
      SELECT sector, maquinaria, generadores, vehiculos FROM movement_val
    `);

    const result = { Sector: new Set(), Maquina: new Set(), Generador: new Set(), Vehiculo: new Set() };
    (rows || []).forEach((r) => {
      if (r.sector) result.Sector.add(String(r.sector).trim());
      if (r.maquinaria) result.Maquina.add(String(r.maquinaria).trim());
      if (r.generadores) result.Generador.add(String(r.generadores).trim());
      if (r.vehiculos) result.Vehiculo.add(String(r.vehiculos).trim());
    });

    return {
      Sector: [...result.Sector],
      Maquina: [...result.Maquina],
      Generador: [...result.Generador],
      Vehiculo: [...result.Vehiculo]
    };
  },


  // Get last fuel entry for an asset (for odometer validation)
  getLastFuelEntry: async (db, args) => {
    const assetId = String((args && args[0]) || '').trim();
    if (!assetId) return { status: 'success', success: true, data: { lastKm: null }, lastKm: null };

    const row = await queryOne(db, `
      SELECT odometer_km FROM fuel_entries 
      WHERE asset_id = ? 
      ORDER BY entry_date DESC 
      LIMIT 1
    `, [assetId]);

    const km = row ? Number(row.odometer_km) : null;
    return { status: 'success', success: true, data: { lastKm: km }, lastKm: km };
  },

  // RFQGS.getRFQStockMap â€” available stock per geo for RFQ.
  getRFQStockMap: async (db, args) => {
    const site = String((args && args[0]) || '').trim().toUpperCase();
    const rows = await queryAll(db, `
      SELECT COALESCE(s.geo, p.geo) AS geo, s.location_id,
             SUM(COALESCE(s.available_qty, s.quantity, 0)) AS available
      FROM stock s
      LEFT JOIN products p ON p.id = s.item_id
      WHERE s.is_active = 1
      GROUP BY COALESCE(s.geo, p.geo), s.location_id
    `);
    const siteStock = {};
    const bodegaStock = {};
    (rows || []).forEach((x) => {
      if (!x.geo) return;
      const loc = String(x.location_id || '').trim().toUpperCase();
      const avail = Number(x.available) || 0;
      if (site && loc === site) {
        siteStock[x.geo] = (siteStock[x.geo] || 0) + avail;
      }
      if (loc === 'BODEGA' || loc === 'STORE') {
        bodegaStock[x.geo] = (bodegaStock[x.geo] || 0) + avail;
      }
    });
    return { siteStock, bodegaStock };
  },

  // QuoteMgmtGS.getRequirementQuoteRows â€” quotes for a requisition/order.
  getRequirementQuoteRows: async (db, args) => {
    const orderId = String(args[0] || '').trim();
    if (!orderId) return [];
    return queryAll(db, `SELECT q.id, q.quote_no, q.supplier_id, q.status, q.total, q.created_at FROM quotes q WHERE q.requisition_id = ? ORDER BY q.created_at DESC`, [orderId]);
  },

  // CÃ³digo.js.getPendingRequirementsForRFQ â€” requirements grouped by order for RFQ page.
  getPendingRequirementsForRFQ: async (db, args = []) => {
    const site = args && args[0] ? String(args[0]).trim() : '';
    const statusFilter = args && args[1] ? String(args[1]).trim().toLowerCase() : 'approved';

    const allHistory = await IMPLEMENTED.getRequirementsHistory(db);

    let pending;
    if (statusFilter === 'all') {
      pending = allHistory.filter((item) => item.estado && !item.estado.toString().toLowerCase().includes('pend'));
    } else {
      pending = allHistory.filter((item) => item.estado && item.estado.toString().toLowerCase().includes(statusFilter));
    }
    if (site) {
      pending = pending.filter((item) => item.faena === site);
    }

    const products = await queryAll(db, `
      SELECT p.geo, p.pn,
             p.description_es AS es, p.description AS en,
             c.name AS category,
             sc.name AS subCategory,
             s.name AS supplier
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      LEFT JOIN sub_categories sc ON sc.id = p.sub_category_id
      LEFT JOIN suppliers s ON s.id = p.supplier_id
      WHERE p.is_active = 1
    `);
    const masterMap = new Map();
    (products || []).forEach((p) => {
      if (p.geo && !masterMap.has(p.geo)) {
        masterMap.set(p.geo, {
          en: p.en || '',
          es: p.es || '',
          supplier: p.supplier || '',
          category: p.category || '',
          subCategory: p.subCategory || '',
          pn: p.pn || ''
        });
      }
    });

    const quotes = await queryAll(db, `
      SELECT q.id, q.quote_no, COALESCE(q.ref_id, r.requisition_no) AS ref_order, q.supplier, q.status,
             qi.geo
      FROM quotes q
      LEFT JOIN requisitions r ON r.id = q.requisition_id
      JOIN quote_items qi ON qi.quote_id = q.id
      WHERE LOWER(q.status) != 'deleted'
    `);
    const quotesByOrderGeo = {};
    (quotes || []).forEach((q) => {
      if (!q.geo) return;
      const key = String(q.ref_order || '').trim() + '||' + String(q.geo || '').trim();
      (quotesByOrderGeo[key] = quotesByOrderGeo[key] || []).push({
        supplier: q.supplier || '',
        quoteId: q.quote_no || '',
        status: q.status || ''
      });
    });

    const GENERAL_TOKENS = ['', 'general', 'generica', 'generico', 'sin categoria', 'sin cat', 'uncategorized', 'varios', 'n/a', 'na', 'none', '-'];
    const resolveCategory = (reqCat, masterCat) => {
      let cat = '';
      const a = String(reqCat || '').trim();
      if (a && !GENERAL_TOKENS.includes(a.toLowerCase())) {
        cat = a;
      } else {
        const b = String(masterCat || '').trim();
        if (b && !GENERAL_TOKENS.includes(b.toLowerCase())) {
          cat = b;
        } else {
          cat = 'General';
        }
      }
      if (cat.toUpperCase() === 'OPERACIONES') return 'OPERACIONES';
      if (cat.toUpperCase() === 'MANTENIMIENTO') return 'MANTENIMIENTO';
      if (cat.toUpperCase() === 'GENERAL') return 'General';
      return cat;
    };

    const groupedReqs = {};
    pending.forEach((item) => {
      if (!groupedReqs[item.order]) {
        groupedReqs[item.order] = {
          id: item.order,
          date: item.fecha,
          site: item.faena,
          subArea: item.subArea || '',
          status: item.estado || '',
          items: []
        };
      }
      const official = masterMap.get(item.geo) || { en: '', es: '', supplier: '', category: '', subCategory: '', pn: '' };
      const qKey = String(item.order || '').trim() + '||' + String(item.geo || '').trim();
      groupedReqs[item.order].items.push({
        p: item.pn || official.pn || '',
        geo: item.geo || '',
        es: (official.es || item.desc || '').toString().trim(),
        en: (official.en || '').toString().trim(),
        req_desc: (item.desc || '').toString().trim(),
        qty: item.cant || 0,
        supplier: official.supplier || '',
        category: resolveCategory(item.category, official.category),
        subCategory: official.subCategory || '',
        quotedBy: quotesByOrderGeo[qKey] || [],
        reqItemNotes: [{ ref: String(item.order || ''), notes: String(item.itemNotes || '') }],
        reqSupplierNotes: [{ ref: String(item.order || ''), notes: String(item.supplierNotes || '') }],
        images: String(item.images || '')
      });
    });

    return Object.values(groupedReqs);
  },

  // CÃ³digo.js.getInventoryChunk â€” paginated product inventory.
  getInventoryChunk: async (db, args) => {
    const page = Math.max(parseInt(args[0]) || 1, 1);
    const limit = Math.max(parseInt(args[1]) || 50, 1);
    const offset = (page - 1) * limit;
    return queryAll(db, `SELECT id, geo, pn, name, description, unit, cost, min_qty, max_qty FROM products WHERE is_active = 1 ORDER BY geo LIMIT ? OFFSET ?`, [limit, offset]);
  },

  // GestionActivosGS.getAssetsData(assetType) â€” the asset list for a tab.
  // GAS shape: [{_rowIndex, name}]
  getAssetsData: async (db, args) => {
    const assetType = String(args[0] || '');
    const column = ASSET_TYPE_COLUMN[assetType];
    if (!column) throw new Error('Tipo de activo no vÃ¡lido.');
    const rows = await queryAll(db, `SELECT id, ${column} AS name FROM movement_val ORDER BY id`);
    return rows
      .filter((r) => r.name && String(r.name).trim() !== '')
      .map((r) => ({ _rowIndex: r.id, name: String(r.name).trim() }));
  },

  // GestionActivosGS.saveAsset(assetType, assetData, isEdit, userRole)
  saveAsset: async (db, args) => {
    const [assetType, assetData, isEdit, userRole] = args;
    const column = ASSET_TYPE_COLUMN[String(assetType || '')];
    if (!column) throw new Error('Tipo de activo no vÃ¡lido.');
    if (isEdit && !isAuthorizedRole(userRole)) {
      throw new Error('Acceso denegado: Solo usuarios con rol Admin o Manager pueden editar registros.');
    }
    const name = String((assetData && assetData.name) || '').trim();
    if (!name) throw new Error('El nombre o identificador no puede estar vacÃ­o.');

    if (isEdit && assetData && assetData._rowIndex) {
      await exec(db, `UPDATE movement_val SET ${column} = ? WHERE id = ?`, [name, assetData._rowIndex]);
    } else {
      await exec(db, `INSERT INTO movement_val (${column}) VALUES (?)`, [name]);
    }
    return true;
  },

  // GestionActivosGS.deleteAsset(assetType, rowIndex, userRole)
  deleteAsset: async (db, args) => {
    const [assetType, rowIndex, userRole] = args;
    const column = ASSET_TYPE_COLUMN[String(assetType || '')];
    if (!column) throw new Error('Tipo de activo no vÃ¡lido.');
    if (!isAuthorizedRole(userRole)) {
      throw new Error('Acceso denegado: Solo usuarios con rol Admin o Manager pueden eliminar registros.');
    }
    if (!rowIndex) throw new Error('No se pudo encontrar el registro a eliminar.');
    await exec(db, `UPDATE movement_val SET ${column} = NULL WHERE id = ?`, [rowIndex]);
    return true;
  },

  // CreateBulkPOMACGS.getMacroHistoryLogs â€” the bulk-PO audit trail.
  getMacroHistoryLogs: async (db) => {
    const rows = await queryAll(db, `
      SELECT timestamp, user_email, po_count, export_type, file_id
      FROM macro_history_log
      ORDER BY timestamp DESC, id DESC
    `);
    return rows.map((r) => {
      const d = r.timestamp ? new Date(String(r.timestamp).replace(' ', 'T')) : null;
      const ts = d && !isNaN(d.getTime())
        ? d.toISOString().slice(0, 16).replace('T', ' ')
        : String(r.timestamp || '');
      return {
        timestamp: ts,
        user: r.user_email || '',
        poCount: r.po_count || 0,
        type: r.export_type || '',
        driveId: r.file_id || ''
      };
    });
  },

  // CÃ³digo.js.getRequirementRouting(siteName, categoryName, subAreaName)
  // Recipients come from the users table (Position = category and Role in
  // office/admin/manager); the suffix comes from the site code.
  getRequirementRouting: async (db, args) => {
    const [siteName, categoryName, subAreaName] = args;
    const sName = String(siteName || '').trim();

    // Suffix lookup from site (suffix -> code -> site_id).
    const site = sName
      ? await queryOne(db, `
          SELECT site_id, code, suffix
          FROM sites
          WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))
             OR LOWER(TRIM(site_id)) = LOWER(TRIM(?))
             OR LOWER(TRIM(code)) = LOWER(TRIM(?))
             OR LOWER(TRIM(suffix)) = LOWER(TRIM(?))
          ORDER BY active DESC, id ASC
          LIMIT 1
        `, [sName, sName, sName, sName])
      : null;
    const suffix = resolveSiteSuffix(site, 'REQ');

    // SubArea routing override: when a SubArea is given, its emails replace
    // the category-based recipients.
    const subAreaRequested = String(subAreaName || '').trim();
    if (subAreaRequested) {
      const sa = await queryOne(db, `
        SELECT name, email, suffix FROM sub_areas
        WHERE LOWER(name) = LOWER(?) AND active = 1 LIMIT 1
      `, [subAreaRequested]);
      if (sa && sa.email) {
        const emails = String(sa.email).split(/[,;]/).map((e) => e.trim()).filter(Boolean);
        return {
          emails: emails.length ? emails.join(', ') : 'procurement@yourcompany.com',
          suffix: suffix !== 'REQ' ? suffix : (sa.suffix || 'REQ'),
          matchedUsers: emails
        };
      }
    }

    // Accepted categories: empty/General means only General-ish categories.
    const GENERAL_CATEGORIES = ['general', 'generica', 'generico', 'sin categoria', 'sin cat', 'uncategorized', 'varios'];
    const cTokens = String(categoryName || '')
      .split(/[,;]+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    const isGeneralRequest = cTokens.length === 0 || cTokens.every((t) => GENERAL_CATEGORIES.includes(t));
    const acceptedCats = isGeneralRequest ? GENERAL_CATEGORIES : cTokens;

    const users = await queryAll(db, `SELECT email, position, role, is_active FROM users`);
    const emails = [];
    (users || []).forEach((u) => {
      const uCat = String(u.position || '').trim().toLowerCase();
      const uRole = String(u.role || '').trim().toLowerCase();
      if (!uCat) return;                       // no Position â†’ never a recipient
      if (!acceptedCats.includes(uCat)) return;
      if (!['office', 'admin', 'manager'].includes(uRole)) return;
      if (Number(u.is_active) !== 1) return;
      const email = String(u.email || '').trim();
      if (email && !emails.includes(email)) emails.push(email);
    });

    return {
      emails: emails.length ? emails.join(', ') : 'procurement@yourcompany.com',
      suffix,
      matchedUsers: emails
    };
  },

  // CreateReqGS.getRoutingPreview(site, category, userEmail, subArea)
  getRoutingPreview: async (db, args) => {
    const [site, category, userEmail, subArea] = args;
    const routing = await IMPLEMENTED.getRequirementRouting(db, [site, category, subArea || '']);
    const signature = await IMPLEMENTED.getUserSignature(db, [userEmail]);
    return {
      routing: {
        emails: routing.emails || '',
        suffix: routing.suffix || 'GEN'
      },
      subArea: subArea || '',
      signature
    };
  },

  // QuoteMgmtGS.getReqQuoteTimeline(orderId) â€” the requirement/quote timeline.
  getReqQuoteTimeline: async (db, args) => {
    const oid = String(args[0] || '').trim();
    const empty = {
      orderId: oid, reqCreated: '', reqCreatedIso: '', reqApprovedBy: '',
      reqApprovedDate: '', reqLastModifiedBy: '', reqLastModified: '',
      reqLastModifiedIso: '', reqModCount: 0, quotes: []
    };
    if (!oid) return empty;

    const req = await queryOne(db, `
      SELECT requisition_no, created_at, updated_at, requested_by,
             last_modified_by, last_modified_date, mod_count
      FROM requisitions
      WHERE requisition_no = ? OR id = ?
      LIMIT 1
    `, [oid, oid]);
    if (!req) return empty;

    const created = req.created_at ? new Date(String(req.created_at).replace(' ', 'T')) : null;
    const modified = req.updated_at ? new Date(String(req.updated_at).replace(' ', 'T')) : null;

    const quotes = await queryAll(db, `
      SELECT q.id, q.quote_no, q.requisition_id, q.status, q.total,
             q.created_at, q.updated_at, q.created_by,
             q.last_modified_by, q.last_modified_date, q.mod_count,
             COALESCE(q.supplier, s.name) AS supplier
      FROM quotes q
      LEFT JOIN suppliers s ON s.id = q.supplier_id
      WHERE q.requisition_id = ?
         OR q.requisition_id IN (SELECT id FROM requisitions WHERE requisition_no = ?)
         OR q.ref_id = ?
      ORDER BY q.created_at ASC
    `, [oid, oid, oid]);

    return {
      orderId: oid,
      reqCreated: created && !isNaN(created.getTime()) ? created.toISOString() : '',
      reqCreatedIso: created && !isNaN(created.getTime()) ? created.toISOString() : '',
      reqApprovedBy: '',
      reqApprovedDate: '',
      reqLastModifiedBy: req.requested_by || '',
      reqLastModified: modified && !isNaN(modified.getTime()) ? modified.toISOString() : '',
      reqLastModifiedIso: modified && !isNaN(modified.getTime()) ? modified.toISOString() : '',
      reqModCount: 0,
      quotes: (quotes || []).map((q) => {
        const qc = q.created_at ? new Date(String(q.created_at).replace(' ', 'T')) : null;
        const qm = q.updated_at ? new Date(String(q.updated_at).replace(' ', 'T')) : null;
        return {
          supplier: q.supplier || '',
          quoteId: q.quote_no || q.id,
          createdDate: qc && !isNaN(qc.getTime()) ? qc.toISOString() : '',
          createdBy: q.created_by || '',
          lastModifiedDate: q.last_modified_date || (qm && !isNaN(qm.getTime()) ? qm.toISOString() : ''),
          lastModifiedBy: q.last_modified_by || q.created_by || '',
          modCount: Number(q.mod_count) || 0,
          uploadedDate: '',
          uploadedBy: '',
          approvedBy: '',
          approvedDate: '',
          status: q.status || '',
          total: Number(q.total) || 0
        };
      })
    };
  },

  // CÃ³digo.js.getLifecycleReportData(params) â€” the requirement lifecycle view.
  getLifecycleReportData: async (db, args) => {
    const params = args[0] || {};
    const reqRows = await IMPLEMENTED.getRequirementsHistory(db, []);

    const reqMap = {};
    (reqRows || []).forEach((r) => {
      const orderId = String(r.order || '').trim();
      if (!orderId) return;
      if (!reqMap[orderId]) {
        reqMap[orderId] = {
          orderId,
          createdDate: r.fecha || '',
          site: r.faena || '',
          category: r.category || '',
          creator: r.user || '',
          items: [],
          quoteIds: new Set(),
          suppliers: new Set(),
          lastUpdated: r.fecha || ''
        };
      }
      reqMap[orderId].items.push({
        pn: r.pn || '',
        geo: r.geo || '',
        desc: r.desc || '',
        qty: r.cant || 0,
        estado: r.estado || '',
        pdfUrl: r.pdfUrl || '',
        quotes: []
      });
    });

    // Attach the quotes that reference each requirement.
    const quotes = await queryAll(db, `
      SELECT q.id, q.quote_no, q.requisition_id, q.status, q.total, q.created_at,
             s.name AS supplier
      FROM quotes q
      LEFT JOIN suppliers s ON s.id = q.supplier_id
    `);
    (quotes || []).forEach((q) => {
      const orderId = String(q.requisition_id || '').trim();
      const req = reqMap[orderId];
      if (!req) return;
      req.quoteIds.add(q.quote_no || q.id);
      if (q.supplier) req.suppliers.add(q.supplier);
      const qc = q.created_at ? new Date(String(q.created_at).replace(' ', 'T')) : null;
      const iso = qc && !isNaN(qc.getTime()) ? qc.toISOString() : '';
      req.items.forEach((it) => {
        it.quotes.push({
          quoteId: q.quote_no || q.id,
          supplier: q.supplier || '',
          estado: q.status || '',
          status: q.status || '',
          total: Number(q.total) || 0,
          timestampIso: iso
        });
      });
    });

    const entries = buildLifecycleEntries(reqMap);

    // Optional filters (site / category / stage) from the GAS params object.
    let filtered = entries;
    if (params && params.site) {
      const s = String(params.site).toLowerCase();
      filtered = filtered.filter((e) => String(e.site || '').toLowerCase() === s);
    }
    if (params && params.category) {
      const c = String(params.category).toLowerCase();
      filtered = filtered.filter((e) => String(e.category || '').toLowerCase() === c);
    }
    if (params && params.stage) {
      const st = String(params.stage).toLowerCase();
      filtered = filtered.filter((e) => String(e.stage || '').toLowerCase() === st);
    }

    return { entries: filtered, total: filtered.length };
  },

  // QuoteMgmtGS.getPoReminderDraft — build PO creation reminder draft for Approved quote.
  getPoReminderDraft: async (db, args, authenticatedUser, r2) => {
    const raw = args[0];
    const payload = (raw && typeof raw === 'object') ? raw : { orderId: String(raw || '').trim() };
    return buildPoReminderMail_(db, payload, authenticatedUser, r2, true);
  },

  // QuoteMgmtGS.sendPoReminderEmail — dispatch PO creation reminder email via Microsoft Graph.
  sendPoReminderEmail: async (db, args, authenticatedUser, r2) => {
    const raw = args[0];
    const payload = (raw && typeof raw === 'object') ? raw : { orderId: String(raw || '').trim() };
    return buildPoReminderMail_(db, payload, authenticatedUser, r2, false);
  },

  // CÃ³digo.js.getUserSignature â€” HTML signature block for a user email.
  getUserSignature: async (db, args) => {
    const email = String(args[0] || '').trim();
    const r = await queryOne(db, `SELECT name, position, site, email, sign_link FROM users WHERE email = ? LIMIT 1`, [email]);
    if (!r) return '<div><strong>RECON Drilling</strong></div>';
    const imageSrc = r.sign_link || '';
    return `<div style="font-family:Arial,sans-serif;margin-top:15px;line-height:1.2;"><img src="${imageSrc}" style="width:120px;height:auto;display:block;margin-bottom:8px;" alt="RECON Logo"><div style="border-left:2px solid #198754;padding-left:10px;margin-top:5px;"><strong style="font-size:14px;color:#333;">${r.name || ''}</strong><br><span style="font-size:12px;color:#666;">${r.position || ''} | ${r.site || 'Chile'}</span><br><span style="font-size:11px;color:#198754;">${r.email || ''}</span></div></div>`;
  },

  // CÃ³digo.js.getCesiumToken â€” Cesium access token from config.
  getCesiumToken: async (db) => {
    const r = await queryOne(db, `SELECT value FROM config WHERE key = 'cesium_token' LIMIT 1`);
    return r ? r.value : '';
  },

  // CÃ³digo.js.getCompanyLogo â€” company logo URL from config.
  getCompanyLogo: async (db) => {
    const r = await queryOne(db, `SELECT value FROM config WHERE key = 'company_logo' LIMIT 1`);
    return r ? r.value : '';
  },

  // CreateBulkPOMACGS.getDownloadUrlById â€” download URL (R2 key) for a file id.
  getDownloadUrlById: async (db, args) => {
    const fileId = String(args[0] || '').trim();
    const r = await queryOne(db, `SELECT r2_key FROM files WHERE id = ? LIMIT 1`, [fileId]);
    return r ? r.r2_key : null;
  },

  // CÃ³digo.js.getEmailSuggestions â€” people + supplier email suggestions.
  getEmailSuggestions: async (db, args) => {
    const term = String(args[0] || '').trim().toLowerCase();
    if (!term) return [];
    const results = [];
    const seen = {};
    const add = (label, value, source) => {
      if (!value || !label) return;
      const key = String(value).toLowerCase();
      if (seen[key]) return;
      seen[key] = true;
      results.push({ label, value, source });
    };
    const ures = await queryAll(db, `SELECT name, email FROM users WHERE is_active = 1`);
    (ures || []).forEach((p) => {
      const email = String(p.email || '').trim().toLowerCase();
      const name = String(p.name || '').trim();
      if (!email || !name) return;
      if (name.indexOf(term) !== -1 || email.indexOf(term) !== -1) {
        add(name + ' <' + email + '>', email, 'people');
      }
    });
    const sres = await queryAll(db, `SELECT name, email FROM suppliers WHERE active = 1`);
    (sres || []).forEach((s) => {
      const email = String(s.email || '').trim().toLowerCase();
      const name = String(s.name || '').trim();
      if (!email || !name) return;
      if (name.indexOf(term) !== -1 || email.indexOf(term) !== -1) {
        add(name + ' <' + email + '>', email, 'supplier');
      }
    });
    results.sort((a, b) => (a.label || '').localeCompare(b.label || ''));
    return results.slice(0, 10);
  },

  // CÃ³digo.js.getAdminData â€” full admin data for the Validation module.
  getAdminData: async (db) => {
    // Sites (active only) â€” used for site filter + user site dropdown
    const siteRows = await queryAll(db, `
      SELECT name, code, suffix, email, address, latitude, longitude, active
      FROM sites
      WHERE active = 1
      ORDER BY name
    `);
    const sites = (siteRows || []).map((s) => ({
      name: s.name || '',
      code: s.code || '',
      suffix: s.suffix || '',
      email: s.email || '',
      address: s.address || '',
      latitude: s.latitude != null ? s.latitude : '',
      longitude: s.longitude != null ? s.longitude : '',
      active: s.active != null ? s.active : 1
    }));

    // Categories â€” used for SubCat parent dropdown
    const catRows = await queryAll(db, `SELECT name FROM categories WHERE active = 1 ORDER BY name`);
    const categories = (catRows || []).map((c) => ({ name: c.name, email: '' }));

    // Sub categories with parent name
    const subCatRows = await queryAll(db, `
      SELECT sc.name AS name, c.name AS parent
      FROM sub_categories sc
      LEFT JOIN categories c ON sc.category_id = c.id
      WHERE sc.active = 1
      ORDER BY c.name, sc.name
    `);
    const subCats = (subCatRows || []).map((s) => ({ parent: s.parent || '', name: s.name }));

    // Brands
    const brandRows = await queryAll(db, `SELECT name FROM brands WHERE active = 1 ORDER BY name`);
    const brands = (brandRows || []).map((b) => ({ name: b.name }));

    // Suppliers
    const suppRows = await queryAll(db, `SELECT name, email FROM suppliers WHERE active = 1 ORDER BY name`);
    const suppliers = (suppRows || []).map((s) => ({ name: s.name, email: s.email || '' }));

    // Currencies (all, including inactive, for Admin management)
    const currencyRows = await queryAll(db, `SELECT id, name, code, symbol, active FROM currencies ORDER BY name`);
    const currencies = (currencyRows || []).map((c) => ({
      id: c.id,
      name: c.name || '',
      code: c.code || '',
      symbol: c.symbol || '',
      active: c.active != null ? c.active : 1
    }));

    // Users â€” all users for user management (PIN intentionally omitted)
    const userRows = await queryAll(db, `
      SELECT user_id, email, name, phone, position, site, role, account_type, is_active
      FROM users
      ORDER BY name
    `);
    const users = (userRows || []).map((u) => ({
      userId: u.user_id || '',
      pin: '', // Never expose PIN hashes to the client
      name: u.name || '',
      email: u.email || '',
      phone: u.phone || '',
      position: u.position || '',
      site: u.site || '',
      role: u.role || 'USER',
      accountType: u.account_type || 'employee',
      active: String(u.is_active === 1 ? 1 : 0),
    }));

    // People (active only) â€” roster for the employee dropdown when adding a user
    const peopleRows = await queryAll(db, `
      SELECT id, name, department, active, sector, rut, email
      FROM people
      WHERE active = 1
      ORDER BY LOWER(name)
    `);
    const people = (peopleRows || []).map((p) => ({
      id: p.id,
      name: p.name || '',
      department: p.department || '',
      active: Number(p.active) === 1,
      sector: p.sector || '',
      rut: p.rut || '',
      email: p.email || '',
    }));

    // Config flags (feature toggles)
    const getConfigFlag = async (key, defaultVal) => {
      const r = await queryOne(db, `SELECT value FROM config WHERE key = ? LIMIT 1`, [key]);
      if (!r || r.value == null) return defaultVal;
      return String(r.value).toUpperCase() === 'TRUE' || r.value === '1';
    };

    const [
      reqEmailEnabled, reqPdfEnabled, quoEmailEnabled, quoPdfEnabled,
      quoteEmailPending, quoteEmailQuoted, quoteEmailApproved,
      quoteEmailSent, quoteEmailReceived, quoteEmailDespatched,
      quoteEmailFinalReceived,
      allowNegativeStock,
    ] = await Promise.all([
      getConfigFlag('reqEmailEnabled', true),
      getConfigFlag('reqPdfEnabled', true),
      getConfigFlag('quoEmailEnabled', true),
      getConfigFlag('quoPdfEnabled', true),
      getConfigFlag('quoteEmailPending', true),
      getConfigFlag('quoteEmailQuoted', true),
      getConfigFlag('quoteEmailApproved', true),
      getConfigFlag('quoteEmailSent', false),
      getConfigFlag('quoteEmailReceived', false),
      getConfigFlag('quoteEmailDespatched', false),
      getConfigFlag('quoteEmailFinalReceived', false),
      getConfigFlag('allowNegativeStock', false),
    ]);

    return {
      sites,
      categories,
      subCats,
      brands,
      suppliers,
      currencies,
      users,
      people,
      reqEmailEnabled,
      reqPdfEnabled,
      quoEmailEnabled,
      quoPdfEnabled,
      quoteEmailPending,
      quoteEmailQuoted,
      quoteEmailApproved,
      quoteEmailSent,
      quoteEmailReceived,
      quoteEmailDespatched,
      quoteEmailFinalReceived,
      allowNegativeStock,
    };
  },

  // CÃ³digo.js.getAutoSelectedSite â€” default active site.
  getAutoSelectedSite: async (db) => {
    const r = await queryOne(db, `SELECT name, site_id, code, suffix FROM sites WHERE active = 1 ORDER BY name LIMIT 1`);
    return r ? { name: r.name, code: resolveSiteSuffix(r, '') } : null;
  },

  // ControlCombustibleGS.saveFuelEntry â€” record a fuel consumption entry.
  // GAS appended: [Date, Proyecto, TipoActivo, ID/Patente, Litros, KM,
  //                Nombre, User]
  saveFuelEntry: async (db, args) => {
    const d = args[0] || {};
    const r = await exec(db, `
      INSERT INTO fuel_entries
        (entry_date, proyecto, tipo_activo, asset_id, liters, odometer_km, driver, user_email)
      VALUES (CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?)
    `, [
      d.proyecto || '', d.tipoActivo || '', d.assetId || '',
      Number(d.cantidadLitro) || 0, d.kilometraje ? Number(d.kilometraje) : null,
      d.nombre || '', d.userEmail || ''
    ]);
    const id = (r && r.meta && r.meta.last_row_id) || null;
    return { status: 'success', success: true, id, message: 'Registro guardado exitosamente' };
  },

  // ControlCombustibleGS.saveFuelPurchase â€” record a fuel purchase.
  // GAS appended: [Date, Proveedor, Litros, Factura, Nombre Usuario]
  saveFuelPurchase: async (db, args) => {
    const d = args[0] || {};
    const r = await exec(db, `
      INSERT INTO fuel_purchases (purchase_date, proveedor, litros, factura, user_name)
      VALUES (CURRENT_TIMESTAMP, ?, ?, ?, ?)
    `, [d.proveedor || '', Number(d.litros) || 0, d.factura || '', d.userName || '']);
    const id = (r && r.meta && r.meta.last_row_id) || null;
    return { status: 'success', success: true, id, message: 'Compra registrada exitosamente' };
  },

  // InvMovGS.savePerson â€” create or update a person (People sheet record).
  // GAS payload: {id, name, department, active, sector, notes, rut,
  //                biometricTemplate, email}
  savePerson: async (db, args) => {
    const p = args[0] || {};
    const active = p.active === true || p.active === 1 || p.active === 'TRUE' ? 1 : 0;

    if (p.id) {
      const existing = await queryOne(db, `SELECT id FROM people WHERE id = ? LIMIT 1`, [String(p.id)]);
      if (existing) {
        await exec(db, `
          UPDATE people SET name = ?, department = ?, active = ?, sector = ?,
                            notes = ?, rut = ?, biometric_template = ?, email = ?,
                            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `, [p.name || '', p.department || '', active, p.sector || '', p.notes || '',
        p.rut || '', p.biometricTemplate || '', p.email || '', String(p.id)]);
        return { success: true, message: 'Person updated successfully' };
      }
    }

    const id = 'RD-' + Date.now();
    await exec(db, `
      INSERT INTO people (id, name, department, active, sector, notes, rut, biometric_template, email)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, p.name || '', p.department || '', active, p.sector || '', p.notes || '',
      p.rut || '', p.biometricTemplate || '', p.email || '']);
    return { success: true, message: 'Person added successfully' };
  },

  // InvMovGS.togglePersonStatus â€” activate/deactivate a person.
  // GAS payload: (id, newStatus)
  togglePersonStatus: async (db, args) => {
    const [id, newStatus] = args;
    const active = newStatus === true || newStatus === 1 || newStatus === 'TRUE' ? 1 : 0;
    const r = await exec(db, `UPDATE people SET active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [active, String(id == null ? '' : id)]);
    const changes = (r && r.meta && r.meta.changes) || 0;
    if (!changes) return { success: false, message: 'Person not found' };
    return { success: true, message: active ? 'Person activated' : 'Person deactivated' };
  },

  // MinMaxGS.saveMinMaxItems â€” save min/max levels (one row per item).
  saveMinMaxItems: async (db, args) => {
    const items = args[0] || [];
    for (const it of items) {
      await exec(db, `INSERT INTO min_max (site, geo_code, min_qty, max_qty, updated_by) VALUES (?, ?, ?, ?, ?)`, [it.site, it.geo, it.min, it.max, it.updatedBy || '']);
    }
    return { success: true, count: items.length };
  },

  // MinMaxGS.deleteMinMaxItems â€” delete min/max rows.
  deleteMinMaxItems: async (db, args) => {
    const items = args[0] || [];
    for (const it of items) {
      await exec(db, `DELETE FROM min_max WHERE site = ? AND geo_code = ?`, [it.site, it.geo]);
    }
    return { success: true };
  },

  // LabelsGS.saveLabelTemplate â€” save or update a label template.
  // GAS payload: {templateId, templateName, elementsJson, canvasWidth, canvasHeight}
  saveLabelTemplate: async (db, args) => {
    const t = args[0] || {};
    const id = t.templateId || uuidv4();
    const existing = await queryOne(db, `SELECT id FROM labels WHERE id = ? LIMIT 1`, [id]);
    if (existing) {
      await exec(db, `
        UPDATE labels SET name = ?, template_data = ?, canvas_width = ?,
                          canvas_height = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [t.templateName || '', t.elementsJson || '', t.canvasWidth || null,
      t.canvasHeight || null, id]);
    } else {
      await exec(db, `
        INSERT INTO labels (id, name, template_data, canvas_width, canvas_height)
        VALUES (?, ?, ?, ?, ?)
      `, [id, t.templateName || '', t.elementsJson || '', t.canvasWidth || null,
        t.canvasHeight || null]);
    }
    return { success: true, message: 'Template saved successfully!', templateId: id };
  },

  // LabelsGS.getLabelTemplates â€” all templates, or one by id.
  getLabelTemplates: async (db, args) => {
    const templateId = args[0];
    const rows = await queryAll(db, `
      SELECT id, name, template_data, canvas_width, canvas_height, updated_at
      FROM labels ORDER BY name
    `);
    const templates = rows.map((r) => ({
      templateId: r.id,
      templateName: r.name || 'Untitled Template',
      elementsJson: r.template_data || '',
      updatedAt: r.updated_at ? new Date(String(r.updated_at).replace(' ', 'T')).toISOString() : new Date().toISOString(),
      canvasWidth: r.canvas_width,
      canvasHeight: r.canvas_height
    }));
    if (templateId) return templates.find((t) => t.templateId === templateId) || null;
    return templates;
  },

  // LabelsGS.deleteLabelTemplate â€” delete a label template.
  deleteLabelTemplate: async (db, args) => {
    const id = args[0];
    await exec(db, `DELETE FROM labels WHERE id = ?`, [id]);
    return { success: true };
  },

  // BundlesGS.saveBundle â€” create or update a bundle with its items.
  // GAS payload: {bundleId, name, isActive, items:[{geoCode, qty}]}
  saveBundle: async (db, args) => {
    const b = args[0] || {};
    const bundleId = b.bundleId || uuidv4();
    const name = b.name || '';
    const isActive = b.isActive === undefined ? 1 : (b.isActive ? 1 : 0);

    const existing = await queryOne(db, `SELECT id FROM bundles WHERE bundle_id = ? LIMIT 1`, [bundleId]);
    let rowId;
    if (existing) {
      rowId = existing.id;
      await exec(db, `UPDATE bundles SET name = ?, is_active = ? WHERE id = ?`, [name, isActive, rowId]);
      // Replace the item set (GAS rewrites the Bundle_Items rows).
      await exec(db, `DELETE FROM bundle_items WHERE bundle_id = ?`, [rowId]);
    } else {
      const r = await exec(db, `INSERT INTO bundles (bundle_id, name, is_active) VALUES (?, ?, ?)`, [bundleId, name, isActive]);
      rowId = (r && r.meta && r.meta.last_row_id) || null;
    }

    const items = b.items || [];
    for (const it of items) {
      await exec(db, `INSERT INTO bundle_items (bundle_id, geo_code, qty) VALUES (?, ?, ?)`, [rowId, it.geoCode || it.geo, it.qty || 1]);
    }
    return { success: true, bundleId };
  },

  // LocationMapGS.saveNewRack â€” create a rack location mapping.
  saveNewRack: async (db, args) => {
    const r = args[0] || {};
    await exec(db, `INSERT INTO item_location_map (location_id, rack_id, has_sides, no_of_shelves, item_id, side_code, shelf_level) VALUES (?, ?, ?, ?, ?, ?, ?)`, [r.locationId, r.rackId, r.hasSides ? 1 : 0, r.noOfShelves, r.itemId, r.sideCode, r.shelfLevel]);
    return { success: true };
  },

  // ScannerGS.saveStockCount(sessionData) â€” save a stock count and apply it
  // to the stock table.
  // GAS payload: {userName, location, stockMode, items:[{barcode, geo, pn, en, es, qty}]}
  saveStockCount: async (db, args) => {
    const c = args[0] || {};
    const countId = `SC-${Date.now()}`;
    const countDate = new Date().toISOString();
    const location = String(c.location || '').trim();
    const stockMode = String(c.stockMode || 'add').toLowerCase() === 'replace' ? 'replace' : 'add';
    const items = c.items || [];

    await exec(db, `INSERT INTO stock_counts (count_id, count_date, user_name, status, location, stock_mode) VALUES (?, ?, ?, 'Completed', ?, ?)`,
      [countId, countDate, c.userName || 'System', location, stockMode]);

    for (const it of items) {
      await exec(db, `INSERT INTO stock_count_items (count_id, barcode, geo, product_number, desc_en, desc_es, quantity, count_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [countId, it.barcode || '', it.geo || '', it.pn || '', it.en || it.name || '', it.es || '', Number(it.qty) || 0, countDate]);
    }

    // Apply the count to the stock table (upsert missing rows, fix replace math, sync site_id + location_id).
    const siteInfo = await resolveSite(db, location);
    const resolvedLocName = siteInfo ? siteInfo.name : location;
    const resolvedSiteId = siteInfo ? siteInfo.id : null;
    const userName = c.userName || 'System';

    let processed = 0;
    const skipped = [];
    for (const it of items) {
      const lookupCode = String(it.geo || it.barcode || it.pn || '').trim();
      if (!lookupCode) continue;
      const counted = Number(it.qty) || 0;

      const product = await resolveProduct(db, it.geo || '')
        || await resolveProduct(db, it.barcode || '')
        || await resolveProduct(db, it.pn || '');

      if (!product) {
        skipped.push({ barcode: it.barcode || '', geo: it.geo || '', pn: it.pn || '', reason: 'Product not found' });
        continue;
      }

      if (stockMode === 'replace') {
        await adjustStock(db, {
          itemId: product.id,
          product,
          siteId: resolvedSiteId,
          locationId: resolvedLocName,
          locationType: 'Site',
          setQuantity: counted,
          userName,
          txType: 'StockCount',
          referenceId: countId,
          referenceType: 'StockCount',
          comments: `Stock Count (replace) - ${resolvedLocName}`,
          createdAt: countDate,
          ledgerSkipIfZero: false
        });
      } else {
        await adjustStock(db, {
          itemId: product.id,
          product,
          siteId: resolvedSiteId,
          locationId: resolvedLocName,
          locationType: 'Site',
          delta: counted,
          userName,
          txType: 'StockCount',
          referenceId: countId,
          referenceType: 'StockCount',
          comments: `Stock Count (add) - ${resolvedLocName}`,
          createdAt: countDate,
          ledgerSkipIfZero: false
        });
      }
      processed++;
    }

    return { success: true, countId, stockUpdated: true, stockMode, processed, skipped };
  },

  // CÃ³digo.js.updateInventoryItem â€” update a product's inventory fields.
  updateInventoryItem: async (db, args) => {
    const it = args[0] || {};
    await exec(db, `UPDATE products SET pn = ?, name = ?, description = ?, unit = ?, cost = ?, min_qty = ?, max_qty = ? WHERE geo = ?`, [it.pn, it.name, it.description, it.unit, it.cost, it.minQty, it.maxQty, it.geo]);
    return { success: true };
  },

  // updateRequirementOnSheetWithItemStatuses: updates requisition header + items and finishes bg job
  updateRequirementOnSheetWithItemStatuses: async (db, args, authenticatedUser, r2, appLocals) => {
    let orderId, header, items, customRecipient, jobId;

    // Handle both signatures:
    // Signature A (standard webapp): [orderId, header, items, customRecipient, jobId]
    // Signature B (array of updates): [[{ itemId, status }]]
    if (typeof args[0] === 'string') {
      orderId = String(args[0] || '').trim();
      header = args[1] || {};
      items = Array.isArray(args[2]) ? args[2] : [];
      customRecipient = args[3] || null;
      jobId = args[4] || (header && header._jobId) || null;
    } else if (Array.isArray(args[0])) {
      const updates = args[0] || [];
      const affectedRequisitionIds = new Set();
      for (const u of updates) {
        if (u && u.itemId) {
          const item = await queryOne(db, 'SELECT requisition_id FROM requisition_items WHERE id = ?', [u.itemId]);
          await exec(db, 'UPDATE requisition_items SET status = ? WHERE id = ?', [u.status || 'Pending', u.itemId]);
          if (item && item.requisition_id) affectedRequisitionIds.add(item.requisition_id);
        }
      }
      const actorUserId = authenticatedUser && (authenticatedUser.userId || authenticatedUser.user_id);
      for (const requisitionId of affectedRequisitionIds) {
        const requisition = await queryOne(db, 'SELECT id, requisition_no, emails FROM requisitions WHERE id = ?', [requisitionId]);
        if (requisition) {
          try {
            await notifyRequisitionEvent(db, appLocals, requisition, 'edited', actorUserId);
          } catch (nErr) {
            console.error('Requisition notification error:', nErr.message);
          }
        }
      }
      return { success: true, count: updates.length };
    }

    try {
      const req = await queryOne(db, 'SELECT id, mod_count, requisition_no, emails, category FROM requisitions WHERE requisition_no = ? OR id = ? LIMIT 1', [orderId, orderId]);
      if (!req) {
        if (jobId) await IMPLEMENTED.bgFinishJob(db, [jobId, false, { step: 'Requirement not found', error: 'Requirement ' + orderId + ' not found' }]);
        return { success: false, message: 'Requirement not found: ' + orderId };
      }

      const newModCount = (Number(req.mod_count) || 0) + 1;
      const editorName = header.userName || (authenticatedUser && (authenticatedUser.name || authenticatedUser.email)) || 'System Edit';

      const site = String(header.faena || header.site || '').trim();
      const siteRow = site
        ? await queryOne(db, 'SELECT id, name FROM sites WHERE lower(name) = lower(?) OR lower(site_id) = lower(?) LIMIT 1', [site, site])
        : null;

      // Update requisition header
      await exec(db, `
        UPDATE requisitions
        SET site_id = COALESCE(?, site_id),
            site = COALESCE(?, site),
            sub_area = COALESCE(?, sub_area),
            emails = CASE WHEN ? != '' THEN ? ELSE emails END,
            last_modified_by = ?,
            last_modified_date = CURRENT_TIMESTAMP,
            mod_count = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [
        siteRow ? siteRow.id : null,
        siteRow ? siteRow.name : (site || null),
        header.subArea !== undefined ? header.subArea : null,
        String(header.emails || '').trim(),
        String(header.emails || '').trim(),
        editorName,
        newModCount,
        req.id
      ]);

      // Update existing line items and insert newly added ones (same category only)
      const reqCategoryNorm = (String(req.category || '').trim() || 'General').toLowerCase();
      let insertedCount = 0;
      const skippedNewItems = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it) continue;

        let existingItem = null;
        if (it.id || it.itemId) {
          existingItem = await queryOne(db, 'SELECT id FROM requisition_items WHERE id = ?', [it.id || it.itemId]);
        }
        if (!existingItem && it.geo) {
          existingItem = await queryOne(db, 'SELECT id FROM requisition_items WHERE requisition_id = ? AND geo = ? LIMIT 1', [req.id, it.geo]);
        }

        if (existingItem) {
          const newQty = it.cant !== undefined && it.cant !== null ? Number(it.cant) : null;
          await exec(db, `
            UPDATE requisition_items
            SET original_quantity = CASE WHEN (original_quantity IS NULL OR original_quantity = 0) THEN COALESCE(quantity_requested, ?) ELSE original_quantity END,
                quantity_requested = COALESCE(?, quantity_requested),
                status = COALESCE(?, status),
                notes = COALESCE(?, notes),
                item_notes = COALESCE(?, item_notes),
                supplier_notes = COALESCE(?, supplier_notes),
                pn = COALESCE(?, pn),
                description_es = COALESCE(?, description_es)
            WHERE id = ?
          `, [
            newQty,
            newQty,
            it.estado || it.status || null,
            it.itemNotes !== undefined ? it.itemNotes : null,
            it.itemNotes !== undefined ? it.itemNotes : null,
            it.supplierNotes !== undefined ? it.supplierNotes : null,
            it.pn || null,
            it.es || it.desc || null,
            existingItem.id
          ]);
        } else if (it.geo) {
          const geoTrim = String(it.geo).trim();
          const product = await queryOne(db, `
            SELECT p.id, p.geo, p.pn, p.description, p.description_es, c.name AS category_name
            FROM products p
            LEFT JOIN categories c ON c.id = p.category_id
            WHERE p.geo = ?
            LIMIT 1
          `, [geoTrim]);
          if (!product) {
            skippedNewItems.push(`${geoTrim} (not found in catalog)`);
            continue;
          }
          const prodCategoryNorm = (String(product.category_name || '').trim() || 'General').toLowerCase();
          if (prodCategoryNorm !== reqCategoryNorm) {
            skippedNewItems.push(`${geoTrim} (category mismatch: ${product.category_name || 'General'} != ${req.category || 'General'})`);
            continue;
          }
          const newQty = it.cant !== undefined && it.cant !== null ? Number(it.cant) : 0;
          await exec(db, `
            INSERT INTO requisition_items (
              requisition_id, product_id, quantity_requested, original_quantity,
              notes, geo, pn, description_es, item_notes, supplier_notes, images, status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)
          `, [
            req.id,
            product.id,
            newQty,
            newQty,
            it.itemNotes || '',
            product.geo,
            it.pn || product.pn || '',
            it.es || product.description_es || it.desc || '',
            it.itemNotes || '',
            it.supplierNotes || '',
            it.estado || it.status || 'Pending'
          ]);
          insertedCount++;
        }
      }

      if (skippedNewItems.length) {
        console.warn('[updateRequirementOnSheetWithItemStatuses] Skipped new items:', { orderId, skippedNewItems });
      }

      const updatedReq = await queryOne(db, 'SELECT id, requisition_no, emails FROM requisitions WHERE id = ?', [req.id]);
      if (updatedReq) {
        try {
          const actorUserId = authenticatedUser && (authenticatedUser.userId || authenticatedUser.user_id);
          await notifyRequisitionEvent(db, appLocals, updatedReq, 'edited', actorUserId);
        } catch (nErr) {
          console.error('Requisition notification error:', nErr.message);
        }
      }

      // Finish background job so UI bubble shows 100% DONE
      const doneStep = skippedNewItems.length
        ? `Done (${insertedCount} added, ${skippedNewItems.length} skipped)`
        : (insertedCount ? `Done (${insertedCount} added)` : 'Done');
      if (jobId) {
        await IMPLEMENTED.bgFinishJob(db, [jobId, true, { step: doneStep, progress: 100 }]);
      }

      return { success: true, orderId: orderId, modCount: newModCount, insertedCount, skippedNewItems };
    } catch (err) {
      console.error('updateRequirementOnSheetWithItemStatuses error:', err);
      if (jobId) {
        await IMPLEMENTED.bgFinishJob(db, [jobId, false, { step: 'Failed', error: String(err && err.message || err) }]);
      }
      throw err;
    }
  },

  // CÃ³digo.js.updateRequirementOnSheetWithRecipient â€” set requisition recipient + send update email.
  updateRequirementOnSheetWithRecipient: async (db, args, authenticatedUser) => {
    const orderId = args[0] || '';
    const header = args[1] || {};
    const items = Array.isArray(args[2]) ? args[2] : [];
    const recipientEmail = args[3] || '';

    // Update the DB (recipient / requested_by)
    await exec(db, `UPDATE requisitions SET requested_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? OR requisition_no = ?`, [recipientEmail || '', orderId, orderId]);

    // Build email with item table (parity with GAS update email)
    const sender = String(authenticatedUser && authenticatedUser.email || '').trim().toLowerCase();
    if (!sender || !/@recondrilling\.com$/i.test(sender)) {
      return { success: true, emailSent: false, emailError: 'Email was not sent: the logged-in user must have a recondrilling.com email address.' };
    }

    const token = await getGraphAccessToken();
    if (!token) return { success: true, emailSent: false, emailError: 'Microsoft Graph credentials are not configured.' };

    const recipients = (value) => String(value || '')
      .split(/[;, \n]+/)
      .map((email) => email.trim())
      .filter(Boolean)
      .map((address) => ({ emailAddress: { address } }));

    const toEmails = recipients(header.emails || recipientEmail || '');
    const ccEmails = recipients('');

    const userBody = header.notes || '';
    const itemsTable = buildReqItemsTable(items);
    const createdBy = String(header.createdBy || header.userName || '').trim();
    const solicitedBy = String(header.solicitedBy || header.userName || '').trim();
    const headerInfo = `
      <div style="margin-bottom:12px;font-size:12px;color:#555;">
        <strong>Req No:</strong> ${orderId}<br>
        ${createdBy ? `<strong>Created By:</strong> ${createdBy}<br>` : ''}
        ${solicitedBy ? `<strong>Solicitated By:</strong> ${solicitedBy}<br>` : ''}
      </div>`;
    const subject = `REQ ${orderId} - Requirement Updated`;

    // Company logo at bottom with signature (from config table)
    const logoRow = await queryOne(db, "SELECT value FROM config WHERE key = 'company_logo' LIMIT 1");
    const logoUrl = logoRow ? String(logoRow.value || '').trim() : '';
    const logoBottomHtml = logoUrl ? `<div style="margin-top:16px;text-align:center;"><img src="${logoUrl}" style="max-height:50px;max-width:160px;" alt="Company Logo"></div>` : '';

    const emailContent = `
      <div style="font-family:Arial,sans-serif;line-height:1.6;">
        ${headerInfo}
        ${userBody ? `<div style="margin-bottom:12px;">${userBody}</div>` : ''}
        <h3 style="font-size:14px;margin:0 0 8px 0;">Items</h3>
        ${itemsTable || '<p style="font-size:12px;color:#666;">No items.</p>'}
        ${logoBottomHtml}
      </div>`;

    let emailResult = { emailSent: false, emailError: 'No recipients configured' };
    if (toEmails.length > 0) {
      try {
        const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            message: {
              subject,
              body: { contentType: 'HTML', content: emailContent || 'Material Requirement Created' },
              toRecipients: toEmails,
              ccRecipients: ccEmails
            },
            saveToSentItems: true
          })
        });
        if (!response.ok) {
          const detail = await response.text();
          emailResult = { emailSent: false, emailError: `Graph send failed (${response.status}): ${detail.slice(0, 300)}` };
        } else {
          emailResult = { emailSent: true, emailService: 'Microsoft Graph' };
        }
      } catch (err) {
        emailResult = { emailSent: false, emailError: err.message };
      }
    }

    return {
      success: true,
      emailSent: emailResult.emailSent,
      emailError: emailResult.emailError,
      emailService: emailResult.emailService,
      emailCc: ccEmails.map(r => r.emailAddress.address).join(', ')
    };
  },

  // CÃ³digo.js.sendFinalRFQ â€” send final RFQ/quote email with item table via Microsoft Graph,
  // save quote + quote_items into the database, and update requisition status.
  sendFinalRFQ: async (db, args, authenticatedUser, r2, appLocals) => {
    const details = args[0] || {};
    const orderId = String(details.orderId || details.refId || 'PENDING');
    const items = Array.isArray(details.items) ? details.items : (Array.isArray(details.deficitItems) ? details.deficitItems : []);
    const toEmailsRaw = String(details.to || details.emails || '').trim();
    const ccEmailsRaw = String(details.cc || details.initialRecipientEmails || '').trim();
    const subject = String(details.subject || `REQ ${orderId} - Quote / RFQ`);
    const userBody = String(details.body || details.message || '');
    const createdBy = String(details.createdBy || details.userName || (authenticatedUser && authenticatedUser.name) || '').trim();
    const solicitedBy = String(details.solicitedBy || details.userName || (authenticatedUser && authenticatedUser.name) || '').trim();
    const mode = String(details.mode || 'EMAIL_AND_PDF');

    // 1. Send Email (if mode is EMAIL_AND_PDF and recipients are provided)
    let emailSent = false;
    let emailService = 'Saved without email';
    let emailError = null;

    if (mode !== 'PDF_ONLY' && toEmailsRaw) {
      const sender = String(authenticatedUser && authenticatedUser.email || '').trim().toLowerCase();
      if (sender && /@recondrilling\.com$/i.test(sender)) {
        const token = await getGraphAccessToken();
        if (token) {
          const recipients = (value) => String(value || '')
            .split(/[;, \n]+/)
            .map((email) => email.trim())
            .filter(Boolean)
            .map((address) => ({ emailAddress: { address } }));

          const toRecipients = recipients(toEmailsRaw);
          const ccRecipients = recipients(ccEmailsRaw);

          if (toRecipients.length > 0) {
            const itemsTable = buildReqItemsTable(items, { supplierFacing: true });
            const headerInfo = `
              <div style="margin-bottom:12px;font-size:12px;color:#555;">
                <strong>Req No:</strong> ${orderId}<br>
                ${createdBy ? `<strong>Created By:</strong> ${createdBy}<br>` : ''}
                ${solicitedBy ? `<strong>Solicitated By:</strong> ${solicitedBy}<br>` : ''}
              </div>`;

            const signatureHtml = details.signature ? `<div style="margin-top:16px;font-size:11px;color:#555;">${details.signature}</div>` : '';

            const logoRow = await queryOne(db, "SELECT value FROM config WHERE key = 'company_logo' LIMIT 1");
            const logoUrl = logoRow ? String(logoRow.value || '').trim() : '';
            const logoBottomHtml = logoUrl ? `<div style="margin-top:16px;text-align:center;"><img src="${logoUrl}" style="max-height:50px;max-width:160px;" alt="Company Logo"></div>` : '';

            const emailContent = `
              <div style="font-family:Arial,sans-serif;line-height:1.6;">
                ${headerInfo}
                ${userBody ? `<div style="margin-bottom:12px;">${userBody}</div>` : ''}
                <h3 style="font-size:14px;margin:0 0 8px 0;">Items</h3>
                ${itemsTable || '<p style="font-size:12px;color:#666;">No items.</p>'}
                ${signatureHtml}
                ${logoBottomHtml}
              </div>`;

            try {
              const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                  message: {
                    subject,
                    body: { contentType: 'HTML', content: emailContent || 'Quote / RFQ Created' },
                    toRecipients,
                    ccRecipients
                  },
                  saveToSentItems: true
                })
              });
              if (response.ok) {
                emailSent = true;
                emailService = 'Microsoft Graph';
              } else {
                const detail = await response.text();
                emailError = `Graph send failed (${response.status}): ${detail.slice(0, 300)}`;
              }
            } catch (err) {
              emailError = err.message;
            }
          }
        }
      }
    }

    // 2. Persist Quote in DB (quotes and quote_items)
    const quoteId = 'quo-' + uuidv4();
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const timestampStr = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const quoteNo = details.quoteId || `RFQ-${orderId}-${timestampStr}-${uuidv4().slice(0, 8)}`;
    const displayDate = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}`;

    // Lookup requisition by requisition_no
    const reqRow = await queryOne(db, 'SELECT id, requisition_no, site, emails FROM requisitions WHERE requisition_no = ? OR id = ? LIMIT 1', [orderId, orderId]);
    const requisitionId = reqRow ? reqRow.id : null;

    // Lookup supplier
    const supplierName = String(details.supplier || '').trim();
    const supplierRow = supplierName ? await queryOne(db, 'SELECT id, name FROM suppliers WHERE lower(name) = lower(?) LIMIT 1', [supplierName]) : null;

    const emailsToSave = parseEmails([
      ccEmailsRaw,
      reqRow ? reqRow.emails : '',
    ].filter(Boolean).join(',')).join(', ');

    await exec(db, `
      INSERT INTO quotes (
        id, quote_no, requisition_id, supplier_id, ref_id, supplier, site, category,
        comprador, created_by, notes, comments, status, currency, subtotal, discount, freight, iva, total,
        pdf_url, emails, quoted_doc_url, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'CLP', 0, 0, 0, 0, 0, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `, [
      quoteId,
      quoteNo,
      requisitionId,
      supplierRow ? supplierRow.id : null,
      orderId,
      supplierName || 'N/A',
      details.site || (reqRow ? reqRow.site : ''),
      details.category || 'General',
      details.userName || (authenticatedUser && authenticatedUser.name) || '',
      authenticatedUser ? (authenticatedUser.user_id || authenticatedUser.id || authenticatedUser.email) : null,
      userBody,
      details.comments || userBody,
      details.pdfUrl || details.attachmentUrl || '',
      emailsToSave,
      details.attachmentUrl || '',
      displayDate
    ]);

    // Insert line items into quote_items
    for (const item of items) {
      const geo = String(item.geo || '').trim();
      const product = geo ? await queryOne(db, 'SELECT id, geo, pn, description, description_es FROM products WHERE geo = ? LIMIT 1', [geo]) : null;
      const qty = Number(item.qty || item.cant || 0);

      await exec(db, `
        INSERT INTO quote_items (
          quote_id, product_id, geo, pn, description_es, description_en, quantity,
          unit_price, total_price, supplier, category, sub_category, status, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 'Pending', ?)
      `, [
        quoteId,
        product ? product.id : null,
        geo,
        item.pn || item.p || (product ? product.pn : ''),
        item.es || (product ? product.description_es : (item.desc || item.req_desc || '')),
        item.en || (product ? product.description : ''),
        qty,
        supplierName || 'N/A',
        item.category || details.category || 'General',
        item.subCategory || item.sub_category || '',
        displayDate
      ]);
    }

    // 3. Update requisition & requisition_items status
    if (requisitionId) {
      const currentReq = await queryOne(db, 'SELECT status FROM requisitions WHERE id = ?', [requisitionId]);
      const curStatus = String(currentReq && currentReq.status || '');
      let newReqStatus;
      if (curStatus.toLowerCase().startsWith('quoted')) {
        newReqStatus = `${curStatus}, ${quoteNo}`;
      } else {
        newReqStatus = `Quoted | ${quoteNo}`;
      }
      await exec(db, `UPDATE requisitions SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [newReqStatus, requisitionId]);

      for (const item of items) {
        if (item.geo) {
          if (item.supplierNotes !== undefined) {
            await exec(db, `UPDATE requisition_items SET status = 'Quoted', supplier_notes = ? WHERE requisition_id = ? AND geo = ?`, [String(item.supplierNotes == null ? '' : item.supplierNotes).trim(), requisitionId, item.geo]);
          } else {
            await exec(db, `UPDATE requisition_items SET status = 'Quoted' WHERE requisition_id = ? AND geo = ?`, [requisitionId, item.geo]);
          }
        }
      }
    }

    try {
      const actorUserId = authenticatedUser && (authenticatedUser.userId || authenticatedUser.user_id);
      await notifyQuoteEvent(db, appLocals, {
        id: quoteId,
        quote_no: quoteNo,
        emails: emailsToSave,
        created_by: actorUserId || '',
      }, 'created', actorUserId);
      if (emailSent) {
        await notifyQuoteEvent(db, appLocals, {
          id: quoteId,
          quote_no: quoteNo,
          emails: emailsToSave,
          created_by: actorUserId || '',
        }, 'sent', actorUserId);
      }
      const relatedEmailList = parseEmails(emailsToSave);
      if (relatedEmailList.length > 0) {
        await autoSubscribeEmails(db, relatedEmailList, 'quote', quoteId);
      }
    } catch (nErr) {
      console.error('Quote notification error:', nErr.message);
    }

    return {
      success: true,
      emailSent,
      emailService,
      quoteId: quoteNo,
      quoteDbId: quoteId,
      pdfUrl: details.pdfUrl || '',
      message: emailSent ? 'Quote email sent and saved.' : 'Quote saved successfully.'
    };
  },

  // EditPinGS.updateUserPin â€” hash and store a user PIN.
  updateUserPin: async (db, args) => {
    const [email, pin] = args;
    const pinHash = bcrypt.hashSync(pin, 10);
    await exec(db, `UPDATE users SET pin_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE email = ?`, [pinHash, email]);
    return { success: true };
  },

  // QuoteMgmtGS.markQuoteDeleted â€” mark a quote deleted.
  // QuoteMgmtGS.markQuoteDeleted â€” mark a quote deleted (all items and quote row).
  markQuoteDeleted: async (db, args, authenticatedUser, r2, appLocals) => {
    // Supports both signatures:
    // 1) (orderId, supplier, category, quoteId)
    // 2) (quoteId)
    const [a1, a2, a3, a4] = args;
    let targetQuoteIds = [];

    if (a2 !== undefined) {
      const orderId = String(a1 || '').trim();
      const supplier = String(a2 || '').trim();
      const category = String(a3 || '').trim();
      const directQuoteId = String(a4 || '').trim();

      let whereParts = [];
      let params = [];
      if (orderId) {
        whereParts.push(`(LOWER(TRIM(COALESCE(q.ref_id, r.requisition_no, ''))) = LOWER(TRIM(?)) OR LOWER(TRIM(q.quote_no)) = LOWER(TRIM(?)))`);
        params.push(orderId, orderId);
      }
      if (supplier) {
        whereParts.push(`LOWER(TRIM(COALESCE(q.supplier, s.name, ''))) = LOWER(TRIM(?))`);
        params.push(supplier);
      }
      if (category && category.toLowerCase() !== 'all') {
        whereParts.push(`LOWER(TRIM(COALESCE(q.category, ''))) = LOWER(TRIM(?))`);
        params.push(category);
      }
      if (directQuoteId) {
        whereParts.push(`(q.id = ? OR q.quote_no = ?)`);
        params.push(directQuoteId, directQuoteId);
      }

      if (whereParts.length > 0) {
        const rows = await queryAll(db, `
          SELECT q.id FROM quotes q
          LEFT JOIN requisitions r ON r.id = q.requisition_id
          LEFT JOIN suppliers s ON s.id = q.supplier_id
          WHERE ${whereParts.join(' AND ')}
        `, params);
        targetQuoteIds = (rows || []).map(r => r.id);
      }
    } else if (a1) {
      const quoteId = String(a1).trim();
      const rows = await queryAll(db, `SELECT id FROM quotes WHERE id = ? OR quote_no = ?`, [quoteId, quoteId]);
      targetQuoteIds = (rows || []).map(r => r.id);
      if (!targetQuoteIds.length) targetQuoteIds = [quoteId];
    }

    for (const qid of targetQuoteIds) {
      const quote = await queryOne(db, `
        SELECT q.id, q.quote_no, q.emails, r.emails AS requisition_emails
        FROM quotes q
        LEFT JOIN requisitions r ON r.id = q.requisition_id
        WHERE q.id = ?
      `, [qid]);
      await exec(db, `UPDATE quotes SET status = 'Deleted', updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [qid]);
      await exec(db, `UPDATE quote_items SET status = 'Deleted' WHERE quote_id = ?`, [qid]);
      if (quote) {
        try {
          const actorUserId = authenticatedUser && (authenticatedUser.userId || authenticatedUser.user_id);
          quote.emails = parseEmails([
            quote.emails,
            quote.requisition_emails,
          ].filter(Boolean).join(',')).join(', ');
          await notifyQuoteEvent(db, appLocals, quote, 'deleted', actorUserId);
        } catch (nErr) {
          console.error('Quote delete notification error:', nErr.message);
        }
      }
    }
    return { success: true, count: targetQuoteIds.length };
  },

  // CreateReqGS.processMassOrders â€” create ISSUE movements for pending requisition items.
  processMassOrders: async (db, args, authenticatedUser, r2, appLocals) => {
    if (Array.isArray(args[0])) {
      const shipments = args[0];
      const results = [];

      for (const shipment of shipments) {
        const category = String(shipment.category || 'General').trim() || 'General';
        const items = Array.isArray(shipment.items) ? shipment.items : [];
        if (!items.length) {
          results.push({
            category,
            saved: false,
            orderId: '',
            savedItemsCount: 0,
            skippedItems: [],
            pdfUrl: '',
            emailSent: false,
            emailError: 'No items in category.',
            error: 'No items in category.'
          });
          continue;
        }

        let requisitionId = null;
        let savedItemsCount = 0;
        const skippedItems = [];
        try {
          const relatedEmails = Object.prototype.hasOwnProperty.call(shipment, 'emails')
            ? shipment.emails
            : (shipment.to || '');
          const site = String(shipment.site || '').trim();
          const siteRow = site
            ? await queryOne(db, `
                SELECT id, name, site_id, code, suffix
                FROM sites
                WHERE lower(trim(name)) = lower(trim(?))
                   OR lower(trim(site_id)) = lower(trim(?))
                   OR lower(trim(code)) = lower(trim(?))
                   OR lower(trim(suffix)) = lower(trim(?))
                ORDER BY active DESC, id ASC
                LIMIT 1
              `, [site, site, site, site])
            : null;
          requisitionId = uuidv4();
          const requisitionNo = await nextRequisitionNumber(
            db,
            resolveSiteSuffix(siteRow),
            category
          );

          await exec(db, `
            INSERT INTO requisitions (
              id, requisition_no, site_id, site, requested_by, notes, status, category,
              sub_area, sub_area_no, emails
            )
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
          `, [
            requisitionId,
            requisitionNo,
            siteRow ? siteRow.id : null,
            siteRow ? siteRow.name : site,
            shipment.userName || shipment.currentUserEmail || '',
            shipment.body || '',
            category,
            shipment.subArea || '',
            shipment.subAreaNumber || shipment.subAreaNo || '',
            relatedEmails || ''
          ]);

          for (const item of items) {
            const product = await queryOne(db, 'SELECT id, geo, pn, description, description_es FROM products WHERE geo = ? LIMIT 1', [item.geo]);
            if (!product) {
              skippedItems.push(item.geo || item.pn || 'unknown');
              continue;
            }

            await exec(db, `
              INSERT INTO requisition_items (
                requisition_id, product_id, quantity_requested, notes,
                geo, pn, description_es, item_notes, supplier_notes, images, status
              )
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
            `, [
              requisitionId,
              product.id,
              Number(item.qty) || 0,
              item.itemNotes || '',
              product.geo,
              item.pn || product.pn || '',
              item.es || product.description_es || '',
              item.itemNotes || '',
              item.supplierNotes || '',
              Array.isArray(item.images) ? JSON.stringify(item.images) : (item.images || '')
            ]);
            savedItemsCount++;
          }

          // Do not leave an empty requisition header if no items could be matched/inserted.
          if (savedItemsCount === 0) {
            await exec(db, 'DELETE FROM requisitions WHERE id = ?', [requisitionId]);
            requisitionId = null;
            const errMsg = `No valid catalog products found for category ${category}` +
              (skippedItems.length ? ` (missing GEO: ${skippedItems.join(', ')})` : '');
            console.error('[processMassOrders] Empty items:', { category, site, itemCount: items.length, skippedItems });
            results.push({
              category,
              saved: false,
              orderId: '',
              savedItemsCount: 0,
              skippedItems,
              pdfUrl: '',
              emailSent: false,
              emailError: errMsg,
              error: errMsg
            });
            continue;
          }

          if (skippedItems.length) {
            console.warn('[processMassOrders] Some items skipped:', { category, requisitionNo, skippedItems });
          }

          // --- Notifications: create + auto-subscribe related emails ---
          try {
            const reqRecord = {
              id: requisitionId,
              requisition_no: requisitionNo,
              emails: relatedEmails,
              created_by: shipment.userName || shipment.currentUserEmail || '',
            };
            const actorUserId = authenticatedUser && (authenticatedUser.userId || authenticatedUser.user_id);
            await notifyRequisitionEvent(db, appLocals, reqRecord, 'created', actorUserId || '');
            const emailsArray = parseEmails(relatedEmails);
            if (emailsArray.length > 0) {
              await autoSubscribeEmails(db, emailsArray, 'requisition', requisitionId);
            }
          } catch (nErr) {
            console.error('Requisition notification error:', nErr.message);
          }

          // Gate email sending on the DB feature flag (parity with GAS config sheet).
          // Defaults to disabled when the row is missing.
          const reqEmailRow = await queryOne(db, "SELECT value FROM config WHERE key = 'reqEmailEnabled' LIMIT 1");
          const isReqEmailEnabled = reqEmailRow ? String(reqEmailRow.value).toLowerCase() === 'true' : false;

          let emailResult;
          if (!isReqEmailEnabled) {
            emailResult = { emailSent: false, emailError: 'Requisition email delivery is not enabled.' };
          } else {
            try {
              emailResult = await sendRequirementEmail(db, shipment, requisitionNo, authenticatedUser);
            } catch (error) {
              emailResult = { emailSent: false, emailError: error.message };
            }
          }
          results.push({
            category,
            saved: true,
            orderId: requisitionNo,
            savedItemsCount,
            skippedItems,
            pdfUrl: '',
            ...emailResult
          });
        } catch (shipErr) {
          console.error('[processMassOrders] Category failed:', {
            category,
            site: shipment.site,
            itemCount: items.length,
            error: shipErr && shipErr.message ? shipErr.message : String(shipErr)
          });
          if (requisitionId && savedItemsCount === 0) {
            try { await exec(db, 'DELETE FROM requisitions WHERE id = ?', [requisitionId]); } catch (_) {}
          }
          const errMsg = (shipErr && shipErr.message) ? shipErr.message : String(shipErr);
          results.push({
            category,
            saved: false,
            orderId: '',
            savedItemsCount,
            skippedItems,
            pdfUrl: '',
            emailSent: false,
            emailError: errMsg,
            error: errMsg
          });
        }
      }

      const savedCategories = results.filter((r) => r.saved).map((r) => r.category);
      const failedCategories = results.filter((r) => !r.saved).map((r) => r.category);
      const allSaved = failedCategories.length === 0;

      return {
        success: allSaved,
        allSaved,
        savedCategories,
        failedCategories,
        data: results,
        emailConfigured: results.some((result) => result.emailSent === true),
        message: allSaved
          ? 'Requirements saved.'
          : (savedCategories.length
              ? `Saved: ${savedCategories.join(', ')}. Failed: ${failedCategories.join(', ')}.`
              : `Failed to save requirement(s): ${failedCategories.join(', ')}.`)
      };
    }

    const orderIds = args[0] || [];
    let processed = 0;
    for (const oid of orderIds) {
      const items = await queryAll(db, `SELECT ri.id, ri.product_id, ri.quantity_requested, p.geo FROM requisition_items ri JOIN products p ON p.id = ri.product_id WHERE ri.requisition_id = ? AND ri.status = 'pending'`, [oid]);
      for (const it of items) {
        await exec(db, `INSERT INTO inventory_movements (movement_id, type, movement_timestamp, item_id, geo, quantity, qty, requisition_id, performed_by) VALUES (?, 'ISSUE', CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?)`, [uuidv4(), it.product_id, it.geo, it.quantity_requested, it.quantity_requested, oid, 'system']);
        await exec(db, `UPDATE requisition_items SET status = 'issued' WHERE id = ?`, [it.id]);
        processed++;
      }
    }
    return { success: true, processed };
  },

  // Background jobs (replaces CacheService / script properties).
  // BackgroundJobsGS.bgEnqueueJob(type, refId, title, userEmail)
  bgEnqueueJob: async (db, args) => {
    const [type, refId, title, userEmail] = args;
    const prefix = type === 'QUOTE' ? 'Q-' : 'REQ-';
    const jobId = prefix
      + String(refId || 'x').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)
      + '-' + Date.now().toString(36)
      + '-' + Math.floor(Math.random() * 1296).toString(36);

    await exec(db, `
      INSERT INTO background_jobs (job_id, job_type, ref_id, title, status, progress, step, created_by)
      VALUES (?, ?, ?, ?, 'RUNNING', 5, ?, ?)
    `, [jobId, type || 'REQ', String(refId || ''), String(title || (type + ' ' + refId)),
      'Sheet saved - finishing in background...', String(userEmail || '')]);

    return { jobId, job: { jobId, type, refId: String(refId || ''), title: String(title || ''), status: 'RUNNING', progress: 5, step: 'Sheet saved - finishing in background...', createdBy: String(userEmail || ''), pdfUrl: '', emailSent: null, error: '' } };
  },

  // BackgroundJobsGS.bgFinishJob(jobId, success, extra)
  bgFinishJob: async (db, args) => {
    const [jobId, success, extra] = args;
    const e = extra || {};
    const status = success ? 'DONE' : 'ERROR';
    const progress = success ? 100 : 50;
    const step = e.step || (success ? 'Done' : 'Failed');

    await exec(db, `
      UPDATE background_jobs
      SET status = ?, progress = ?, step = ?, pdf_url = COALESCE(?, pdf_url),
          email_sent = COALESCE(?, email_sent), error_message = COALESCE(?, error_message),
          updated_at = CURRENT_TIMESTAMP
      WHERE job_id = ?
    `, [status, progress, step,
      e.pdfUrl === undefined ? null : e.pdfUrl,
      e.emailSent === undefined ? null : (e.emailSent ? 1 : 0),
      e.error === undefined ? null : String(e.error || ''),
      String(jobId || '')]);

    return { jobId, status, progress, step };
  },

  // BackgroundJobsGS.bgGetJobs(jobIds) â€” poll endpoint for the bubble.
  bgGetJobs: async (db, args) => {
    const jobIds = Array.isArray(args[0]) ? args[0] : [];
    if (!jobIds.length) return [];
    const placeholders = jobIds.map(() => '?').join(',');
    const rows = await queryAll(db, `
      SELECT job_id, job_type, ref_id, title, status, progress, step, pdf_url,
             email_sent, error_message, created_by, created_at, updated_at
      FROM background_jobs
      WHERE job_id IN (${placeholders})
    `, jobIds);

    const byId = {};
    (rows || []).forEach((r) => { byId[r.job_id] = r; });

    return jobIds.map((id) => {
      const r = byId[id];
      if (!r) return { jobId: id, status: 'UNKNOWN', progress: 0, step: 'Expired or unknown job' };
      return {
        jobId: r.job_id,
        type: r.job_type || '',
        refId: r.ref_id || '',
        title: r.title || '',
        status: r.status || 'RUNNING',
        progress: Number(r.progress) || 0,
        step: r.step || '',
        pdfUrl: r.pdf_url || '',
        emailSent: r.email_sent === null ? null : !!Number(r.email_sent),
        error: r.error_message || '',
        createdBy: r.created_by || '',
        createdAt: r.created_at || '',
        updatedAt: r.updated_at || ''
      };
    });
  },

  // InvMovGS.bulkIssueItems(payload) â€” issue items to a person.
  // GAS payload: {items:[{geo, qty}], person, sector, maquina, generador,
  //               vehiculo, comments, condition, userSite, isHSE, hseItems}
  // Negative qty lines are returns (credited back to stock).
  bulkIssueItems: async (db, args) => {
    const payload = args[0] || {};
    const items = payload.items || [];
    const condition = payload.condition || 'Consumable';
    const movementId = 'MOV-' + Date.now();
    const site = payload.userSite || '';
    const ts = new Date().toISOString();

    let issued = 0;
    let returned = 0;
    let itemIdx = 0;

    for (const it of items) {
      const qty = Number(it.qty) || 0;
      if (!it.geo || qty === 0) continue;
      itemIdx++;
      const rowMovementId = items.length > 1 ? `${movementId}-${itemIdx}` : movementId;

      if (qty > 0) {
        issued++;
        await exec(db, `
          INSERT INTO inventory_movements
            (movement_id, type, movement_timestamp, geo, quantity, qty, person, sector,
             maquina, generador, vehiculo, condition, comments, site, performed_by)
          VALUES (?, 'ISSUE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [rowMovementId, ts, it.geo, qty, qty, payload.person || '', payload.sector || '',
          payload.maquina || '', payload.generador || '', payload.vehiculo || '',
          condition, payload.comments || '', site, payload.person || 'System']);

        // Item status -> IN_USE
        await exec(db, `UPDATE item_status SET status = 'IN_USE', person = ?, sector = ?, condition = ? WHERE geo = ?`,
          [payload.person || '', payload.sector || '', condition, it.geo]);

        // Decrement stock & record stock_ledger entry
        const issueProd = await resolveProduct(db, it.geo);
        if (issueProd) {
          await adjustStock(db, {
            itemId: issueProd.id,
            product: issueProd,
            locationId: site,
            locationType: 'Site',
            delta: -qty,
            userName: payload.person || 'System',
            txType: 'ISSUE',
            referenceId: rowMovementId,
            referenceType: 'inventory_movement',
            comments: payload.comments || `Issue to ${payload.person || ''}`,
            createdAt: ts
          });
        }
      } else {
        // Negative qty = return: credit the item back to stock.
        const returnQty = Math.abs(qty);
        returned++;
        await exec(db, `
          INSERT INTO inventory_movements
            (movement_id, type, movement_timestamp, geo, quantity, qty, person, sector,
             maquina, generador, vehiculo, condition, comments, site, performed_by)
          VALUES (?, 'RETURN', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Good', ?, ?, ?)
        `, [rowMovementId, ts, it.geo, returnQty, returnQty, payload.person || '',
          payload.sector || '', payload.maquina || '', payload.generador || '',
          payload.vehiculo || '', '[Exchange/Return via Issue] ' + (payload.comments || ''),
          site, payload.person || 'System']);

        await exec(db, `UPDATE item_status SET status = 'IN_STORE', person = '', sector = 'STORE', condition = 'Good' WHERE geo = ?`, [it.geo]);

        const retProd = await resolveProduct(db, it.geo);
        if (retProd) {
          await adjustStock(db, {
            itemId: retProd.id,
            product: retProd,
            locationId: site,
            locationType: 'Site',
            delta: returnQty,
            userName: payload.person || 'System',
            txType: 'RETURN',
            referenceId: rowMovementId,
            referenceType: 'inventory_movement',
            comments: '[Exchange/Return via Issue] ' + (payload.comments || ''),
            createdAt: ts
          });
        }
      }
    }

    // HSE signature queue (PDF generation is handled by the background job).
    if (payload.isHSE && Array.isArray(payload.hseItems) && payload.hseItems.length > 0) {
      await exec(db, `
        INSERT INTO hse_signatures
          (movement_id, worker_id, worker_name, fingerprint_base64, match_score, match_timestamp, items_count, items_json, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')
      `, [
        movementId,
        payload.personId || 'N/A',
        payload.person || 'UNKNOWN',
        payload.fingerprintBase64 || '',
        payload.matchScore || 0,
        ts,
        payload.hseItems.length,
        JSON.stringify(payload.hseItems)
      ]);
    }

    return {
      success: true,
      message: issued > 0
        ? ('Bulk issue completed' + (returned > 0 ? ` (${returned} item(s) added back)` : ''))
        : `Return via issue completed (${returned} item(s) added back)`,
      movementId
    };
  },

  // InvMovGS.bulkReturnItems(payload) â€” return items to stock.
  bulkReturnItems: async (db, args) => {
    const payload = args[0] || {};
    const items = payload.items || [];
    const movementId = 'MOV-' + Date.now();
    const site = payload.userSite || '';
    const ts = new Date().toISOString();

    let itemIdx = 0;
    for (const it of items) {
      const qty = Math.abs(Number(it.qty) || 0);
      if (!it.geo || qty === 0) continue;
      itemIdx++;
      const rowMovementId = items.length > 1 ? `${movementId}-${itemIdx}` : movementId;

      await exec(db, `
        INSERT INTO inventory_movements
          (movement_id, type, movement_timestamp, geo, quantity, qty, person, sector,
           maquina, generador, vehiculo, condition, comments, site, performed_by)
        VALUES (?, 'RETURN', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Good', ?, ?, ?)
      `, [rowMovementId, ts, it.geo, qty, qty, payload.person || '', payload.sector || '',
        payload.maquina || '', payload.generador || '', payload.vehiculo || '',
        payload.comments || '', site, payload.person || 'System']);

      await exec(db, `UPDATE item_status SET status = 'IN_STORE', person = '', sector = 'STORE', condition = 'Good' WHERE geo = ?`, [it.geo]);

      // Increment stock & record stock_ledger entry
      const retProd = await resolveProduct(db, it.geo);
      if (retProd) {
        await adjustStock(db, {
          itemId: retProd.id,
          product: retProd,
          locationId: site,
          locationType: 'Site',
          delta: qty,
          userName: payload.person || 'System',
          txType: 'RETURN',
          referenceId: rowMovementId,
          referenceType: 'inventory_movement',
          comments: payload.comments || `Return from ${payload.person || ''}`,
          createdAt: ts
        });
      }
    }

    return { success: true, message: 'Bulk return completed', movementId };
  },

  // InvMovGS.bulkSavePeople(payloadArray, mode) â€” bulk import of people.
  // mode: 'append' (default) or 'upsert' (match on RUT).
  bulkSavePeople: async (db, args) => {
    const people = args[0] || [];
    const mode = args[1] || 'append';
    if (!Array.isArray(people) || people.length === 0) {
      return { success: false, message: 'No person entries found.' };
    }

    let created = 0;
    let updated = 0;
    const summary = [];

    for (const p of people) {
      const active = p.active === true || p.active === 1 || p.active === 'TRUE' ? 1 : 0;
      const rut = String(p.rut || '').trim();
      let targetId = p.id ? String(p.id) : null;

      // In upsert mode an existing RUT wins over a new row.
      if (mode === 'upsert' && rut) {
        const match = await queryOne(db, `SELECT id FROM people WHERE rut = ? LIMIT 1`, [rut]);
        if (match) targetId = match.id;
      } else if (rut) {
        const match = await queryOne(db, `SELECT id FROM people WHERE rut = ? LIMIT 1`, [rut]);
        if (match && !targetId) targetId = match.id;
      }

      if (targetId) {
        const r = await exec(db, `
          UPDATE people SET name = ?, department = ?, active = ?, sector = ?,
                            notes = ?, biometric_template = ?, email = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `, [p.name || '', p.department || '', active, p.sector || '', p.notes || '',
        p.biometricTemplate || '', p.email || '', targetId]);
        if ((r && r.meta && r.meta.changes) > 0) {
          updated++;
          summary.push(`âœ“ ${p.name || rut} updated`);
        }
      } else {
        const id = 'RD-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
        await exec(db, `
          INSERT INTO people (id, name, department, active, sector, notes, rut, biometric_template, email)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [id, p.name || '', p.department || '', active, p.sector || '', p.notes || '',
          rut, p.biometricTemplate || '', p.email || '']);
        created++;
        summary.push(`âœ“ ${p.name || rut} created`);
      }
    }

    return {
      success: true,
      message: `${created} created, ${updated} updated`,
      created,
      updated,
      details: summary
    };
  },

  // Delete draft requisitions (permission & site-scope enforced).
  deleteDraftRows: async (db, args, user) => {
    const access = await resolveReqCreateAccess_(db, user);
    if (!access.canEdit) {
      return { success: false, message: 'Permission denied: you do not have permission to delete drafts.' };
    }
    const raw = args[0];
    const ids = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    let count = 0;
    for (const id of ids) {
      const draft = await queryOne(db, `
        SELECT r.id, r.site, s.name AS site_name, s.site_id AS site_code_id, s.code AS site_code
        FROM requisitions r
        LEFT JOIN sites s ON s.id = r.site_id
        WHERE (r.id = ? OR r.requisition_no = ?)
          AND (r.status = 'draft' OR r.requisition_no LIKE 'DRAFT-%')
      `, [id, id]);
      if (draft) {
        if (!access.allSites && !siteMatchesUser_(access.userSite, [draft.site, draft.site_name, draft.site_code_id, draft.site_code])) {
          return { success: false, message: 'Permission denied: you can only delete drafts for your assigned site.' };
        }
        await exec(db, `DELETE FROM requisition_items WHERE requisition_id = ?`, [draft.id]);
        await exec(db, `DELETE FROM requisitions WHERE id = ?`, [draft.id]);
        count++;
      }
    }
    return { success: true, count };
  },

  // Get draft requisitions in the shape CreateReqJS expects (permission & site-scope enforced).
  getDrafts: async (db, args, user) => {
    const access = await resolveReqCreateAccess_(db, user);
    if (!access.canView) {
      return [];
    }
    if (!access.allSites && !access.userSite) {
      return [];
    }

    const siteWhere = !access.allSites
      ? `AND (
           LOWER(TRIM(COALESCE(r.site, ''))) = LOWER(TRIM(?))
           OR LOWER(TRIM(COALESCE(s.name, ''))) = LOWER(TRIM(?))
           OR LOWER(TRIM(COALESCE(s.site_id, ''))) = LOWER(TRIM(?))
           OR LOWER(TRIM(COALESCE(s.code, ''))) = LOWER(TRIM(?))
         )`
      : '';
    const params = !access.allSites
      ? [access.userSite, access.userSite, access.userSite, access.userSite]
      : [];

    const rows = await queryAll(db, `
      SELECT r.id AS draft_id, r.requisition_no, r.site, r.requested_by,
             r.notes, r.created_at, r.updated_at, r.category, r.sub_area, r.sub_area_no,
             r.emails, s.name AS site_name,
             ri.id AS item_id, ri.quantity_requested AS item_qty,
             ri.original_quantity, ri.item_notes, ri.supplier_notes,
             ri.images, ri.geo, ri.pn, ri.description_es AS item_desc_es,
             p.name AS product_name, p.description AS product_desc
      FROM requisitions r
      LEFT JOIN sites s ON s.id = r.site_id
      LEFT JOIN requisition_items ri ON ri.requisition_id = r.id
      LEFT JOIN products p ON p.id = ri.product_id
      WHERE (r.status = 'draft' OR r.requisition_no LIKE 'DRAFT-%')
      ${siteWhere}
      ORDER BY COALESCE(NULLIF(r.updated_at, ''), r.created_at) DESC, r.created_at DESC, ri.id ASC
    `, params);

    const draftsById = new Map();
    for (const row of rows) {
      let draft = draftsById.get(row.draft_id);
      if (!draft) {
        const latestAt = row.updated_at || row.created_at;
        const latestDate = latestAt ? new Date(latestAt) : null;
        draft = {
          draftId: row.requisition_no || row.draft_id,
          id: row.draft_id,
          fecha: latestDate && Number.isFinite(latestDate.getTime()) ? latestDate.toISOString() : '',
          site: row.site || row.site_name || '',
          user: row.requested_by || '',
          category: row.category || 'General',
          subArea: row.sub_area || '',
          subAreaNo: row.sub_area_no || '',
          emails: row.emails || '',
          notes: row.notes || '',
          items: []
        };
        draftsById.set(row.draft_id, draft);
      }

      if (row.item_id !== null && row.item_id !== undefined) {
        let images = row.images;
        if (typeof images === 'string' && images.startsWith('[')) {
          try { images = JSON.parse(images); } catch (e) { }
        }
        draft.items.push({
          pn: row.pn || '',
          geo: row.geo || '',
          desc: row.item_desc_es || row.product_desc || row.product_name || '',
          es: row.item_desc_es || row.product_desc || row.product_name || '',
          en: row.product_desc || '',
          qty: Number(row.item_qty) || 0,
          originalQty: Number(row.original_quantity || row.item_qty) || 0,
          itemNotes: row.item_notes || '',
          supplierNotes: row.supplier_notes || '',
          images: images || ''
        });
      }
    }
    return Array.from(draftsById.values()).sort((a, b) => {
      const aTime = Date.parse(a.fecha) || 0;
      const bTime = Date.parse(b.fecha) || 0;
      return bTime - aTime;
    });
  },

  // Import min/max levels from array of rows.
  importMinMaxExcel: async (db, args) => {
    const rows = args[0] || [];
    let count = 0;
    for (const r of rows) {
      await exec(db, `INSERT INTO min_max (site, geo_code, min_qty, max_qty, updated_by) VALUES (?, ?, ?, ?, ?)`, [r.site, r.geo, r.min, r.max, r.updatedBy || 'system']);
      count++;
    }
    return { success: true, count };
  },

  // Org hierarchy from users + sites.
  opSphere_getHierarchy: async (db) => {
    const sites = await queryAll(db, `SELECT id, name, code FROM sites WHERE active = 1 ORDER BY name`);
    const people = await queryAll(db, `SELECT id, email, name, position, site, role, is_active FROM users WHERE is_active = 1 ORDER BY name`);
    return { sites, people };
  },

  // Bulk save assignments as ISSUE movements.
  saveBulkAssignments: async (db, args) => {
    const assignments = args[0] || [];
    let processed = 0;
    for (const a of assignments) {
      await exec(db, `INSERT INTO inventory_movements (movement_id, type, movement_timestamp, item_id, geo, quantity, qty, person, sector, performed_by) VALUES (?, 'ISSUE', CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?)`, [uuidv4(), a.itemId, a.geo, a.qty, a.qty, a.person || '', a.sector || '', a.performedBy || 'system']);
      processed++;
    }
    return { success: true, processed };
  },

  // CreateReqGS.uploadRequirementItemImages - saves uploaded photos to local uploads/images directory
  uploadRequirementItemImages: async (db, args, user, r2) => {
    const payload = args[0] || {};
    if (!payload || !Array.isArray(payload.files) || payload.files.length === 0) {
      return { success: false, error: 'No file content provided.' };
    }

    const siteSanitized = String(payload.site || 'General').replace(/[^a-zA-Z0-9_\-]/g, '_');
    const stamp = Date.now();
    const urls = [];

    for (let i = 0; i < payload.files.length; i++) {
      const f = payload.files[i];
      if (!f || !f.base64) continue;

      let raw = String(f.base64 || '');
      const commaAt = raw.indexOf(',');
      if (raw.indexOf('data:') === 0 && commaAt !== -1) {
        raw = raw.substring(commaAt + 1);
      }
      if (!raw) continue;

      const mime = String(f.mimeType || 'image/jpeg').toLowerCase();
      const ext = mime.indexOf('png') !== -1 ? '.png' : (mime.indexOf('webp') !== -1 ? '.webp' : '.jpg');
      const baseName = String(f.name || 'image').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_\-]/g, '_') || 'image';
      const fileName = `${baseName}_${stamp}_${i + 1}${ext}`;
      const fileId = uuidv4();
      const r2Key = `requirement-images/${siteSanitized}/${fileId}/${fileName}`;
      const buf = Buffer.from(raw, 'base64');

      // Upload to R2
      if (r2) {
        await r2.put(r2Key, buf, {
          httpMetadata: {
            contentType: mime,
            contentDisposition: `inline; filename="${fileName}"`,
          },
        });
      }

      // Store metadata in D1
      try {
        const stmt = await db.prepare(`
          INSERT INTO files (id, original_name, r2_key, content_type, size, category, uploaded_by)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        await stmt.bind(fileId, fileName, r2Key, mime, buf.length, 'requirement-images', user ? user.userId : null).run();
      } catch (e) {
        console.warn('[uploadRequirementItemImages] Failed to store file metadata in D1:', e.message);
      }

      // Return download URL via API
      urls.push(`/api/v1/files/${fileId}/download`);
    }

    if (!urls.length) {
      return { success: false, error: 'No readable image content was provided.' };
    }

    return { success: true, urls };
  },

  // CreateReqGS.saveDraft(shipments) â€” save a draft requisition.
  // Re-saving the same requisition_no updates the existing draft.


  // CreateReqGS.saveDraft(shipments) — save draft requisition(s).
  saveDraft: async (db, args, user) => {
    const access = await resolveReqCreateAccess_(db, user);
    if (!access.canEdit) {
      return { success: false, message: 'Permission denied: you do not have permission to save drafts.' };
    }
    const raw = args[0];
    const shipments = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    if (!shipments.length) return { success: false, message: 'No shipments provided' };

    const timestamp = Date.now();
    const results = [];

    for (let idx = 0; idx < shipments.length; idx++) {
      const shipment = shipments[idx];
      const items = Array.isArray(shipment.items) ? shipment.items : [];
      const draftId = shipment.draftId || shipment.requisition_no || shipment.requisitionNo || `DRAFT-${timestamp}${shipments.length > 1 ? '-' + (idx + 1) : ''}`;

      const site = String(shipment.site || '').trim();
      const siteRow = site
        ? await queryOne(db, 'SELECT id, name, site_id, code FROM sites WHERE lower(name) = lower(?) OR lower(site_id) = lower(?) OR lower(code) = lower(?) LIMIT 1', [site, site, site])
        : null;

      if (!access.allSites && !siteMatchesUser_(access.userSite, [site, siteRow && siteRow.name, siteRow && siteRow.site_id, siteRow && siteRow.code])) {
        return { success: false, message: 'Permission denied: you can only save drafts for your assigned site.' };
      }

      let reqId = shipment.id;
      const existing = await queryOne(db, `
        SELECT r.id, r.site, s.name AS site_name, s.site_id AS site_code_id, s.code AS site_code
        FROM requisitions r
        LEFT JOIN sites s ON s.id = r.site_id
        WHERE r.requisition_no = ? OR r.id = ?
        LIMIT 1
      `, [draftId, reqId || '']);
      if (existing) {
        if (!access.allSites && !siteMatchesUser_(access.userSite, [existing.site, existing.site_name, existing.site_code_id, existing.site_code])) {
          return { success: false, message: 'Permission denied: you can only update drafts for your assigned site.' };
        }
        reqId = existing.id;
        await exec(db, `
          UPDATE requisitions
          SET site_id = ?, site = ?, requested_by = ?, notes = ?, category = ?,
              sub_area = ?, sub_area_no = ?, emails = ?, status = 'draft', updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `, [
          siteRow ? siteRow.id : null,
          siteRow ? siteRow.name : site,
          shipment.userName || shipment.currentUserEmail || '',
          shipment.body || shipment.notes || '',
          shipment.category || 'General',
          shipment.subArea || '',
          shipment.subAreaNumber || shipment.subAreaNo || '',
          shipment.to || shipment.emails || '',
          reqId
        ]);
        await exec(db, 'DELETE FROM requisition_items WHERE requisition_id = ?', [reqId]);
      } else {
        reqId = reqId || uuidv4();
        await exec(db, `
          INSERT INTO requisitions (
            id, requisition_no, site_id, site, requested_by, notes, status, category,
            sub_area, sub_area_no, emails
          )
          VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)
        `, [
          reqId,
          draftId,
          siteRow ? siteRow.id : null,
          siteRow ? siteRow.name : site,
          shipment.userName || shipment.currentUserEmail || '',
          shipment.body || shipment.notes || '',
          shipment.category || 'General',
          shipment.subArea || '',
          shipment.subAreaNumber || shipment.subAreaNo || '',
          shipment.to || shipment.emails || ''
        ]);
      }

      for (const item of items) {
        const product = await queryOne(db, 'SELECT id, geo, pn, description, description_es FROM products WHERE geo = ? LIMIT 1', [item.geo]);
        await exec(db, `
          INSERT INTO requisition_items (
            requisition_id, product_id, quantity_requested, notes,
            geo, pn, description_es, item_notes, supplier_notes, images, status
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')
        `, [
          reqId,
          product ? product.id : null,
          Number(item.qty) || 0,
          item.itemNotes || '',
          item.geo || (product ? product.geo : ''),
          item.pn || (product ? product.pn : ''),
          item.es || (product ? product.description_es : (item.desc || '')),
          item.itemNotes || '',
          item.supplierNotes || '',
          Array.isArray(item.images) ? JSON.stringify(item.images) : (item.images || '')
        ]);
      }

      results.push({ draftId, id: reqId, category: shipment.category || 'General' });
    }

    return { success: true, drafts: results };
  },

  // Import min/max (alias with alternate field names).
  saveMinMaxImport: async (db, args) => {
    const rows = args[0] || [];
    let count = 0;
    for (const r of rows) {
      await exec(db, `INSERT INTO min_max (site, geo_code, min_qty, max_qty, updated_by) VALUES (?, ?, ?, ?, ?)`, [r.site, r.geo_code || r.geo, r.min_qty || r.min, r.max_qty || r.max, r.updated_by || 'system']);
      count++;
    }
    return { success: true, count };
  },

  // Update quote with items (create/update quote_items).
  // Frontend field names: qty, price, es, total, supplierQuoteNo, quotedDocUrl,
  // clearQuotedDoc, status, deleted, approvedQty. Map to DB columns: quantity, unit_price,
  // description_es, total_price, supplier_quote_no, quoted_doc_url, status, approved_qty.
  updateQuoteWithItems: async (db, args, authenticatedUser, r2, appLocals) => {
    const q = args[0] || {};
    const items = q.items || [];
    const jobId = q._jobId || args[1];
    const quoteNote = q.quote_note !== undefined ? String(q.quote_note || '') : null;
    console.log('[updateQuoteWithItems] Received q:', JSON.stringify({
      orderId: q.orderId,
      quoteId: q.quoteId,
      id: q.id,
      quoteNo: q.quoteNo,
      status: q.status,
      quotedDocUrl: q.quotedDocUrl,
      itemsCount: items.length
    }));
    if (items.length > 0) {
      console.log('[updateQuoteWithItems] First item sample:', JSON.stringify({
        quoteId: items[0].quoteId,
        geo: items[0].geo,
        pn: items[0].pn,
        status: items[0].status,
        deleted: items[0].deleted,
        price: items[0].price,
        qty: items[0].qty,
        approvedQty: items[0].approvedQty
      }));
    }

    // Helper to resolve quote uuid from id or quote_no
    const resolvedQuoteIds = new Map();
    async function resolveQuoteUuid(rawId) {
      if (!rawId) return null;
      const key = String(rawId);
      if (!resolvedQuoteIds.has(key)) {
        resolvedQuoteIds.set(key, queryOne(
          db,
          'SELECT id FROM quotes WHERE id = ? OR quote_no = ? LIMIT 1',
          [rawId, rawId]
        ).then((row) => row ? row.id : null));
      }
      return resolvedQuoteIds.get(key);
    }

    let defaultQuoteId = q.quoteId || q.id || null;
    if (!defaultQuoteId && items.length > 0) {
      defaultQuoteId = items[0].quoteId || items[0].quote_id || null;
    }

    let quoteId = await resolveQuoteUuid(defaultQuoteId);
    let quoteCreated = false;
    let quoteEmails = '';
    const quoteNo = q.quoteNo || '';

    // If no quote row found by ID, try looking up by orderId + supplier
    if (!quoteId && (q.orderId || (items[0] && items[0].orderId))) {
      const orderId = q.orderId || (items[0] && items[0].orderId) || '';
      const supplier = q.supplier || (items[0] && items[0].supplier) || '';
      if (orderId && supplier) {
        const existingQuote = await queryOne(db,
          'SELECT q.id FROM quotes q LEFT JOIN requisitions r ON q.requisition_id = r.id WHERE (r.requisition_no = ? OR q.ref_id = ? OR q.requisition_id = ?) AND LOWER(TRIM(q.supplier)) = LOWER(TRIM(?)) LIMIT 1',
          [orderId, orderId, orderId, supplier]
        );
        if (existingQuote) {
          quoteId = existingQuote.id;
          console.log('[updateQuoteWithItems] Resolved quote row by orderId + supplier:', quoteId);
        }
      }
    }

    // If no quote row exists yet, create one
    if (!quoteId) {
      console.log('[updateQuoteWithItems] Creating new quote row');
      const newId = 'quo-' + uuidv4();
      const orderId = q.orderId || '';
      const supplier = q.supplier || (items[0] && items[0].supplier) || '';
      const category = q.category || (items[0] && items[0].category) || '';
      const reqRow = orderId
        ? await queryOne(db, 'SELECT id, emails FROM requisitions WHERE requisition_no = ? OR id = ? LIMIT 1', [orderId, orderId])
        : null;
      const reqId = reqRow ? reqRow.id : null;
      quoteEmails = parseEmails([
        q.emails,
        reqRow ? reqRow.emails : '',
      ].filter(Boolean).join(',')).join(', ');
      await exec(db, "INSERT INTO quotes (id, quote_no, requisition_id, ref_id, supplier, category, status, created_by, emails, quote_note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'Pending', ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
        [newId, quoteNo || newId, reqId, orderId || null, supplier, category, q.createdBy || 'system', quoteEmails || null, quoteNote]);
      quoteId = newId;
      quoteCreated = true;
      console.log('[updateQuoteWithItems] Created quote row with id:', quoteId);
    }

    const affectedQuoteIds = new Set();
    if (quoteId) affectedQuoteIds.add(quoteId);
    const itemQuoteIds = new Map();
    for (const it of items) {
      let itemQuoteId = quoteId;
      if (it.quoteId) {
        const resolved = await resolveQuoteUuid(it.quoteId);
        if (resolved) itemQuoteId = resolved;
      }
      itemQuoteIds.set(it, itemQuoteId);
      if (itemQuoteId) affectedQuoteIds.add(itemQuoteId);
    }

    const quoteSnapshots = new Map();
    for (const affectedQuoteId of affectedQuoteIds) {
      if (quoteCreated && affectedQuoteId === quoteId) continue;
      const snapshot = await queryOne(db, `
        SELECT q.id, q.quote_no, q.emails, q.status, r.emails AS requisition_emails
        FROM quotes q
        LEFT JOIN requisitions r ON r.id = q.requisition_id
        WHERE q.id = ?
      `, [affectedQuoteId]);
      if (snapshot) {
        const storedEmails = String(snapshot.emails || '');
        const relatedEmails = parseEmails([
          snapshot.emails,
          snapshot.requisition_emails,
        ].filter(Boolean).join(',')).join(', ');
        snapshot.emails = relatedEmails;
        quoteSnapshots.set(affectedQuoteId, snapshot);
        if (relatedEmails && relatedEmails !== storedEmails) {
          await exec(db, 'UPDATE quotes SET emails = ? WHERE id = ?', [relatedEmails, affectedQuoteId]);
        }
      }
    }

    // Upsert / update each item
    const quoteEventHints = new Map();
    const eventForItemStatus = (status) => {
      const normalized = String(status || '').trim().toLowerCase();
      if (normalized === 'final received') return 'final_received';
      if (normalized === 'partial received' || normalized === 'received') return 'received';
      if (normalized === 'despatched' || normalized === 'dispatched') return 'despatched';
      if (normalized === 'approved') return 'approved';
      if (normalized === 'quoted' || normalized === 'sent') return 'sent';
      return null;
    };
    const eventForQuoteStatus = (status) => (
      String(status || '').trim().toLowerCase() === 'deleted'
        ? 'deleted'
        : eventForItemStatus(status)
    );

    const existingQuoteItemsById = new Map();
    const existingQuoteItemsByGeo = new Map();
    const existingQuoteItemsByPn = new Map();
    const indexExistingQuoteItem = (item) => {
      existingQuoteItemsById.set(String(item.id), item);
      if (item.geo) {
        const key = `${item.quote_id}|${item.geo}`;
        if (!existingQuoteItemsByGeo.has(key)) existingQuoteItemsByGeo.set(key, item);
      }
      if (item.pn) {
        const key = `${item.quote_id}|${item.pn}`;
        if (!existingQuoteItemsByPn.has(key)) existingQuoteItemsByPn.set(key, item);
      }
    };
    const quoteIdList = Array.from(affectedQuoteIds);
    for (let offset = 0; offset < quoteIdList.length; offset += 400) {
      const quoteIdChunk = quoteIdList.slice(offset, offset + 400);
      const placeholders = quoteIdChunk.map(() => '?').join(',');
      const existingItems = await queryAll(db, `
        SELECT id, quote_id, geo, pn, supplier_quote_no, quoted_doc_url,
               status, approved_qty, received_qty, despatched_qty, quantity, unit_price
        FROM quote_items
        WHERE quote_id IN (${placeholders})
        ORDER BY id
      `, quoteIdChunk);
      existingItems.forEach(indexExistingQuoteItem);
    }

    const requestedItemIds = Array.from(new Set(items
      .map((item) => item && item.id)
      .filter((id) => id !== undefined && id !== null && id !== '')
      .map(String)
      .filter((id) => !existingQuoteItemsById.has(id))));
    for (let offset = 0; offset < requestedItemIds.length; offset += 400) {
      const itemIdChunk = requestedItemIds.slice(offset, offset + 400);
      const placeholders = itemIdChunk.map(() => '?').join(',');
      const existingItems = await queryAll(db, `
        SELECT id, quote_id, geo, pn, supplier_quote_no, quoted_doc_url,
               status, approved_qty, received_qty, despatched_qty, quantity, unit_price
        FROM quote_items
        WHERE id IN (${placeholders})
        ORDER BY id
      `, itemIdChunk);
      existingItems.forEach(indexExistingQuoteItem);
    }

    const itemWriteStatements = [];
    for (const it of items) {
      const isDeleted = Boolean(it.deleted || it.status === 'Deleted');
      const itemStatus = isDeleted ? 'Deleted' : (it.status || 'Pending');

      const itQuoteId = itemQuoteIds.get(it) || quoteId;
      affectedQuoteIds.add(itQuoteId);

      const itemGeo = it.origGeo || it.geo || '';
      const itemPn = it.origPn || it.pn || '';

      // Find existing item
      const existing = (it.id && existingQuoteItemsById.get(String(it.id))) ||
        (itemGeo && existingQuoteItemsByGeo.get(`${itQuoteId}|${itemGeo}`)) ||
        (itemPn && existingQuoteItemsByPn.get(`${itQuoteId}|${itemPn}`)) ||
        null;

      const oldItemStatus = String(existing && existing.status || '').trim().toLowerCase();
      const newItemStatus = String(itemStatus || '').trim().toLowerCase();
      if (oldItemStatus !== newItemStatus) {
        const event = eventForItemStatus(itemStatus);
        if (event) {
          if (!quoteEventHints.has(itQuoteId)) quoteEventHints.set(itQuoteId, new Set());
          quoteEventHints.get(itQuoteId).add(event);
        }
      }

      const quantity = (it.qty !== undefined && it.qty !== null) ? Number(it.qty)
        : (it.quantity !== undefined && it.quantity !== null) ? Number(it.quantity)
          : (existing ? Number(existing.quantity || 0) : 0);

      const unitPrice = (it.price !== undefined && it.price !== null) ? Number(it.price)
        : (it.unit_price !== undefined && it.unit_price !== null) ? Number(it.unit_price)
          : (existing ? Number(existing.unit_price || 0) : 0);

      const itemTotal = quantity * unitPrice;

      let approvedQty = 0;
      if (it.approvedQty !== undefined && it.approvedQty !== null) {
        approvedQty = Number(it.approvedQty) || 0;
      } else if (itemStatus === 'Approved') {
        approvedQty = quantity;
      } else if (existing && existing.approved_qty !== undefined && existing.approved_qty !== null && !isDeleted) {
        approvedQty = Number(existing.approved_qty) || 0;
      }

      const itemSupplierQuoteNo = it.supplierQuoteNo !== undefined ? it.supplierQuoteNo : null;
      const itemDocUrl = it.clearQuotedDoc ? '' : (it.quotedDocUrl !== undefined ? it.quotedDocUrl : null);
      const itemReceivedQty = (it.receivedQty !== undefined && it.receivedQty !== null && String(it.receivedQty).trim() !== '') ? Number(it.receivedQty) : null;
      let itemDespatchedQty = (it.despatchedQty !== undefined && it.despatchedQty !== null && String(it.despatchedQty).trim() !== '' && Number(it.despatchedQty) > 0)
        ? Number(it.despatchedQty)
        : null;
      if (itemDespatchedQty === null) {
        if (newItemStatus === 'despatched') {
          const fallbackDesp = (itemReceivedQty !== null && itemReceivedQty > 0)
            ? itemReceivedQty
            : (approvedQty > 0 ? approvedQty : quantity);
          if (fallbackDesp > 0) itemDespatchedQty = fallbackDesp;
        } else if ((newItemStatus === 'final received' || newItemStatus === 'received') && existing && !(Number(existing.despatched_qty) > 0)) {
          const prevDesp = (Number(existing.received_qty) > 0)
            ? Number(existing.received_qty)
            : (Number(existing.approved_qty) > 0 ? Number(existing.approved_qty) : Number(existing.quantity || 0));
          if (prevDesp > 0) itemDespatchedQty = prevDesp;
        }
      }
      const discountPct = it.discountPct !== undefined && it.discountPct !== null && it.discountPct !== ''
        ? Number(it.discountPct)
        : null;
      const freight = it.freight !== undefined && it.freight !== null && it.freight !== ''
        ? Number(it.freight)
        : null;

      if (existing) {
        itemWriteStatements.push({
          sql: `UPDATE quote_items SET
          quantity = ?,
          unit_price = ?,
          total_price = ?,
          discount_pct = COALESCE(?, discount_pct),
          freight = COALESCE(?, freight),
          geo = CASE WHEN ? != '' THEN ? ELSE geo END,
          pn = CASE WHEN ? != '' THEN ? ELSE pn END,
          description_es = COALESCE(?, description_es),
          description_en = COALESCE(?, description_en),
          supplier = COALESCE(?, supplier),
          category = COALESCE(?, category),
          status = ?,
          approved_qty = ?,
          received_qty = COALESCE(?, received_qty),
          despatched_qty = COALESCE(?, despatched_qty),
          supplier_quote_no = COALESCE(?, supplier_quote_no),
          quoted_doc_url = CASE WHEN ? = 1 THEN '' ELSE COALESCE(?, quoted_doc_url) END
        WHERE id = ?`,
          params: [
            quantity,
            unitPrice,
            itemTotal,
            discountPct,
            freight,
            it.geo || '', it.geo || '',
            it.pn || '', it.pn || '',
            it.es || it.description_es || null,
            it.description_en || null,
            it.supplier || null,
            it.category || null,
            itemStatus,
            approvedQty,
            itemReceivedQty,
            itemDespatchedQty,
            itemSupplierQuoteNo,
            it.clearQuotedDoc ? 1 : 0,
            itemDocUrl,
            existing.id
          ]
        });
      } else {
        itemWriteStatements.push({
          sql: 'INSERT INTO quote_items (quote_id, product_id, quantity, unit_price, total_price, discount_pct, freight, geo, pn, description_es, description_en, supplier, category, status, approved_qty, supplier_quote_no, quoted_doc_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          params: [
            itQuoteId,
            it.product_id || null,
            quantity,
            unitPrice,
            itemTotal,
            discountPct === null ? 0 : discountPct,
            freight === null ? 0 : freight,
            it.geo || '',
            it.pn || '',
            it.es || it.description_es || '',
            it.description_en || '',
            it.supplier || '',
            it.category || '',
            itemStatus,
            approvedQty,
            itemSupplierQuoteNo,
            itemDocUrl
          ]
        });
      }
    }

    if (itemWriteStatements.length) {
      if (typeof db.batch === 'function' && typeof db.prepare === 'function') {
        await db.batch(itemWriteStatements.map(({ sql, params }) => db.prepare(sql).bind(...params)));
      } else {
        for (const statement of itemWriteStatements) {
          await exec(db, statement.sql, statement.params);
        }
      }
    }

    // Recalculate quote totals and status for each affected quote
    let finalTotal = 0;
    const updatedQuoteStatuses = new Map();
    const quotedDocUrl = q.quotedDocUrl || '';
    const supplierQuoteNo = q.supplierQuoteNo || (items.find(it => it && it.supplierQuoteNo) || {}).supplierQuoteNo || null;
    const quoteCurrency = q.currency || (items.find(it => it && it.currency) || {}).currency || null;
    const exItem = items.find(it => it && it.exchangeRate !== undefined && it.exchangeRate !== null && it.exchangeRate !== '');
    const quoteExchangeRate = q.exchangeRate !== undefined && q.exchangeRate !== null && q.exchangeRate !== ''
      ? Number(q.exchangeRate)
      : (exItem ? Number(exItem.exchangeRate) : null);
    const clearedQuoteIds = new Set();
    for (const it of items) {
      if (it && it.clearQuotedDoc) {
        clearedQuoteIds.add(itemQuoteIds.get(it) || quoteId);
      }
    }
    const actorEmail = q.currentUserEmail || (authenticatedUser && (authenticatedUser.email || authenticatedUser.userId)) || null;

    for (const qId of affectedQuoteIds) {
      const qItems = await queryAll(db, 'SELECT status, total_price, quoted_doc_url FROM quote_items WHERE quote_id = ?', [qId]);
      const activeItems = qItems.filter(item => item.status !== 'Deleted');
      const activeTotal = activeItems
        .reduce((sum, item) => sum + (Number(item.total_price) || 0), 0);

      if (qId === quoteId) {
        finalTotal = activeTotal;
      }

      // Compute dominant status
      let newStatus = q.status;
      if (!newStatus || newStatus === 'Pending') {
        if (qItems.length > 0 && qItems.every(item => item.status === 'Deleted')) {
          newStatus = 'Deleted';
        } else if (qItems.some(item => ['Approved', 'Sent', 'Received', 'Despatched', 'Final Received'].includes(item.status))) {
          newStatus = 'Approved';
        } else if (qItems.some(item => item.status === 'Quoted')) {
          newStatus = 'Quoted';
        } else if (qItems.length > 0 && qItems.every(item => item.status === 'Not Quoted')) {
          newStatus = 'Not Quoted';
        } else {
          newStatus = 'Pending';
        }
      }

      // Avoid letting a quote-level quoted_doc_url leak onto unticked/cleared lines
      // via COALESCE(NULLIF(qi.quoted_doc_url, ''), q.quoted_doc_url) in GET /quotes.
      const allActiveHaveDoc = activeItems.length > 0 && activeItems.every(item => Boolean(String(item.quoted_doc_url || '').trim()));
      const noActiveHasDoc = activeItems.length === 0 || activeItems.every(item => !String(item.quoted_doc_url || '').trim());
      let nextQuoteDocUrl = null;
      let clearQuoteDoc = 0;
      if (clearedQuoteIds.has(qId) && noActiveHasDoc) {
        clearQuoteDoc = 1;
      } else if (quotedDocUrl && allActiveHaveDoc) {
        nextQuoteDocUrl = quotedDocUrl;
      }

      updatedQuoteStatuses.set(qId, newStatus);
      await exec(db, `UPDATE quotes SET
          status = ?,
          subtotal = ?,
          total = ?,
          ref_cotiz = COALESCE(?, ref_cotiz),
          quoted_doc_url = CASE WHEN ? = 1 THEN '' ELSE COALESCE(?, quoted_doc_url) END,
          quote_note = COALESCE(?, quote_note),
          currency = COALESCE(?, currency),
          exchange_rate = COALESCE(?, exchange_rate),
          last_modified_by = COALESCE(?, last_modified_by),
          last_modified_date = CURRENT_TIMESTAMP,
          mod_count = COALESCE(mod_count, 0) + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
        [
          newStatus,
          activeTotal,
          activeTotal,
          supplierQuoteNo,
          clearQuoteDoc,
          nextQuoteDocUrl,
          quoteNote,
          quoteCurrency,
          Number.isFinite(quoteExchangeRate) ? quoteExchangeRate : null,
          actorEmail,
          qId
        ]);
    }

    if (jobId) {
      await IMPLEMENTED.bgFinishJob(db, [jobId, true, { step: 'Done', progress: 100 }]);
    }

    if (quoteCreated) {
      try {
        const actorUserId = authenticatedUser && (authenticatedUser.userId || authenticatedUser.user_id);
        await notifyQuoteEvent(db, appLocals, {
          id: quoteId,
          quote_no: quoteNo || quoteId,
          emails: quoteEmails,
          created_by: actorUserId || '',
        }, 'created', actorUserId);
        const relatedEmailList = parseEmails(quoteEmails);
        if (relatedEmailList.length > 0) {
          await autoSubscribeEmails(db, relatedEmailList, 'quote', quoteId);
        }
      } catch (nErr) {
        console.error('Quote notification error:', nErr.message);
      }
    }
    const eventPriority = ['deleted', 'final_received', 'received', 'despatched', 'approved', 'sent', 'edited'];
    const actorUserId = authenticatedUser && (authenticatedUser.userId || authenticatedUser.user_id);
    for (const [affectedQuoteId, snapshot] of quoteSnapshots) {
      const hintedEvents = quoteEventHints.get(affectedQuoteId);
      const newStatusEvent = eventForQuoteStatus(updatedQuoteStatuses.get(affectedQuoteId));
      const oldStatus = String(snapshot.status || '').trim().toLowerCase();
      let event = newStatusEvent && newStatusEvent !== 'edited'
        ? newStatusEvent
        : 'edited';
      if (hintedEvents && hintedEvents.size > 0) {
        const hintedEvent = eventPriority.find((candidate) => hintedEvents.has(candidate));
        if (hintedEvent) event = hintedEvent;
      }
      const alreadyAtEventStatus = (
        (event === 'approved' && oldStatus === 'approved') ||
        (event === 'sent' && (oldStatus === 'sent' || oldStatus === 'quoted')) ||
        (event === 'despatched' && (oldStatus === 'despatched' || oldStatus === 'dispatched')) ||
        (event === 'received' && (oldStatus === 'received' || oldStatus === 'partial received')) ||
        (event === 'final_received' && oldStatus === 'final received') ||
        (event === 'deleted' && oldStatus === 'deleted')
      );
      if (alreadyAtEventStatus) continue;
      try {
        await notifyQuoteEvent(db, appLocals, snapshot, event, actorUserId);
      } catch (nErr) {
        console.error('Quote notification error:', nErr.message);
      }
    }

    return { success: true, total: finalTotal };
  },

  // Update validation items and system feature flags.
  updateValidationItem: async (db, args, authenticatedUser) => {
    const [type, oldIdentifier, newData] = args;

    const ADMIN_PERM_MAP = {
      Sites: 'admin_sites',
      Categories: 'admin_categories',
      SubCats: 'admin_subcats',
      Brands: 'admin_brands',
      Suppliers: 'admin_suppliers',
      SubAreas: 'admin_subareas',
      Currencies: 'admin_currencies',
      Users: 'admin_users',
      SystemConfig: 'admin_system_flags'
    };

    const reqPermKey = ADMIN_PERM_MAP[type];
    if (!reqPermKey) {
      return { success: false, message: `Unknown validation type: ${String(type || '')}` };
    }

    // Enforce per-module edit permission for non-admin roles
    if (authenticatedUser && authenticatedUser.role) {
      const userRole = String(authenticatedUser.role).trim().toLowerCase();
      if (userRole !== 'admin' && userRole !== 'administrator' && !userRole.includes('admin')) {
        const perm = await queryOne(
          db,
          'SELECT can_edit FROM role_permissions WHERE role_id = ? AND module_key = ? LIMIT 1',
          [userRole, reqPermKey]
        );
        if (!perm || !Number(perm.can_edit)) {
          return { success: false, message: `Edit access denied for ${type}` };
        }
      }
    }

    if (type === 'SystemConfig') {
      const aliases = {
        reqEmailEnabled: 'reqEmailEnabled',
        reqPdfEnabled: 'reqPdfEnabled',
        quoEmailEnabled: 'quoEmailEnabled',
        quoPdfEnabled: 'quoPdfEnabled',
        quoteEmailPending: 'quoteEmailPending',
        quoteEmailQuoted: 'quoteEmailQuoted',
        quoteEmailApproved: 'quoteEmailApproved',
        quoteEmailSent: 'quoteEmailSent',
        quoteEmailReceived: 'quoteEmailReceived',
        quoteEmailDespatched: 'quoteEmailDespatched',
        quoteEmailFinalReceived: 'quoteEmailFinalReceived',
        allowNegativeStock: 'allowNegativeStock'
      };
      const key = aliases[String(oldIdentifier || '').trim()];
      if (!key) return { success: false, message: 'Unknown system configuration flag.' };
      const normalizedStatus = String(newData && newData.status != null ? newData.status : '').trim().toLowerCase();
      const value = normalizedStatus === 'true' || normalizedStatus === '1' || normalizedStatus === 'yes'
        ? 'true'
        : 'false';
      await exec(db, `
        INSERT INTO config (key, value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
      `, [key, value]);
      return { success: true, key, value };
    }

    if (type === 'Users') {
      const u = newData || {};
      const userId = String(u.userId || oldIdentifier || '').trim().replace(/[,\s]/g, '');
      const email = String(u.email || '').trim().toLowerCase();
      const name = String(u.name || '').trim();
      const rawAccountType = String(u.accountType || '').trim().toLowerCase();
      const accountType = rawAccountType === 'generic' ? 'generic' : (rawAccountType === 'employee' ? 'employee' : null);
      const isCreate = oldIdentifier == null || String(oldIdentifier).trim() === '';
      if (!/^\d{4}$/.test(userId)) {
        return { success: false, message: 'User ID must be exactly 4 digits.' };
      }
      if (!name) return { success: false, message: 'Name is required.' };
      if (!email) return { success: false, message: 'Email is required.' };

      const existing = isCreate
        ? null
        : await queryOne(db, 'SELECT id, account_type FROM users WHERE user_id = ? LIMIT 1', [String(oldIdentifier).trim().replace(/[,\s]/g, '')]);
      if (!isCreate && !existing) return { success: false, message: 'User account not found.' };

      const idOwner = await queryOne(db, 'SELECT id FROM users WHERE user_id = ? LIMIT 1', [userId]);
      if (idOwner && (!existing || idOwner.id !== existing.id)) {
        return { success: false, message: 'User ID is already assigned to another account.' };
      }

      const emailOwner = await queryOne(db, 'SELECT id FROM users WHERE lower(trim(email)) = ? LIMIT 1', [email]);
      if (emailOwner && (!existing || emailOwner.id !== existing.id)) {
        return { success: false, message: 'Email is already assigned to another user.' };
      }

      const pin = String(u.pin || '').trim();
      if (isCreate && !/^\d{4}$/.test(pin)) {
        return { success: false, message: 'PIN must be exactly 4 digits for a new user.' };
      }
      const pinHash = pin && pin !== 'Protected' && pin !== 'Not set'
        ? bcrypt.hashSync(pin, 10)
        : null;
      if (isCreate) {
        const finalAccountType = accountType || 'employee';
        await exec(db, `
          INSERT INTO users (user_id, email, pin_hash, name, phone, position, site, role, account_type, is_active)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          userId, email, pinHash, name, u.phone || null, u.position || null,
          u.site || null, u.role || 'USER', finalAccountType, u.active === '0' || u.active === 0 ? 0 : 1
        ]);
        return { success: true, userId, accountType: finalAccountType };
      }

      const finalAccountType = accountType || existing.account_type || 'employee';
      const params = [
        userId, email, name, u.phone || null, u.position || null,
        u.site || null, u.role || 'operator', finalAccountType, u.active === '0' || u.active === 0 ? 0 : 1,
        pinHash, existing.id
      ];
      await exec(db, `
        UPDATE users SET
          user_id = ?, email = ?, name = ?, phone = ?, position = ?, site = ?,
          role = ?, account_type = ?, is_active = ?, pin_hash = COALESCE(?, pin_hash),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, params);
      return { success: true, userId, accountType: finalAccountType };
    }

    if (type === 'SubAreas') {
      const s = newData || {};
      const name = String(s.name || '').trim();
      if (!name) return { success: false, message: 'Sub Area name is required.' };
      const existing = await queryOne(db, 'SELECT id FROM sub_areas WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1', [name]);
      if (existing) {
        await exec(db, `
          UPDATE sub_areas SET email = ?, site = ?, suffix = ?, active = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `, [s.email || null, s.site || 'Workshop', s.suffix || null, s.active === '0' || s.active === 0 ? 0 : 1, existing.id]);
        return { success: true, name };
      }
      await exec(db, `
        INSERT INTO sub_areas (name, email, site, suffix, active)
        VALUES (?, ?, ?, ?, ?)
      `, [name, s.email || null, s.site || 'Workshop', s.suffix || null, s.active === '0' || s.active === 0 ? 0 : 1]);
      return { success: true, name };
    }

    if (type === 'Sites') {
      const s = newData || {};
      const name = String(s.name || '').trim();
      if (!name) return { success: false, message: 'Site name is required.' };
      const existing = await queryOne(db, 'SELECT id, name FROM sites WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1', [name]);
      // Look up the site being edited by its original name
      const originalSite = oldIdentifier ? await queryOne(db, 'SELECT id FROM sites WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1', [String(oldIdentifier).trim()]) : null;
      if (existing && originalSite && existing.id !== originalSite.id) {
        return { success: false, message: 'Site name already exists.' };
      }
      const targetId = existing ? existing.id : (originalSite ? originalSite.id : null);
      if (targetId) {
        await exec(db, `
          UPDATE sites SET name = ?, code = ?, suffix = ?, email = ?, address = ?, latitude = ?, longitude = ?, active = ?
          WHERE id = ?
        `, [name, s.code || null, s.suffix || null, s.email || null, s.address || null, s.latitude || null, s.longitude || null, s.active === '0' || s.active === 0 ? 0 : 1, targetId]);
        return { success: true, name };
      }
      await exec(db, `INSERT INTO sites (name, code, suffix, email, address, latitude, longitude, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      , [name, s.code || null, s.suffix || null, s.email || null, s.address || null, s.latitude || null, s.longitude || null, s.active === '0' || s.active === 0 ? 0 : 1]);
      return { success: true, name };
    }

    if (type === 'Suppliers') {
      const s = newData || {};
      const name = String(s.name || '').trim();
      const email = String(s.email || '').trim() || null;
      const contactPerson = s.contact_person != null ? String(s.contact_person).trim() || null : null;
      const phone = s.phone != null ? String(s.phone).trim() || null : null;
      if (!name) return { success: false, message: 'Supplier name is required.' };

      const origName = oldIdentifier != null ? String(oldIdentifier).trim() : '';
      const original = origName
        ? await queryOne(db, 'SELECT id FROM suppliers WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1', [origName])
        : null;
      const duplicate = await queryOne(db, 'SELECT id FROM suppliers WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1', [name]);

      if (duplicate && (!original || duplicate.id !== original.id)) {
        return { success: false, message: 'Supplier name already exists.' };
      }
      if (original) {
        await exec(
          db,
          `UPDATE suppliers
           SET name = ?, email = ?, contact_person = COALESCE(?, contact_person),
               phone = COALESCE(?, phone), active = 1, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [name, email, contactPerson, phone, original.id]
        );
        return { success: true, name, id: original.id };
      }
      const ins = await exec(
        db,
        `INSERT INTO suppliers (name, email, contact_person, phone, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [name, email, contactPerson, phone]
      );
      return { success: true, name, id: (ins && ins.meta && ins.meta.last_row_id) || null };
    }

    if (type === 'Categories') {
      const c = newData || {};
      const name = String(c.name || '').trim();
      if (!name) return { success: false, message: 'Category name is required.' };

      const origName = oldIdentifier != null ? String(oldIdentifier).trim() : '';
      const original = origName
        ? await queryOne(db, 'SELECT id FROM categories WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1', [origName])
        : null;
      const duplicate = await queryOne(db, 'SELECT id FROM categories WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1', [name]);

      if (duplicate && (!original || duplicate.id !== original.id)) {
        return { success: false, message: 'Category name already exists.' };
      }
      if (original) {
        await exec(
          db,
          'UPDATE categories SET name = ?, active = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [name, original.id]
        );
        return { success: true, name, id: original.id };
      }
      const ins = await exec(
        db,
        'INSERT INTO categories (name, active, created_at, updated_at) VALUES (?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
        [name]
      );
      return { success: true, name, id: (ins && ins.meta && ins.meta.last_row_id) || null };
    }

    if (type === 'SubCats') {
      const sc = newData || {};
      const name = String(sc.name || '').trim();
      const parentName = String(sc.parent || '').trim();
      if (!name) return { success: false, message: 'Sub Category name is required.' };
      if (!parentName) return { success: false, message: 'Parent Category is required.' };

      const parentCat = await queryOne(
        db,
        'SELECT id FROM categories WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1',
        [parentName]
      );
      if (!parentCat) {
        return { success: false, message: `Parent category "${parentName}" not found.` };
      }

      const origName = oldIdentifier != null ? String(oldIdentifier).trim() : '';
      const original = origName
        ? await queryOne(db, 'SELECT id FROM sub_categories WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1', [origName])
        : null;
      const duplicate = await queryOne(
        db,
        'SELECT id FROM sub_categories WHERE category_id = ? AND lower(trim(name)) = lower(trim(?)) LIMIT 1',
        [parentCat.id, name]
      );

      if (duplicate && (!original || duplicate.id !== original.id)) {
        return { success: false, message: 'Sub Category already exists under this category.' };
      }
      if (original) {
        await exec(
          db,
          'UPDATE sub_categories SET category_id = ?, name = ?, active = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [parentCat.id, name, original.id]
        );
        return { success: true, name, id: original.id };
      }
      const ins = await exec(
        db,
        'INSERT INTO sub_categories (category_id, name, active, created_at, updated_at) VALUES (?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
        [parentCat.id, name]
      );
      return { success: true, name, id: (ins && ins.meta && ins.meta.last_row_id) || null };
    }

    if (type === 'Brands') {
      const b = newData || {};
      const name = String(b.name || '').trim();
      if (!name) return { success: false, message: 'Brand name is required.' };

      const origName = oldIdentifier != null ? String(oldIdentifier).trim() : '';
      const original = origName
        ? await queryOne(db, 'SELECT id FROM brands WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1', [origName])
        : null;
      const duplicate = await queryOne(db, 'SELECT id FROM brands WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1', [name]);

      if (duplicate && (!original || duplicate.id !== original.id)) {
        return { success: false, message: 'Brand name already exists.' };
      }
      if (original) {
        await exec(
          db,
          'UPDATE brands SET name = ?, active = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [name, original.id]
        );
        return { success: true, name, id: original.id };
      }
      const ins = await exec(
        db,
        'INSERT INTO brands (name, active, created_at, updated_at) VALUES (?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
        [name]
      );
      return { success: true, name, id: (ins && ins.meta && ins.meta.last_row_id) || null };
    }

    return { success: false, message: `Unsupported validation type: ${String(type || '')}` };
  },

  // Inventory movement history.
  getHistoryData: async (db, args) => {
    const limit = Math.max(parseInt(args[0]) || 100, 1);
    return queryAll(db, `SELECT movement_id, type, movement_timestamp, geo, quantity, qty, person, sector, condition, requisition_id, performed_by FROM inventory_movements ORDER BY movement_timestamp DESC LIMIT ?`, [limit]);
  },

  // Recreates InvMovGS.getAllDailyMovements(): full movement list, newest
  // first, with the exact GAS field names consumed by InvMovJS
  // (movementId, timestamp, dateStr, timeStr, itemGeo, type, qty, person,
  //  sector, maquina, generador, vehiculo, condition, comments, site,
  //  descEn, descEs, pdfLink).
  getAllDailyMovements: async (db) => {
    const rows = await queryAll(db, `
      SELECT m.movement_id, m.movement_timestamp, m.geo, m.type,
             COALESCE(m.qty, m.quantity, 0) AS q,
             m.person, m.sector, m.maquina, m.generador, m.vehiculo,
             m.condition, m.comments, m.site,
             p.description, p.description_es
      FROM inventory_movements m
      LEFT JOIN products p ON p.geo = m.geo
      ORDER BY m.movement_timestamp DESC
    `);

    // HSE PDF links: only DONE rows with a stored pdf_url.
    const hseRows = await queryAll(db, `
      SELECT movement_id, pdf_url FROM hse_signatures
      WHERE UPPER(status) = 'DONE' AND pdf_url IS NOT NULL AND pdf_url != ''
    `);
    const hseMap = {};
    hseRows.forEach((h) => { hseMap[String(h.movement_id).trim()] = h.pdf_url; });

    return rows.map((r) => {
      const raw = r.movement_timestamp;
      const timestamp = raw ? String(raw).trim().replace(' ', 'T') : '';
      const hasTimezone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(timestamp);
      const d = timestamp ? new Date(hasTimezone ? timestamp : `${timestamp}Z`) : null;
      const iso = d && !isNaN(d.getTime()) ? d.toISOString() : null;

      const movId = String(r.movement_id || '').trim();
      const baseMovId = movId.replace(/-\d+$/, '');
      return {
        movementId: movId,
        timestamp: iso || '',
        dateStr: iso ? iso.slice(0, 10) : '',
        timeStr: iso ? iso.slice(11, 19) : '',
        itemGeo: String(r.geo || ''),
        type: String(r.type || '').toUpperCase(),
        qty: Number(r.q) || 0,
        person: String(r.person || ''),
        sector: String(r.sector || ''),
        maquina: String(r.maquina || ''),
        generador: String(r.generador || ''),
        vehiculo: String(r.vehiculo || ''),
        condition: String(r.condition || ''),
        comments: String(r.comments || ''),
        site: String(r.site || '').trim(),
        descEn: String(r.description || ''),
        descEs: String(r.description_es || ''),
        pdfLink: hseMap[movId] || hseMap[baseMovId] || ''
      };
    });
  },

  // Recreates StockGS.getFullStockData(): stock rows in the GAS shape
  // (ItemID, ProductName, LocationType, LocationID, Quantity, ReservedQty,
  //  AvailableQty, LastUpdated, UpdatedBy, RackId, SideCode, ShelfLevel),
  // enriched from item_location_map.
  getFullStockData: async (db) => {
    const rows = await queryAll(db, `
      SELECT st.item_id, COALESCE(NULLIF(st.geo, ''), p.geo) AS geo,
             COALESCE(NULLIF(p.name, ''), st.product_name) AS product_name,
             st.location_type,
             COALESCE(NULLIF(st.location_id, ''), s.name, '') AS location_id,
             st.quantity,
             st.reserved_qty, st.available_qty, st.last_updated,
             st.updated_by
      FROM stock st
      LEFT JOIN products p ON p.id = st.item_id
      LEFT JOIN sites s ON s.id = st.site_id
      WHERE st.is_active = 1
      ORDER BY COALESCE(NULLIF(st.geo, ''), p.geo)
    `);

    const locRows = await queryAll(db, `
      SELECT location_id, rack_id, side_code, shelf_level, item_id
      FROM item_location_map
    `);

    return rows.map((r) => {
      // GAS matched the location map by LocationID + ItemID.
      const loc = locRows.find((l) =>
        String(l.location_id || '').toLowerCase() === String(r.location_id || '').toLowerCase() &&
        (String(l.item_id || '') === String(r.item_id || '') ||
          String(l.item_id || '') === String(r.geo || ''))
      ) || locRows.find((l) =>
        String(l.item_id || '') === String(r.item_id || '') ||
        String(l.item_id || '') === String(r.geo || '')
      );

      return {
        ItemID: r.geo || String(r.item_id || ''),
        ProductName: String(r.product_name || ''),
        LocationType: String(r.location_type || ''),
        LocationID: String(r.location_id || ''),
        Quantity: Number(r.quantity) || 0,
        ReservedQty: Number(r.reserved_qty) || 0,
        AvailableQty: Number(r.available_qty) || 0,
        LastUpdated: r.last_updated || '',
        UpdatedBy: String(r.updated_by || ''),
        RackId: loc ? (loc.rack_id || '') : '',
        SideCode: loc && loc.side_code ? String(loc.side_code) : null,
        ShelfLevel: loc ? (loc.shelf_level || '') : ''
      };
    });
  },

  // Recreates CÃ³digo.js.getSiteData(): [{name, email, suffix}].
  getSiteData: async (db) => {
    const rows = await queryAll(db, `
      SELECT name, email, site_id, code, suffix FROM sites
      WHERE active = 1 AND name IS NOT NULL AND TRIM(name) != ''
      ORDER BY name
    `);
    return rows.map((r) => ({
      name: String(r.name || '').trim(),
      email: String(r.email || '').trim(),
      suffix: resolveSiteSuffix(r, '')
    }));
  },

  // Recreates Código.js.getValidationData(): the reference "mega" object.
  getValidationData: async (db) => {
    const [categories, subCategories, brands, suppliers, sites, currencies, subAreas] = await Promise.all([
      queryAll(db, `SELECT name FROM categories WHERE active = 1 ORDER BY name`),
      queryAll(db, `SELECT sc.name, c.name AS parent FROM sub_categories sc LEFT JOIN categories c ON c.id = sc.category_id WHERE sc.active = 1 ORDER BY sc.name`),
      queryAll(db, `SELECT name FROM brands WHERE active = 1 ORDER BY name`),
      queryAll(db, `SELECT name, email FROM suppliers WHERE active = 1 ORDER BY name`),
      queryAll(db, `SELECT name, email, site_id, code, suffix FROM sites WHERE active = 1 ORDER BY name`),
      queryAll(db, `SELECT name, code, symbol FROM currencies WHERE active = 1 ORDER BY name`),
      queryAll(db, `SELECT name, email, site, suffix FROM sub_areas WHERE active = 1 ORDER BY name`)
    ]);

    return {
      categories: categories.map((c) => ({ name: c.name, email: '' })),
      subCategories: subCategories.map((s) => ({ name: s.name, parent: s.parent || '' })),
      brands: brands.map((b) => b.name),
      suppliers: suppliers.map((s) => ({ name: s.name, email: s.email || '' })),
      sites: sites.map((s) => ({ name: s.name, email: s.email || '', suffix: resolveSiteSuffix(s, '') })),
      currencies: currencies.map((c) => ({ name: c.name, code: c.code || '', symbol: c.symbol || '' })),
      subAreas: subAreas.map((s) => ({
        name: s.name, email: s.email || '', site: s.site || 'Workshop', suffix: s.suffix || ''
      }))
    };
  },

  // Recreates OpSphereReactGS.opSphere_getRigDetails(country, site, rigId).
  // The Op_* sheets are not migrated, so the shape is preserved with empty
  // payloads â€” the OpSphere module degrades gracefully.
  opSphere_getRigDetails: async (db, args) => {
    const country = args[0] || '';
    const site = args[1] || '';
    const rigId = args[2] || '';

    return {
      rigId,
      country,
      site,
      status: 'unknown',
      operations: [],
      personnel: [],
      safety: { safetyScore: 100, incidents: 0, lastIncident: 'None' },
      cameras: [
        { id: 'cam1', name: 'Main Rig Floor', status: 'offline' },
        { id: 'cam2', name: 'Derrick Substructure', status: 'offline' },
        { id: 'cam3', name: 'Generator Bay', status: 'offline' }
      ]
    };
  },

  // Recreates CÃ³digo.js.verifyUserLogin(userId, pin). The GAS version used
  // Session.getActiveUser() for a Google-email cross-check; in the JWT
  // world the caller is already authenticated and the PIN is compared
  // against the bcrypt hash stored in `users`.
  verifyUserLogin: async (db, args) => {
    const userId = args[0];
    const pin = args[1];

    const row = await queryOne(db, `SELECT * FROM users WHERE user_id = ?`, [String(userId == null ? '' : userId)]);

    if (!row) return { success: false, message: 'User ID not found.' };
    if (Number(row.is_active) !== 1) return { success: false, message: 'This account is inactive.' };

    const valid = await bcrypt.compare(String(pin == null ? '' : pin), row.pin_hash);
    if (!valid) return { success: false, message: 'Incorrect PIN.' };

    return {
      success: true,
      user: {
        name: row.name,
        email: row.email,
        phone: row.phone,
        position: row.position,
        site: row.site,
        role: row.role,
        signLink: row.sign_link
      }
    };
  },

  // Recreates CÃ³digo.js.getModuleHtml(moduleName): served the GAS HTML
  // template. The ported frontend keeps the templates in frontend/modules/,
  // so the file is read from disk and returned as HTML text.
  getModuleHtml: async (db, args) => {
    const moduleName = String(args[0] || '');
    const fileName = moduleName.indexOf('Val') === 0 ? 'AdminVal' : moduleName;
    const modulesDir = path.resolve(__dirname, '..', '..', '..', 'frontend', 'modules');
    const resolved = path.resolve(modulesDir, `${fileName}.html`);

    // Guard against path traversal: the file must stay inside modules/.
    if (!resolved.startsWith(modulesDir + path.sep)) {
      return `<div style='color:red; padding:20px;'>Invalid module name: ${moduleName}</div>`;
    }

    if (!fs.existsSync(resolved)) {
      return `<div style='color:red; padding:20px; background:#fff1f1; border:1px solid red;'>` +
        `<h4>âš ï¸ Error in ${moduleName} or its Included Files</h4>` +
        `<p><b>Message:</b> Module not found</p></div>`;
    }

    return fs.readFileSync(resolved, 'utf-8');
  }
};

// ---------------------------------------------------------------------------
// uploadQuoteAttachment
// Saves the base64-encoded file to api/uploads/ and returns a local URL.
// In production (Cloudflare Worker) this should be replaced with an R2 upload.
// Payload: { orderId, quoteId, supplier, site, fileName, files: [{ name, mimeType, base64 }] }
// Returns: { success: true, url: '/uploads/<filename>', fileName: '<filename>' }
//          | { success: false, error: '<message>' }
// ---------------------------------------------------------------------------
IMPLEMENTED.uploadQuoteAttachment = async function (db, args, user, r2) {
  try {
    const payload = (Array.isArray(args) ? args[0] : args) || {};

    if (!Array.isArray(payload.files) || payload.files.length === 0) {
      return { success: false, error: 'No file content provided.' };
    }

    // Build a safe, unique base name from supplier + orderId + uuid
    const sanitize = (s) => String(s || '').replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 60);
    const baseName = [
      sanitize(payload.supplier || 'doc'),
      sanitize(payload.orderId || ''),
      uuidv4().slice(0, 8),
    ].filter(Boolean).join('_');

    const f = payload.files[0]; // client always sends a single file
    const mime = String(f.mimeType || '').toLowerCase();
    const ext = mime.includes('pdf') ? '.pdf'
      : mime.includes('image/') ? '.jpg'
        : (String(payload.fileName || '').match(/(\.[^.]+)$/) || ['', '.bin'])[1];

    const fileId = uuidv4();
    const r2Key = `quotes/${baseName}_${fileId}${ext}`;
    const buf = Buffer.from(String(f.base64 || ''), 'base64');
    if (buf.length === 0) {
      return { success: false, error: 'File data is empty after base64 decode.' };
    }

    // Upload to R2
    if (r2) {
      await r2.put(r2Key, buf, {
        httpMetadata: {
          contentType: mime,
          contentDisposition: `attachment; filename="${payload.fileName || r2Key}"`,
        },
      });
    }

    // Store metadata in D1
    try {
      const stmt = await db.prepare(`
        INSERT INTO files (id, original_name, r2_key, content_type, size, category, uploaded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      await stmt.bind(fileId, payload.fileName || r2Key, r2Key, mime, buf.length, 'quotes', user ? user.userId : null).run();
    } catch (e) {
      console.warn('[uploadQuoteAttachment] Failed to store file metadata in D1:', e.message);
    }

    // Persist URL to the quotes table if quoteId is provided
    const fileUrl = `/api/v1/files/${fileId}/download`;
    if (payload.quoteId) {
      try {
        await queryOne(db,
          `UPDATE quotes SET quoted_doc_url = ? WHERE id = ?`,
          [fileUrl, payload.quoteId]
        );
      } catch (_) { /* non-fatal — URL returned to client regardless */ }
    }

    console.log(`[uploadQuoteAttachment] saved ${r2Key} (${buf.length} bytes)`);
    return { success: true, url: fileUrl, fileName: payload.fileName || r2Key };
  } catch (e) {
    console.error('[uploadQuoteAttachment] error:', e);
    return { success: false, error: String(e) };
  }
};
// Control Combustible functions
IMPLEMENTED.getFuelHistory = async (db, args, user) => {
  const argObj = (args && args[0]) || {};
  const tankId = argObj.tank_id || argObj.tankId || (typeof args[0] === 'number' ? args[0] : null);
  const roleLower = user && user.role ? String(user.role).trim().toLowerCase() : '';
  const elevated = roleLower === 'admin' || roleLower === 'administrator' || roleLower.includes('admin') || roleLower === 'gm' || roleLower === 'manager' || roleLower === 'office';
  const userSite = user && user.site ? String(user.site).trim() : '';

  let query = `
    SELECT e.entry_date, e.proyecto, e.tipo_activo, e.asset_id, e.liters,
           e.odometer_km, e.driver, e.user_email, e.tank_id, t.name as tank_name
    FROM fuel_entries e
    LEFT JOIN fuel_tanks t ON e.tank_id = t.id
  `;
  const wheres = [];
  const params = [];

  if (!elevated) {
    wheres.push('e.site = ?');
    params.push(userSite || 'Store');
  }
  if (tankId) {
    wheres.push('e.tank_id = ?');
    params.push(tankId);
  }
  if (wheres.length > 0) query += ' WHERE ' + wheres.join(' AND ');
  query += ' ORDER BY e.entry_date DESC, e.id DESC LIMIT 1000';

  const rows = await queryAll(db, query, params);
  return rows.map((r) => {
    let raw = String(r.entry_date || '').trim();
    const m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(.*)$/);
    if (m) {
      raw = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}${m[4] || ''}`.trim();
    }
    const dateStr = raw.length > 16 ? raw.slice(0, 16) : raw;
    return [
      dateStr,
      r.proyecto || '',
      r.tipo_activo || '',
      r.asset_id || '',
      r.liters || 0,
      r.odometer_km || '',
      r.driver || '',
      r.user_email || '',
      r.tank_name || ('Mochila ' + (r.tank_id || 1))
    ];
  });
};

IMPLEMENTED.getFuelBalance = async (db, args, user) => {
  const argObj = (args && args[0]) || {};
  const tankId = argObj.tank_id || argObj.tankId || (typeof args[0] === 'number' ? args[0] : null);
  const roleLower = user && user.role ? String(user.role).trim().toLowerCase() : '';
  const elevated = roleLower === 'admin' || roleLower === 'administrator' || roleLower.includes('admin') || roleLower === 'gm' || roleLower === 'manager' || roleLower === 'office';
  const userSite = user && user.site ? String(user.site).trim() : '';

  let bQuery = 'SELECT COALESCE(SUM(litros), 0) AS total FROM fuel_purchases';
  let uQuery = 'SELECT COALESCE(SUM(liters), 0) AS total FROM fuel_entries';
  const wheres = [];
  const params = [];

  if (!elevated) {
    wheres.push('site = ?');
    params.push(userSite || 'Store');
  }
  if (tankId) {
    wheres.push('tank_id = ?');
    params.push(tankId);
  }
  if (wheres.length > 0) {
    bQuery += ' WHERE ' + wheres.join(' AND ');
    uQuery += ' WHERE ' + wheres.join(' AND ');
  }

  const bought = await queryOne(db, bQuery, params);
  const used = await queryOne(db, uQuery, params);
  const totalBought = Number(bought && bought.total) || 0;
  const totalUsed = Number(used && used.total) || 0;
  return {
    balance: totalBought - totalUsed,
    totalBought,
    totalUsed
  };
};

IMPLEMENTED.getFuelPurchaseHistory = async (db, args, user) => {
  const argObj = (args && args[0]) || {};
  const tankId = argObj.tank_id || argObj.tankId || (typeof args[0] === 'number' ? args[0] : null);
  const roleLower = user && user.role ? String(user.role).trim().toLowerCase() : '';
  const elevated = roleLower === 'admin' || roleLower === 'administrator' || roleLower.includes('admin') || roleLower === 'gm' || roleLower === 'manager' || roleLower === 'office';
  const userSite = user && user.site ? String(user.site).trim() : '';

  let query = `
    SELECT p.purchase_date, p.proveedor, p.litros, p.factura, p.user_name, p.tank_id, t.name as tank_name
    FROM fuel_purchases p
    LEFT JOIN fuel_tanks t ON p.tank_id = t.id
  `;
  const wheres = [];
  const params = [];

  if (!elevated) {
    wheres.push('p.site = ?');
    params.push(userSite || 'Store');
  }
  if (tankId) {
    wheres.push('p.tank_id = ?');
    params.push(tankId);
  }
  if (wheres.length > 0) query += ' WHERE ' + wheres.join(' AND ');
  query += ' ORDER BY p.purchase_date DESC, p.id DESC LIMIT 1000';

  const rows = await queryAll(db, query, params);
  return rows.map((x) => {
    let raw = String(x.purchase_date || '').trim();
    const m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(.*)$/);
    if (m) {
      raw = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}${m[4] || ''}`.trim();
    }
    const fecha = raw.length > 16 ? raw.slice(0, 16) : raw;
    return {
      fecha,
      fechaISO: raw,
      fechaObj: x.purchase_date,
      proveedor: x.proveedor || '',
      litros: x.litros || 0,
      factura: x.factura || '',
      usuario: x.user_name || '',
      tank_id: x.tank_id ?? null,
      tank_name: x.tank_name || ('Mochila ' + (x.tank_id || 1))
    };
  });
};

IMPLEMENTED.getLastFuelEntry = async (db, args) => {
  const assetId = String((args && args[0]) || '').trim();
  if (!assetId) return { status: 'success', success: true, data: { lastKm: null }, lastKm: null };

  const row = await queryOne(db, `
    SELECT odometer_km FROM fuel_entries
    WHERE asset_id = ?
    ORDER BY entry_date DESC
    LIMIT 1
  `, [assetId]);

  const km = row ? Number(row.odometer_km) : null;
  return { status: 'success', success: true, data: { lastKm: km }, lastKm: km };
};

IMPLEMENTED.saveFuelEntry = async (db, args, user) => {
  const d = args[0] || {};
  let tankId = d.tank_id || d.tankId || 1;
  let site = 'Store';
  try {
    const t = await queryOne(db, 'SELECT id, site FROM fuel_tanks WHERE id = ?', [tankId]);
    if (t) { site = t.site; tankId = t.id; }
  } catch (e) {}

  const r = await exec(db, `
    INSERT INTO fuel_entries
      (tank_id, site, entry_date, proyecto, tipo_activo, asset_id, liters, odometer_km, driver, user_email)
    VALUES (?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?)
  `, [
    tankId, site,
    d.proyecto || '', d.tipoActivo || '', d.assetId || '',
    Number(d.cantidadLitro) || 0, d.kilometraje ? Number(d.kilometraje) : null,
    d.nombre || '', d.userEmail || (user ? user.email : '')
  ]);
  const id = (r && r.meta && r.meta.last_row_id) || null;
  return { status: 'success', success: true, id, message: 'Registro guardado exitosamente' };
};

IMPLEMENTED.saveFuelPurchase = async (db, args, user) => {
  const d = args[0] || {};
  let tankId = d.tank_id || d.tankId || 1;
  let site = 'Store';
  try {
    const t = await queryOne(db, 'SELECT id, site FROM fuel_tanks WHERE id = ?', [tankId]);
    if (t) { site = t.site; tankId = t.id; }
  } catch (e) {}

  const r = await exec(db, `
    INSERT INTO fuel_purchases (tank_id, site, purchase_date, proveedor, litros, factura, user_name)
    VALUES (?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?)
  `, [tankId, site, d.proveedor || '', Number(d.litros) || 0, d.factura || '', d.userName || (user ? user.name : '')]);
  const id = (r && r.meta && r.meta.last_row_id) || null;
  return { status: 'success', success: true, id, message: 'Compra registrada exitosamente' };
};

  IMPLEMENTED.processPendingHSEPDFs = async (db, args, user, r2) => {
    const pendingRows = await queryAll(db, `
      SELECT id, movement_id, worker_id, worker_name, fingerprint_base64,
             match_score, match_timestamp, items_count, items_json
      FROM hse_signatures
      WHERE UPPER(status) = 'PENDING'
      ORDER BY id ASC
    `);

    if (!pendingRows || pendingRows.length === 0) {
      return { success: true, processed: 0 };
    }

    let processed = 0;
    for (const row of pendingRows) {
      const movementId = String(row.movement_id || '').trim();
      const workerId = String(row.worker_id || 'N/A').trim();
      const workerName = String(row.worker_name || 'UNKNOWN').trim();
      const matchScore = Number(row.match_score) || 0;
      const matchTs = row.match_timestamp || new Date().toISOString();

      let hseItems = [];
      try {
        if (row.items_json) {
          hseItems = typeof row.items_json === 'string' ? JSON.parse(row.items_json) : row.items_json;
        }
      } catch (err) {
        console.warn(`[processPendingHSEPDFs] Failed to parse items_json for ${movementId}:`, err);
      }

      // Mark row as PROCESSING
      await exec(db, `UPDATE hse_signatures SET status = 'PROCESSING' WHERE id = ?`, [row.id]);

      try {
        const fileName = `HSE_Receipt_${movementId.replace(/[^a-zA-Z0-9_\-]/g, '_')}_${Date.now()}.pdf`;
        const fileId = uuidv4();
        const r2Key = `hse-receipts/${fileId}/${fileName}`;
        const pdfUrl = `/api/v1/files/${fileId}/download`;

        if (!PDFDocument) {
          throw new Error('PDFDocument (pdfkit) library not loaded');
        }

        let generatedPdfBuf = null;
        await new Promise((resolve, reject) => {
          const doc = new PDFDocument({ margin: 40, size: 'A4' });
          const chunks = [];
          doc.on('data', (chunk) => chunks.push(chunk));

          // Header
          doc.rect(40, 40, 515, 45).fill('#0066cc');
          doc.fillColor('#ffffff').fontSize(18).font('Helvetica-Bold')
            .text('ENTREGA DE EPP', 40, 53, { align: 'center', width: 515 });

          // Subtitle / Info
          doc.moveDown(2);
          const startInfoY = 100;
          doc.rect(40, startInfoY, 515, 65).fillAndStroke('#f8f9fa', '#e9ecef');

          doc.fillColor('#333333').fontSize(9).font('Helvetica');
          doc.text(`ID Movimiento:`, 55, startInfoY + 10);
          doc.font('Helvetica-Bold').text(movementId, 135, startInfoY + 10);

          doc.font('Helvetica').text(`Fecha / Hora:`, 55, startInfoY + 25);
          doc.font('Helvetica-Bold').text(String(matchTs).replace('T', ' ').slice(0, 19), 135, startInfoY + 25);

          doc.font('Helvetica').text(`Empleado:`, 55, startInfoY + 40);
          doc.font('Helvetica-Bold').text(`${workerName} (${workerId})`, 135, startInfoY + 40);

          doc.font('Helvetica').text(`Puntaje BiomÃ©trico:`, 320, startInfoY + 10);
          const scoreColor = matchScore >= 60 ? '#27ae60' : '#c0392b';
          doc.fillColor(scoreColor).font('Helvetica-Bold').text(`${matchScore}/100 (${matchScore >= 60 ? 'VERIFICADO' : 'NO COINCIDE'})`, 425, startInfoY + 10);

          // Table Header
          let tableY = 180;
          doc.rect(40, tableY, 515, 22).fill('#0066cc');
          doc.fillColor('#ffffff').fontSize(9).font('Helvetica-Bold');
          doc.text('No.', 45, tableY + 6, { width: 30, align: 'center' });
          doc.text('CÃ³digo Producto (GEO)', 80, tableY + 6, { width: 130 });
          doc.text('DescripciÃ³n', 215, tableY + 6, { width: 250 });
          doc.text('Cantidad', 470, tableY + 6, { width: 75, align: 'center' });

          // Table Rows
          tableY += 22;
          doc.fillColor('#333333').font('Helvetica');
          if (hseItems && hseItems.length > 0) {
            hseItems.forEach((item, idx) => {
              const rowBg = idx % 2 === 0 ? '#ffffff' : '#f8f9fa';
              doc.rect(40, tableY, 515, 20).fillAndStroke(rowBg, '#dee2e6');
              doc.fillColor('#333333');
              doc.text(String(idx + 1), 45, tableY + 5, { width: 30, align: 'center' });
              doc.font('Helvetica-Bold').text(String(item.geo || ''), 80, tableY + 5, { width: 130 });
              doc.font('Helvetica').text(String(item.es || item.en || '-'), 215, tableY + 5, { width: 250, ellipsis: true });
              doc.font('Helvetica-Bold').text(String(item.qty || 0), 470, tableY + 5, { width: 75, align: 'center' });
              tableY += 20;
            });
          } else {
            doc.rect(40, tableY, 515, 20).fillAndStroke('#ffffff', '#dee2e6');
            doc.text('Sin Ã­tems especificados', 45, tableY + 5, { align: 'center', width: 505 });
            tableY += 20;
          }

          // Fingerprint & Signature Block
          const sigY = Math.max(tableY + 25, 450);
          doc.rect(40, sigY, 515, 170).fillAndStroke('#ffffff', '#cccccc');

          doc.fillColor('#0066cc').fontSize(11).font('Helvetica-Bold')
            .text('FIRMA BIOMÃ‰TRICA DE RECEPCIÃ“N', 40, sigY + 12, { align: 'center', width: 515 });

          // If fingerprint image base64 is present, draw image
          let imgDrawn = false;
          if (row.fingerprint_base64 && String(row.fingerprint_base64).length > 50) {
            try {
              let cleanBase64 = String(row.fingerprint_base64);
              const commaIdx = cleanBase64.indexOf(',');
              if (commaIdx !== -1) {
                cleanBase64 = cleanBase64.substring(commaIdx + 1);
              }
              const imgBuf = Buffer.from(cleanBase64, 'base64');
              doc.image(imgBuf, 252, sigY + 30, { fit: [90, 80], align: 'center' });
              imgDrawn = true;
            } catch (imgErr) {
              console.warn('[processPendingHSEPDFs] Could not embed fingerprint image:', imgErr.message);
            }
          }

          const workerTextY = imgDrawn ? sigY + 115 : sigY + 50;
          doc.fillColor('#333333').fontSize(9).font('Helvetica-Bold')
            .text(`Receptor: ${workerName}  |  RUT/ID: ${workerId}`, 40, workerTextY, { align: 'center', width: 515 });

          doc.fillColor('#666666').fontSize(8).font('Helvetica')
            .text('Por medio de mi huella digital, confirmo la recepciÃ³n conforme de elementos de protecciÃ³n personal (EPP).', 40, workerTextY + 16, { align: 'center', width: 515 })
            .text('CONFORME LA LEY VIGENTE - ArtÃ­culo 184 del CÃ³digo del Trabajo, Ley NÂ°16.744 y D.S. NÂ°594.', 40, workerTextY + 28, { align: 'center', width: 515 });

          doc.on('end', () => {
            generatedPdfBuf = Buffer.concat(chunks);
            resolve();
          });
          doc.on('error', reject);
          doc.end();
        });

        // Upload to R2 (await so Workers never drop the upload before completion)
        if (r2 && generatedPdfBuf) {
          await r2.put(r2Key, generatedPdfBuf, {
            httpMetadata: {
              contentType: 'application/pdf',
              contentDisposition: `attachment; filename="${fileName}"`,
            },
          });
        }

        // Store file metadata in D1 so GET /api/v1/files/:fileId/download can serve it
        const fileStmt = await db.prepare(`
          INSERT INTO files (id, original_name, r2_key, content_type, size, category, uploaded_by)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        await fileStmt.bind(fileId, fileName, r2Key, 'application/pdf', generatedPdfBuf ? generatedPdfBuf.length : 0, 'hse-receipts', user ? user.userId : null).run();

        // Update database with pdf_url and status = DONE
        await exec(db, `
          UPDATE hse_signatures
          SET pdf_url = ?, status = 'DONE'
          WHERE id = ?
        `, [pdfUrl, row.id]);

        processed++;
        console.log(`[processPendingHSEPDFs] Successfully created PDF for movement ${movementId}: ${pdfUrl}`);
      } catch (err) {
        console.error(`[processPendingHSEPDFs] Failed for ${movementId}:`, err);
        await exec(db, `UPDATE hse_signatures SET status = 'ERROR' WHERE id = ?`, [row.id]);
      }
    }

    return { success: true, processed };
  };
// Names that are recognized but not implemented yet. The client receives
// Names that are recognized but not implemented yet. The client receives
// { __legacy: true } and degrades gracefully; unknown names get a 404.
//
// The remaining gaps all require an external integration that this API does
// not provide yet: Microsoft Graph / SendGrid email, Google Drive, R2 object
// storage, or PDF text extraction. They are listed here so the client gets a
// clean "not supported" signal instead of a 404.
const KNOWN_UNIMPLEMENTED = new Set([
  // Email / Microsoft Graph
  'dispatchEmailWithProvider',
  'testMailReadWriteCapability', 'testSendEmailViaGraph',
  'testSendThreadReply', 'testSendThreadSeed', 'getUiLastReceivedEmail',
  // Drive / file export
  'master_ExportToDrive',
  // PDF / invoice import
  'extractInvoicePDFText', 'saveImportedInvoice',
  // Bulk PO compilation (Drive spreadsheet export)
  'processAndSaveBulkPO',
  // uploadQuoteAttachment is now implemented above
]);

router.post('/:fn', authenticateToken, async (req, res) => {
  const fn = req.params.fn;
  try {
    if (Object.prototype.hasOwnProperty.call(IMPLEMENTED, fn)) {
      const db = req.app.locals.db;
      const value = await IMPLEMENTED[fn](db, (req.body && req.body.args) || [], req.user, req.app.locals.r2, req.app.locals);
      return res.json(value);
    }
    if (KNOWN_UNIMPLEMENTED.has(fn)) {
      console.warn(`[legacy] unimplemented GAS function called: ${fn}`);
      return res.json({ __legacy: true, fn });
    }
    console.warn(`[legacy] unknown GAS function called: ${fn}`);
    return res.status(404).json({ status: 'error', message: `Unknown server function: ${fn}` });
  } catch (err) {
    console.error(`[legacy] ${fn} error:`, err);
    res.status(500).json({ status: 'error', message: `Legacy function failed: ${fn}${err && err.message ? ' — ' + err.message : ''}` });
  }
});

module.exports = router;
module.exports.IMPLEMENTED = IMPLEMENTED;

