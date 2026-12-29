// ============================================================
// EMAIL CHIP FIELD (Gmail-style): To + Cc
// - Each email renders as a block with x to remove
// - Double-click a chip to edit it inline
// - Paste/type with comma, semicolon, space, Enter or Tab auto-creates chips
//   (fixes "user does not always use comma" issue)
// Usage: window.createEmailChipField(containerEl, initialValue)
// Returns { getValue(), getEmails(), setValue(str) }
// Value is always a clean comma-separated string for the backend.
// ============================================================
window.EMAIL_RE = /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]{2,}$/;

window.parseEmailsLoose = function(raw) {
  // Split on comma, semicolon, whitespace, newline — tolerant parser.
  // (A "Name <mail@x.com>" pair is unwrapped by the pre-pass below; this is the fallback.)
  // Unwrap "Display Name <mail@x.com>" to mail@x.com BEFORE the whitespace split
  // below, otherwise "Juan Perez <juan@x.com>" turned into bogus "Juan"/"Perez"
  // chips (red) which then blocked the send. Bare addresses are left untouched.
  const normalized = String(raw || '').replace(/(^|[,;\n\r\t\s>"'])[^<>@]*<([^<>@\s]+@[^<>\s]+)>/g, '$1$2 ');
  return String(normalized)
    .split(/[,;\s\n\r\t]+/)
    .map(function(p) {
      let s = String(p || '').trim().replace(/^["'<\(\[]+|[\]"'>\)\]]+$/g, '');
      const m = s.match(/<([^<>@\s]+@[^<>\s]+)>/);
      if (m) s = m[1];
      return s.trim();
    })
    .filter(Boolean);
};

window.createEmailChipField = function(container, initialValue) {
  if (!container) return null;
  container.classList.add('email-chip-field');
  container.innerHTML = '<div class="email-chips"></div>' +
    '<input type="text" class="email-chip-input" placeholder="Add email…" aria-label="Add email">';

  const listEl = container.querySelector('.email-chips');
  const inputEl = container.querySelector('.email-chip-input');
  let emails = [];

  const esc = function(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };

  function render() {
    listEl.innerHTML = '';
    emails.forEach(function(email, idx) {
      const valid = window.EMAIL_RE.test(email);
      const chip = document.createElement('span');
      chip.className = 'email-chip' + (valid ? '' : ' email-chip-invalid');
      chip.title = valid ? email : (email + ' — invalid email (double-click to fix)');
      chip.draggable = true;
      const label = document.createElement('span');
      label.className = 'email-chip-label';
      label.textContent = email;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'email-chip-x';
      x.setAttribute('aria-label', 'Remove ' + email);
      x.textContent = '×';
      x.onclick = function(e) { e.stopPropagation(); emails.splice(idx, 1); render(); };
      chip.appendChild(label);
      chip.appendChild(x);
      // Double-click to edit
      chip.ondblclick = function(e) {
        e.stopPropagation();
        inputEl.value = email;
        emails.splice(idx, 1);
        render();
        inputEl.focus();
      };
      // Drag-and-drop: move chip between To/CC fields
      chip.addEventListener('dragstart', function(e) {
        e.dataTransfer.setData('text/plain', email);
        e.dataTransfer.setData('text/email-chip-idx', String(idx));
        e.dataTransfer.effectAllowed = 'move';
        chip.classList.add('email-chip-dragging');
        container._dragSourceEmail = email;
        container._dragSourceChip = chip;
        window._dragSourceFieldRef = container;
      });
      chip.addEventListener('dragend', function(e) {
        chip.classList.remove('email-chip-dragging');
        container._dragSourceEmail = null;
        container._dragSourceChip = null;
        document.querySelectorAll('.email-chip-field.drag-over').forEach(function(el) {
          el.classList.remove('drag-over');
        });
      });
      listEl.appendChild(chip);
    });
    container.dataset.value = emails.join(', ');
    container.classList.toggle('has-invalid', emails.some(function(e) { return !window.EMAIL_RE.test(e); }));
  }

  function commitInput(fromBlur) {
    // If a suggestion was just picked (dropdown click), the pick() call already
    // cleared the input and added the email. Skip committing the stale partial text.
    if (fromBlur && inputEl._suppressNextCommit) {
      inputEl._suppressNextCommit = false;
      inputEl.value = '';
      return;
    }
    const parts = window.parseEmailsLoose(inputEl.value);
    if (parts.length) {
      parts.forEach(function(p) {
        if (emails.map(function(e) { return e.toLowerCase(); }).indexOf(p.toLowerCase()) === -1) emails.push(p);
      });
      inputEl.value = '';
      render();
    }
  }

  inputEl.addEventListener('keydown', function(e) {
    if (e.key === 'Enter' || e.key === 'Tab' || e.key === ',' || e.key === ';' || e.key === ' ') {
      e.preventDefault();
      // If the autocomplete just picked a suggestion (Enter on highlighted item),
      // the capture-phase handler set _suppressNextCommit and called stopImmediatePropagation,
      // so we should never reach here for that case. This guard is a safety net.
      if (!inputEl._suppressNextCommit) commitInput();
    } else if (e.key === 'Backspace' && !inputEl.value && emails.length) {
      emails.pop();
      render();
    }
  });
  inputEl.addEventListener('blur', function() { commitInput(true); });
  inputEl.addEventListener('paste', function() { setTimeout(commitInput, 0); });
  container.addEventListener('click', function() { inputEl.focus(); });

  // Drag-and-drop: allow dropping chips from other To/CC fields into this one
  container.addEventListener('dragover', function(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    container.classList.add('drag-over');
  });
  container.addEventListener('dragenter', function(e) {
    e.preventDefault();
    container.classList.add('drag-over');
  });
  container.addEventListener('dragleave', function(e) {
    if (!container.contains(e.relatedTarget)) {
      container.classList.remove('drag-over');
    }
  });
  container.addEventListener('drop', function(e) {
    e.preventDefault();
    container.classList.remove('drag-over');

    const draggedEmail = e.dataTransfer.getData('text/plain');
    const sourceField = e.dataTransfer.getData('text/email-chip-source-field');
    if (!draggedEmail) return;

    // Find the source field from our tracked drag state on any chip field
    let src = null;
    document.querySelectorAll('.email-chip-field').forEach(function(f) {
      if (f._dragSourceEmail === draggedEmail) src = f;
    });
    if (!src) {
      // Fallback: try stored reference
      src = window._dragSourceFieldRef || null;
    }
    if (!src || src === container) return; // same field or no source

    const srcApi = src._chipApi;
    const tgtApi = container._chipApi;
    if (!srcApi || !tgtApi) return;

    // Remove from source
    const srcEmails = srcApi.getEmails();
    const filtered = srcEmails.filter(function(e) { return e.toLowerCase() !== draggedEmail.toLowerCase(); });
    if (filtered.length === srcEmails.length) return; // email not found in source
    srcApi.setValue(filtered.join(', '));

    // Add to target (avoid duplicates)
    const tgtEmails = tgtApi.getEmails();
    if (tgtEmails.map(function(e) { return e.toLowerCase(); }).indexOf(draggedEmail.toLowerCase()) === -1) {
      tgtApi.setValue((tgtEmails.concat(draggedEmail)).join(', '));
    }
  });

  const api = {
    getEmails: function() { commitInput(); return emails.slice(); },
    getValue: function() { commitInput(); return emails.join(', '); },
    setValue: function(str) {
      emails = [];
      window.parseEmailsLoose(str).forEach(function(p) {
        if (emails.map(function(e) { return e.toLowerCase(); }).indexOf(p.toLowerCase()) === -1) emails.push(p);
      });
      render();
    }
  };
  api.setValue(initialValue);
  container._chipApi = api;
  return api;
};

// ============================================
// INJECT DRAG-AND-DROP CSS FOR EMAIL CHIPS
// ============================================
(function injectEmailChipDragCss() {
  if (document.getElementById('email-chip-drag-css')) return;
  const style = document.createElement('style');
  style.id = 'email-chip-drag-css';
  style.textContent = `
    .email-chip[draggable="true"] { cursor: grab; transition: opacity 0.15s, transform 0.15s; }
    .email-chip[draggable="true"]:active { cursor: grabbing; }
    .email-chip.email-chip-dragging { opacity: 0.4; transform: scale(0.95); }
    .email-chip-field.drag-over { outline: 2px dashed #0d6efd; outline-offset: 2px; background-color: #e7f1ff; border-radius: 4px; }
    .email-chip-field { transition: outline 0.15s, background-color 0.15s; }
    .email-suggest-dropdown { position: absolute; z-index: 1050; max-height: 260px; overflow-y: auto; border: 1px solid #dee2e6; border-radius: 6px; box-shadow: 0 0.5rem 1rem rgba(0,0,0,0.15); background: #fff; min-width: 280px; }
    .email-suggest-item { padding: 6px 12px; cursor: pointer; border-bottom: 1px solid #f0f0f0; transition: background-color 0.1s; }
    .email-suggest-item:last-child { border-bottom: none; }
    .email-suggest-item:hover, .email-suggest-item.highlighted { background-color: #0d6efd; color: #fff; }
    .email-suggest-item .suggest-name { font-weight: 600; }
    .email-suggest-item .suggest-email { font-size: 12px; color: #6c757d; margin-left: 8px; }
    .email-suggest-item .suggest-source { display: inline-block; font-size: 9px; padding: 1px 5px; border-radius: 3px; margin-left: 8px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.3px; }
    .email-suggest-item .suggest-source.source-graph { background-color: #cfe2ff; color: #084298; }
    .email-suggest-item .suggest-source.source-people { background-color: #d1e7dd; color: #0f5132; }
    .email-suggest-item .suggest-source.source-supplier { background-color: #fff3cd; color: #664d03; }
    .email-suggest-item:hover .suggest-email, .email-suggest-item.highlighted .suggest-email { color: #cfe5ff; }
    .email-suggest-item:hover .suggest-source, .email-suggest-item.highlighted .suggest-source { color: #fff; }
    .email-suggest-no-results { padding: 10px 12px; color: #6c757d; font-size: 13px; text-align: center; }
  `;
  document.head.appendChild(style);
})();

// ============================================
// EMAIL AUTOCOMPLETE (suggestions dropdown for chip inputs)
// ============================================

window.emailSuggestionPool = [];
window.recentEmails = [];
window.graphSuggestionsCache = {};

function debounce(fn, delay) {
  let timer = null;
  return function() {
    const ctx = this;
    const args = arguments;
    if (timer) clearTimeout(timer);
    timer = setTimeout(function() { fn.apply(ctx, args); }, delay);
  };
}

window.loadEmailSuggestionPool = function() {
  window.emailSuggestionPool = [];
  try {
    const suppliers = (window.CachedDataVal && window.CachedDataVal.suppliers) || [];
    suppliers.forEach(function(s) {
      if (!s || !s.email) return;
      const email = String(s.email).toLowerCase().trim();
      if (!email) return;
      const name = String(s.name || '').trim();
      if (!name) return;
      window.emailSuggestionPool.push({ name: name, email: email, source: 'supplier' });
    });
  } catch (e) { /* ignore */ }
  google.script.run
    .withSuccessHandler(function(people) {
      try {
        (people || []).forEach(function(p) {
          if (!p || !p.email) return;
          const email = String(p.email).toLowerCase().trim();
          if (!email) return;
          const domains = ['recondrilling.com'];
          const hasCompanyDomain = domains.some(function(d) { return email.endsWith('@' + d); });
          if (!hasCompanyDomain) return;
          const name = String(p.name || '').trim();
          if (!name) return;
          window.emailSuggestionPool.push({ name: name, email: email, source: 'people' });
        });
      } catch (e) { /* ignore */ }
    })
    .withFailureHandler(function() { /* ignore */ })
    .getPeople();
  try {
    const stored = JSON.parse(localStorage.getItem('recon_recent_emails') || '[]');
    window.recentEmails = Array.isArray(stored) ? stored.slice(0, 20) : [];
  } catch (e) { window.recentEmails = []; }
};

window.addRecentEmail = function(email, name) {
  if (!email || !String(email).trim()) return;
  const e = String(email).toLowerCase().trim();
  if (!window.EMAIL_RE.test(e)) return;
  window.recentEmails = window.recentEmails.filter(function(x) { return x.email !== e; });
  window.recentEmails.unshift({ email: e, name: String(name || '').trim() });
  if (window.recentEmails.length > 20) window.recentEmails.length = 20;
  try { localStorage.setItem('recon_recent_emails', JSON.stringify(window.recentEmails)); } catch (ex) { /* ignore */ }
};
  
window.getChipFieldValue = function(card, selector) {
  const box = card ? card.querySelector(selector) : null;
  if (!box) return '';
  if (box._chipApi) return box._chipApi.getValue();
  const input = box.querySelector ? box.querySelector('input.edit-to,input.edit-cc,.email-chip-input') : null;
  if (input) return input.value || '';
  return box.dataset ? (box.dataset.value || '') : '';
};

window.setupEmailAutocomplete = function(inputEl) {
  if (!inputEl) return;
  if (inputEl._emailAutocompleteSetup) return;
  inputEl._emailAutocompleteSetup = true;
  const dd = document.createElement('div');
  dd.className = 'email-suggest-dropdown';
  dd.style.display = 'none';
  dd.setAttribute('role', 'listbox');
  dd.setAttribute('aria-label', 'Email suggestions');
  const p = inputEl.parentNode;
  p.style.position = p.style.position || 'relative';
  p.appendChild(dd);
  let hi = -1, cur = [], gt = null, fa = null;
  const f = inputEl.closest('.email-chip-field');
  if (f && f._chipApi) fa = f._chipApi;
  function pos() {
    dd.style.position = 'absolute';
    dd.style.top = (inputEl.offsetHeight + 2) + 'px';
    dd.style.left = '0';
    dd.style.width = Math.max(280, inputEl.offsetWidth) + 'px';
    dd.style.display = 'block';
  }
  function hide() {
    dd.style.display = 'none';
    dd.innerHTML = '';
    hi = -1; cur = [];
    if (gt) { clearTimeout(gt); gt = null; }
  }
  function hl() {
    const items = dd.querySelectorAll('.email-suggest-item');
    items.forEach(function(el, i) {
      el.classList.toggle('highlighted', i === hi);
      el.setAttribute('aria-selected', i === hi ? 'true' : 'false');
    });
    if (items[hi]) items[hi].scrollIntoView({ block: 'nearest' });
  }
  function render(suggestions, idx) {
    dd.innerHTML = '';
    if (!suggestions || !suggestions.length) {
      const e = document.createElement('div');
      e.className = 'email-suggest-no-results';
      e.textContent = 'No suggestions found';
      dd.appendChild(e);
      pos();
      return;
    }
    cur = suggestions; hi = idx || 0;
    suggestions.forEach(function(s, i) {
      const item = document.createElement('div');
      item.className = 'email-suggest-item' + (i === hi ? ' highlighted' : '');
      item.setAttribute('role', 'option');
      const ns = document.createElement('span');
      ns.className = 'suggest-name';
      ns.textContent = (String(s.label || s.value || '').split('<')[0] || s.value || '').trim();
      const es = document.createElement('span');
      es.className = 'suggest-email';
      es.textContent = s.value;
      const ss = document.createElement('span');
      ss.className = 'suggest-source source-' + (s.source || 'people');
      ss.textContent = (s.source || 'people') === 'graph' ? 'Azure AD' : (s.source || 'people') === 'supplier' ? 'Supplier' : 'Company';
      item.appendChild(ns);
      item.appendChild(es);
      item.appendChild(ss);
      item.addEventListener('mouseenter', function() { hi = i; hl(); });
      // Use mousedown+preventDefault to suppress the input blur that fires before click,
      // which was causing commitInput() to create a red chip from the partial typed text.
      item.addEventListener('mousedown', function(e) { e.preventDefault(); });
      item.addEventListener('click', function(e) { e.preventDefault(); pick(s); });
      dd.appendChild(item);
    });
    pos();
  }
  function pick(s) {
    if (!s || !s.value || !fa) return;
    // Clear input and set suppress flag FIRST so that any blur/commitInput
    // triggered by focus-shift finds an empty input and skips committing.
    inputEl._suppressNextCommit = true;
    inputEl.value = '';
    const cur = fa.getEmails();
    if (cur.map(function(e) { return e.toLowerCase(); }).indexOf(s.value.toLowerCase()) === -1)
      fa.setValue(cur.concat(s.value).join(', '));
    window.addRecentEmail(s.value, (s.label || '').split('<')[0].trim());
    hide();
    inputEl.focus();
  }
  const search = debounce(function() {
    const q = inputEl.value.trim();
    if (!q) { hide(); return; }
    if (window.EMAIL_RE && window.EMAIL_RE.test(q)) { hide(); return; }
    const ql = q.toLowerCase();
    let merged = window.emailSuggestionPool.filter(function(s) {
      return s.name.toLowerCase().indexOf(ql) !== -1 || s.email.toLowerCase().indexOf(ql) !== -1;
    }).slice(0, 10);
    const rec = window.recentEmails.filter(function(s) {
      return s.email.toLowerCase().indexOf(ql) !== -1;
    }).slice(0, 5).map(function(s) {
      return { label: (s.name ? s.name + ' <' : '') + s.email + (s.name ? '>' : ''),
               value: s.email, source: 'recent' };
    });
    merged = merged.concat(rec);
    const seen = {};
    merged = merged.filter(function(s) {
      const k = (s.value || s.email || '').toLowerCase();
      if (seen[k]) return false;
      seen[k] = true;
      return true;
    });
    if (merged.length < 8 && q.length >= 2) {
      if (gt) clearTimeout(gt);
      gt = setTimeout(function() {
        try {
          google.script.run
            .withSuccessHandler(function(gr) {
              if (!gr || !Array.isArray(gr)) return;
              const ex = {};
              merged.forEach(function(s) { ex[s.value.toLowerCase()] = true; });
              gr.forEach(function(r) {
                const k = r.value.toLowerCase();
                if (!ex[k]) { merged.push(r); ex[k] = true; }
              });
              merged = merged.slice(0, 10);
              render(merged, 0);
            })
            .withFailureHandler(function() { })
            .getEmailSuggestions(q);
        } catch (e) { }
      }, 300);
    }
    render(merged, 0);
  }, 150);
  inputEl.addEventListener('input', function() { search(); });
  // Use capture:true so this fires BEFORE the chip field's keydown bubble handler.
  // This lets us set _suppressNextCommit before commitInput() runs on Enter.
  inputEl.addEventListener('keydown', function(e) {
    const items = dd.querySelectorAll('.email-suggest-item');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!items.length) return;
      hi = (hi + 1) % items.length;
      hl();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!items.length) return;
      hi = (hi - 1 + items.length) % items.length;
      hl();
    } else if (e.key === 'Enter') {
      if (hi >= 0 && hi < cur.length) {
        e.preventDefault();
        e.stopImmediatePropagation(); // stop chip field's keydown from also running
        pick(cur[hi]);
      }
    } else if (e.key === 'Escape') {
      hide();
    }
  }, true);
  inputEl.addEventListener('blur', function() { setTimeout(hide, 200); });
  inputEl.addEventListener('focus', function() { if (inputEl.value.trim()) search(); });
};
;

window.escAttr = function(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
};

// ---- Rich-text body helpers (contenteditable -> sanitized HTML sent via Graph HTML) ----
window.escapeHtml = window.escapeHtml || function(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
};
window.formatBodyForEmail = function(html) {
  // Body editor is contenteditable: keep user's bold/italic/underline/lists/line-breaks.
  // Sanitize: strip scripts, event handlers, and dangerous tags; keep basic formatting.
  const s = window.sanitizeNotesHtml(html);
  if (!s) return '';
  // Empty contenteditable typically leaves just <br> (possibly wrapped in div/p).
  // Strip all tags and check if any real text remains; if not, treat as empty.
  const textOnly = String(s).replace(/<[^>]*>/g, '').trim();
  if (!textOnly) return '';
  return '<div style="font-family: Arial, sans-serif; line-height: 1.6;">' + s + '</div>';
};
// Same sanitizer, WITHOUT the email wrapper: used when the notes are rendered
// back inside the app (draft preview) and by View/Edit Requirement.
window.sanitizeNotesHtml = function(html) {
  let s = String(html == null ? '' : html);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
  s = s.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/javascript\s*:/gi, '');
  // Remove tags outside allowlist but keep their inner text
  s = s.replace(/<\/?([a-zA-Z0-9]+)(\s[^<>]*)?>/g, function(m, tag) {
    const t = String(tag).toLowerCase();
    if (['b','strong','i','em','u','br','p','div','ul','ol','li','span','font'].indexOf(t) !== -1) return m;
    return '';
  });
  return s.trim();
};

// Notes typed in the preview "Additional Message (Body)" editor(s).
// Kept in window.draftNotes so "Save Draft" (which lives in the cart, behind
// the modal) never loses them, and so the notes can be prefilled again when a
// draft is re-opened.
window.collectPreviewNotes = function() {
  let html = '';
  document.querySelectorAll('#emailPreview .edit-body-rich').forEach(function(el) {
    const chunk = String(el.innerHTML || '').trim();
    if (!chunk) return;
    html += (html ? '<br>' : '') + chunk;
  });
  if (!html) html = String(window.draftNotes || '');
  window.draftNotes = html;
  return html;
};
window.execBodyCmd = function(btn, cmd) {
  const card = btn ? btn.closest('.shipment-group') : null;
  const ed = card ? card.querySelector('.edit-body-rich') : null;
  if (!ed) return;
  ed.focus();
  try { document.execCommand(cmd, false, null); } catch (e) {}
};

// Global map to hold live stock quantities fetched from the backend
window.liveStockMap = window.liveStockMap || {};

// Per-site Min/Max overlay: { geo: { min, max } } (includes global fallback)
window.siteMinMaxMap = window.siteMinMaxMap || {};

window.getMinMaxForProduct = function(geo) {
  const key = String(geo || "").trim();
  if (window.siteMinMaxMap && Object.prototype.hasOwnProperty.call(window.siteMinMaxMap, key)) {
    return window.siteMinMaxMap[key] || { min: 0, max: 0 };
  }
  // Fallback to the product's global min/max from the inventory cache
  const prod = (window.fullInventory || []).find(function(p) { return String(p.geo) === key; });
  return { min: (prod && Number(prod.min)) || 0, max: (prod && Number(prod.max)) || 0 };
};

// Suggested qty so that site stock + qty reaches Max (falls back to Min if no Max defined)
window.suggestedQtyFor = function(geo) {
  const mm = window.getMinMaxForProduct(geo);
  const min = Number(mm.min) || 0;
  const max = Number(mm.max) || 0;
  const stock = Number(window.liveStockMap && window.liveStockMap[geo]) || 0;
  let base = 1;
  if (max > 0) {
    base = Math.max(1, max - stock);
  } else if (min > 0) {
    base = Math.max(1, min - stock);
  }
  return base;
};

// True if the resulting site stock after requisition would be below the site Min
window.isBelowMin = function(geo, qty) {
  const mm = window.getMinMaxForProduct(geo);
  const min = Number(mm.min) || 0;
  if (min <= 0) return false;
  const req = Number(qty) || 0;
  const stock = Number(window.liveStockMap && window.liveStockMap[geo]) || 0;
  return (stock + req) < min;
};

// True if the resulting site stock after requisition would exceed the site Max
window.isBeyondMax = function(geo, qty) {
  const mm = window.getMinMaxForProduct(geo);
  const max = Number(mm.max) || 0;
  if (max <= 0) return false;
  const req = Number(qty) || 0;
  const stock = Number(window.liveStockMap && window.liveStockMap[geo]) || 0;
  return (stock + req) > max;
};

window.processSearch = function() {
  const query = document.getElementById('itemSearch').value.toLowerCase().trim();
  const tbody = document.getElementById('searchResults');
  
  if (!tbody) return;
  if (!query || query.length < 2) { tbody.innerHTML = ''; return; }

  // Split into individual terms (ignore empty parts from extra spaces)
  const terms = query.split(/\s+/).filter(t => t.length > 0);

  // Search the global background-synced inventory
  const matches = (window.fullInventory || []).filter(i => {
    const haystack = (String(i.geo) + " " + String(i.pn) + " " + String(i.en || "") + " " + String(i.es || "")).toLowerCase();
    // Every search term must appear somewhere in the item text
    return terms.every(term => haystack.includes(term));
  }).slice(0, 15);

  if (matches.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted">${getI18nText('no_items_found')}</td></tr>`;
    return;
  }

  tbody.innerHTML = matches.map(i => {
    // RESTORED: Live stock lookup integration
    const liveStock = (window.liveStockMap && Object.prototype.hasOwnProperty.call(window.liveStockMap, i.geo)) ? window.liveStockMap[i.geo] : 0;
    const mm = window.getMinMaxForProduct(i.geo);
    const suggest = window.suggestedQtyFor(i.geo);
    const minTxt = mm && Number(mm.min) > 0 ? `Min ${mm.min}` : '';
    const maxTxt = mm && Number(mm.max) > 0 ? `Max ${mm.max}` : '';
    const mmLine = (minTxt || maxTxt)
      ? `<div class="small text-muted">${minTxt}${minTxt && maxTxt ? ' / ' : ''}${maxTxt} · Sugg ${suggest}</div>`
      : '';

    return `
    <tr>
      <td data-label="Geo" class="fw-bold text-primary">${i.geo}</td>
      <td data-label="P/N">${i.pn}</td>
      <td data-label="Description"><small>${i.es || i.en}</small>${mmLine ? mmLine : ''}</td>
      <td data-label="Stock" id="stock_${i.geo}" class="${liveStock > 0 ? 'text-success' : 'text-danger'} fw-bold">${liveStock}</td>
      <td data-label="Qty"><input type="number" id="q_${i.id}" value="${suggest}" class="form-control form-control-sm" style="width:60px"></td>
      <td data-label="Add"><button class="btn btn-sm btn-primary" onclick="window.addItemToCart('${i.id}')"><i class="bi bi-plus"></i></button></td>
    </tr>`;
  }).join('');
};

window.refreshLiveStock = function() {
  const siteSelect = document.getElementById('siteSelect');
  const selectedSite = siteSelect ? siteSelect.value : '';

  // Keep the SubArea selector in sync with the chosen site
  if (typeof window.updateSubAreaDropdown === 'function') window.updateSubAreaDropdown();

  // Re-render the cart (per-item notes columns, min/max warnings, stock badges)
  if (typeof window.updateCartUI === 'function') {
    try { window.updateCartUI(); } catch (e) {}
  }

  if (!selectedSite) {
    window.liveStockMap = {};

    const searchBox = document.getElementById('itemSearch');
    if (searchBox && searchBox.value.trim().length >= 2) {
      window.processSearch();
    }
    return;
  }

  google.script.run
    .withSuccessHandler(function(liveData) {
      // Always replace the stock map
      window.liveStockMap = liveData || {};

      // Also fetch the per-site min/max overlay for suggestion + warnings
      google.script.run
        .withSuccessHandler(function(mm) {
          window.siteMinMaxMap = mm || {};
          const searchBox = document.getElementById('itemSearch');
          if (searchBox && searchBox.value.trim().length >= 2) {
            window.processSearch();
          }
        })
        .withFailureHandler(function(err) {
          console.warn("Failed to load site Min/Max:", err);
        })
        .getSiteMinMaxMap(selectedSite);

      // Re-render search results so all stock values refresh
      const searchBox = document.getElementById('itemSearch');
      if (searchBox && searchBox.value.trim().length >= 2) {
        window.processSearch();
      }

      console.log("🔄 Live stock map updated for site:", selectedSite);
    })
    .withFailureHandler(function(err) {
      console.error("Failed to refresh live stock:", err);
    })
    .getLiveStockMap(selectedSite);
};

// ============================================
// SUB AREA SELECTOR (visible only for "Workshop" site)
// Data source: getValidationData() -> Validation sheet Col V (SubArea) /
// Col W (Emails SubArea). SubAreas belong to the Workshop site.
// ============================================
window.updateSubAreaDropdown = function(selectedSubArea) {
  const wrap = document.getElementById('subAreaWrap');
  const sel = document.getElementById('subAreaSelect');
  const siteSelect = document.getElementById('siteSelect');
  if (!wrap || !sel) return;

  const site = siteSelect ? String(siteSelect.value || '').trim() : '';

  // Only expose the SubArea selector when the Workshop site is selected
  if (site.toLowerCase() !== 'workshop') {
    wrap.classList.add('d-none');
    sel.value = '';
    const numberInput = document.getElementById('subAreaNumberInput');
    if (numberInput) numberInput.value = '';
    return;
  }

  const populate = function(subAreas) {
    const options = (subAreas || [])
      .filter(function(sa) {
        return sa && String(sa.site || '').trim().toLowerCase() === site.toLowerCase();
      })
      .map(function(sa) {
        const name = String(sa.name || '').replace(/"/g, '&quot;');
        const emailHidden = sa && sa.email
          ? ` data-subarea-email="${String(sa.email).replace(/"/g, '&quot;')}"`
          : '';
        return `<option value="${name}"${emailHidden}>${name}</option>`;
      })
      .join('');
    sel.innerHTML = `<option value="" data-i18n="sub_area_placeholder">-- Select Sub Area --</option>` + options;
    wrap.classList.remove('d-none');
    sel.value = selectedSubArea || '';
    const numberInput = document.getElementById('subAreaNumberInput');
    if (numberInput) numberInput.value = '';
  };

  if (window.CachedDataVal && Array.isArray(window.CachedDataVal.subAreas)) {
    populate(window.CachedDataVal.subAreas);
  } else {
    google.script.run
      .withSuccessHandler(function(data) {
        window.CachedDataVal = data || {};
        populate((data && data.subAreas) || []);
        if (typeof updateUI === 'function') updateUI();
      })
      .withFailureHandler(function(err) {
        console.warn("Failed to load Sub Areas:", err);
      })
      .getValidationData();
  }
};


// ============================================
// SOLICITATED BY SELECTOR
// Data source: People sheet via getPeople() (InvMovGS.js),
// same pattern as loadPeopleCache() in InvMovJS.html.
// Only active people are listed; defaults to the logged-in user.
// ============================================
window.loadSolicitedByOptions = function() {
  const sel = document.getElementById('solicitedBySelect');
  if (!sel) return;

  const populate = function(people) {
    const active = (people || []).filter(function(p) {
      return p && p.name && (p.active === true || String(p.active).toUpperCase() === "TRUE");
    });

    // Rebuild options (destroy any previous Choices instance first, same
    // pattern as buildPeopleSelect() in InvMovJS.html)
    if (sel.choicesInstance) {
      sel.choicesInstance.destroy();
      sel.choicesInstance = null;
    }
    const options = active.map(function(p) {
      const name = String(p.name).replace(/"/g, '&quot;');
      return '<option value="' + name + '">' + name + '</option>';
    }).join('');
    sel.innerHTML = '<option value="">-- Select Solicitated By --</option>' + options;

    // Enhance as searchable combobox.
    // Choices' internal Fuse search is order-sensitive ("john smi" would NOT
    // match "Smith, John"), so we neutralize it (threshold 1 = pass-through)
    // and do our own filtering on the 'search' event: the typed text is split
    // into tokens and EVERY token must appear ANYWHERE in the name, so
    // "jo smi" finds both "John Smith" and "Smithson, John" (partial + in-between).
    if (typeof Choices !== 'undefined') {
      sel.choicesInstance = new Choices(sel, {
        searchEnabled: true,
        itemSelectText: '',
        shouldSort: false,
        placeholder: true,
        searchPlaceholderValue: 'Search person...',
        noResultsText: 'No person found',
        fuseOptions: { includeScore: true, threshold: 1 } // pass-through; filtering done below
      });

      const setPeopleChoices = function(list) {
        sel.choicesInstance.setChoices(
          [{ value: '', label: '-- Select Solicitated By --', placeholder: true }].concat(
            list.map(function(p) {
              return { value: String(p.name), label: String(p.name) };
            })
          ),
          'value', 'label', true
        );
      };

      if (!sel._solicitedSearchBound) {
        sel._solicitedSearchBound = true;
        sel.addEventListener('search', function(e) {
          if (!sel.choicesInstance) return;
          const query = e && e.detail ? e.detail.value : '';
          const tokens = String(query || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
          const filtered = !tokens.length ? active : active.filter(function(p) {
            const hay = String(p.name || '').toLowerCase();
            return tokens.every(function(t) { return hay.indexOf(t) !== -1; });
          });
          setPeopleChoices(filtered);
        });
      }
    }

    // Default to the current logged-in user when present in the list
    const user = window.currentUser || JSON.parse(localStorage.getItem('recon_user_secure'));
    if (user && user.name && active.some(function(p) { return String(p.name) === String(user.name); })) {
      if (sel.choicesInstance) {
        sel.choicesInstance.setChoiceByValue(user.name);
      } else {
        sel.value = user.name;
      }
    }
  };

  if (window.solicitedByPeople && window.solicitedByPeople.length) {
    populate(window.solicitedByPeople);
    return;
  }

  google.script.run
    .withSuccessHandler(function(people) {
      window.solicitedByPeople = people || [];
      populate(window.solicitedByPeople);
    })
    .withFailureHandler(function(err) {
      console.warn("Failed to load People for Solicitated By:", err);
    })
    .getPeople();
};

// Resolves "Solicitated By" from the dropdown, falling back to the logged-in user
window.getSolicitedBy = function(user) {
  const sel = document.getElementById('solicitedBySelect');
  const chosen = sel ? String(sel.value || '').trim() : '';
  if (chosen) return chosen;
  return (user && user.name) ? user.name : "User";
};

// isWorkshopSite() is still used by the SubArea selector below (Workshop only).
// Per-item notes however are available for EVERY site:
//   "Item Notes"     -> internal (requirement email + PDF)
//   "Supplier Notes" -> printed in the supplier RFQ (quote request) email.
window.isWorkshopSite = function() {
  const siteSelect = document.getElementById('siteSelect');
  return siteSelect ? String(siteSelect.value || '').trim().toLowerCase() === 'workshop' : false;
};

// Computes per-row Min/Max status and warning markup for a cart item.
function getCartRowMinMaxState(geo, qty) {
  const belowMin = window.isBelowMin ? window.isBelowMin(geo, qty) : false;
  const beyondMax = window.isBeyondMax ? window.isBeyondMax(geo, qty) : false;
  const rowClass = beyondMax ? 'table-danger' : (belowMin ? 'table-warning' : '');
  const warningIcon = beyondMax
    ? ' <i class="bi bi-exclamation-octagon-fill text-danger" title="' + (getI18nText('minmax_beyond_max_title') || 'Exceeds Maximum') + '"></i>'
    : (belowMin ? ' <i class="bi bi-exclamation-triangle text-warning" title="' + getI18nText('minmax_below_min_warn') + '"></i>' : '');
  const overMaxBadge = beyondMax
    ? ' <span class="badge bg-danger ms-1" style="font-size:9px">OVER MAX</span>'
    : '';
  return { rowClass, warningIcon, overMaxBadge };
}

// Updates Min/Max styling and badges for a single cart row without stealing input focus.
window.syncCartRowMinMaxUI = function(idx) {
  const c = window.cart && window.cart[idx];
  if (!c) return;
  const state = getCartRowMinMaxState(c.geo, c.qty);
  const row = document.getElementById('cartRow_' + idx);
  if (row) {
    row.classList.remove('table-danger', 'table-warning');
    if (state.rowClass) row.classList.add(state.rowClass);
  }
  const warnEl = document.getElementById('cartWarn_' + idx);
  if (warnEl) warnEl.innerHTML = state.warningIcon;
  const overEl = document.getElementById('cartOverMax_' + idx);
  if (overEl) overEl.innerHTML = state.overMaxBadge;
};

// Updates one cart row's quantity without re-rendering (keeps typing focus).
window.setCartItemQty = function(idx, rawValue, commitBlur, inputEl) {
  window.cart = window.cart || [];
  const c = window.cart[idx];
  if (!c) return;
  const parsed = parseInt(rawValue, 10);
  if (!isNaN(parsed) && parsed >= 1) {
    c.qty = parsed;
    window.syncCartRowMinMaxUI(idx);
  } else if (commitBlur && inputEl) {
    inputEl.value = Math.max(1, parseInt(c.qty, 10) || 1);
  }
};

// Adjusts one cart row's quantity by delta (+1/-1) with a minimum of 1.
window.adjustCartItemQty = function(idx, delta) {
  window.cart = window.cart || [];
  const c = window.cart[idx];
  if (!c) return;
  const current = Math.max(1, parseInt(c.qty, 10) || 1);
  const next = Math.max(1, current + (parseInt(delta, 10) || 0));
  c.qty = next;
  const inputEl = document.getElementById('cartQtyInput_' + idx);
  if (inputEl) inputEl.value = next;
  window.syncCartRowMinMaxUI(idx);
};

// Updates one cart row's internal item note without re-rendering (keeps typing focus).
window.setCartItemNotes = function(idx, value) {
  window.cart = window.cart || [];
  if (window.cart[idx]) window.cart[idx].itemNotes = String(value == null ? '' : value);
};

// Updates one cart row's supplier-facing note without re-rendering. This is the
// note that travels to the supplier inside the RFQ (quote request) email.
window.setCartSupplierNotes = function(idx, value) {
  window.cart = window.cart || [];
  if (window.cart[idx]) window.cart[idx].supplierNotes = String(value == null ? '' : value);
};


// ============================================
// ITEM IMAGE ATTACHMENTS (Create Req cart)
// --------------------------------------------
// Each cart line can carry one or more photos, attached with the paperclip icon
// in its own "Images" column.
//
// Photos are uploaded to Drive the MOMENT they are picked (not at submit time)
// so the Ordenes "Item Images" cell only ever holds Drive URLs and the
// processMassOrders payload stays small. Trade-off: a cart that is abandoned
// (never submitted) leaves its photos as orphan files in Req/<Site>/Images.
//
// Model: cart item carries `images: [{ url, name }]`. The Ordenes cell stores
// them comma-separated ("url1, url2") - a Drive URL never contains a comma, so
// the cell is unambiguous and readable straight from the sheet.
// ============================================

window.reqImageMaxDim = 1600;                 // downscale ceiling (longest side, px)
window.reqImageMaxQuality = 0.75;             // JPEG re-encode quality
window.reqImageMaxBytes = 10 * 1024 * 1024;   // raw file cap (10 MB)
window.reqImageMaxFilesPerItem = 8;           // per line item
window.reqImageMaxFilesPerCall = 8;           // per server round-trip (matches server cap)
window.reqImageUploading = {};                // idx -> true while an upload is in flight

// Current site (used as the Drive folder for the uploaded photos).
window.getCurrentSite = function() {
  const siteSelect = document.getElementById('siteSelect');
  return siteSelect ? String(siteSelect.value || '').trim() : '';
};

// Ensures every cart item has an `images` array (legacy rows / loaded drafts).
window.ensureCartImages = function() {
  window.cart = window.cart || [];
  window.cart.forEach(function(c) {
    if (!Array.isArray(c.images)) c.images = [];
  });
  return window.cart;
};

// Normalizes anything stored in `item.images` (array of {url,name}, array of
// strings, or the comma-separated cell string read back from Ordenes) into the
// canonical array of {url, name} objects.
window.normalizeCartImages = function(raw) {
  let list = [];
  if (!raw) return list;
  if (typeof raw === 'string') list = raw.split(/\s*,\s*/);
  else if (Array.isArray(raw)) list = raw;
  const out = [];
  const seen = {};
  list.forEach(function(im) {
    if (!im) return;
    const rawUrl = (typeof im === 'string') ? im : String(im.url || '');
    const url = String(rawUrl).trim();
    if (!/^https?:\/\//i.test(url)) return;   // never keep data:/base64 blobs
    if (seen[url]) return;                    // same photo twice -> one thumbnail
    seen[url] = true;
    const name = (typeof im === 'string') ? '' : String(im.name || '');
    out.push({ url: url, name: name });
  });
  return out;
};

// Client twin of reqDriveFileId_ (Código.js): extracts the Drive file ID from a
// stored "Item Images" URL (file/d/ID/view, open?id=ID, thumbnail endpoint).
window.reqDriveFileId_ = function(url) {
  const u = String(url || '').trim();
  if (!u) return '';
  let m = u.match(/\/file\/d\/([-\w]{10,})/i);
  if (m && m[1]) return m[1];
  m = u.match(/[?&](?:id|ids)=([-\w]{10,})/i);
  return (m && m[1]) ? m[1] : '';
};

// <img src> for a stored Drive URL. file.getUrl() serves the HTML "view" page,
// not image bytes, so a raw view URL in an <img> ALWAYS renders as a broken
// image. The Drive thumbnail endpoint returns actual image bytes for any
// link-shared image file (uploads set ANYONE_WITH_LINK -> VIEW) — the same
// endpoint the server-side requirement email already uses (buildHtmlTable).
window.reqDriveThumbUrl_ = function(url) {
  const id = window.reqDriveFileId_(url);
  return id ? ('https://drive.google.com/thumbnail?id=' + id + '&sz=w200') : String(url || '');
};

// Inline onerror fallback for item-image thumbnails: retry once through the
// uc?export=view endpoint, then hide quietly instead of showing a broken icon.
window.reqDriveImgOnerror_ = function(url) {
  const id = window.reqDriveFileId_(url);
  if (!id) return '';
  const alt = 'https://drive.google.com/uc?export=view&id=' + id;
  return " onerror=\"if(this.dataset.fb){this.style.visibility='hidden';}else{this.dataset.fb='1';this.src='" + alt + "';}\"";
};

// Reads an image file, downscales it to a sane max dimension and re-encodes it
// as JPEG. Same approach as rfqCompressImageToJpeg_ (RFQJS.html) so the photo
// pipeline behaves identically across the app.
window.reqCompressImageToJpeg_ = function(file, maxDim, quality) {
  maxDim = maxDim || window.reqImageMaxDim;
  quality = quality || window.reqImageMaxQuality;
  return new Promise(function(resolve, reject) {
    try {
      const reader = new FileReader();
      reader.onload = function() {
        try {
          const img = new Image();
          img.onload = function() {
            try {
              const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
              const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
              const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
              const canvas = document.createElement('canvas');
              canvas.width = w;
              canvas.height = h;
              canvas.getContext('2d').drawImage(img, 0, 0, w, h);
              resolve(canvas.toDataURL('image/jpeg', quality));
            } catch (e) { reject(e); }
          };
          img.onerror = function() { reject(new Error('image decode failed')); };
          img.src = reader.result;
        } catch (e) { reject(e); }
      };
      reader.onerror = function() { reject(new Error('file read failed')); };
      reader.readAsDataURL(file);
    } catch (e) { reject(e); }
  });
};

// Opens the OS file picker for one cart line.
window.pickCartImages = function(idx) {
  const input = document.getElementById('cartImgInput_' + idx);
  if (input) input.click();
};

// Compress + upload the picked files for one cart line. Bound to the onchange of
// the per-row hidden <input type="file" multiple>.
window.handleCartImagesSelected = function(idx, input) {
  const files = input && input.files ? Array.prototype.slice.call(input.files) : [];
  if (input) input.value = '';              // allow re-picking the same file
  if (!files.length) return;

  window.ensureCartImages();
  const item = window.cart[idx];
  if (!item) return;

  const existing = window.normalizeCartImages(item.images).length;
  const room = window.reqImageMaxFilesPerItem - existing;
  if (room <= 0) {
    Swal.fire(getI18nText('msg_warning') || 'Warning',
      (getI18nText('img_max_files') || 'Maximum {max} images per item.')
        .replace('{max}', window.reqImageMaxFilesPerItem), 'warning');
    return;
  }

  // Validate BEFORE compressing: reject non-images and oversized files up front.
  const accepted = [];
  let skipped = 0;
  files.forEach(function(f) {
    const isImg = /^image\//i.test(String(f.type || '')) ||
                  /\.(png|jpe?g|webp|gif|bmp)$/i.test(String(f.name || ''));
    if (!isImg) return;
    if (f.size > window.reqImageMaxBytes) { skipped++; return; }
    accepted.push(f);
  });
  if (skipped) {
    Swal.fire(getI18nText('msg_warning') || 'Warning',
      (getI18nText('img_too_large') || '{n} file(s) skipped: maximum 10 MB each.')
        .replace('{n}', skipped), 'warning');
  }
  if (!accepted.length) return;

  const take = accepted.slice(0, room);
  if (accepted.length > room) {
    Swal.fire(getI18nText('msg_warning') || 'Warning',
      (getI18nText('img_max_files') || 'Maximum {max} images per item.')
        .replace('{max}', window.reqImageMaxFilesPerItem), 'warning');
  }

  // Guard against a second upload on the same line while one is in flight.
  if (window.reqImageUploading[idx]) return;
  window.reqImageUploading[idx] = true;
  window.renderCartImagesCell(idx);          // shows the spinner placeholder

  // Compress sequentially (parallel canvas work on a phone photo set is heavy),
  // then upload in batches that respect the server's per-call file cap.
  const payloads = [];
  const compressOne = function(pos) {
    if (pos >= take.length) return Promise.resolve(payloads);
    return window.reqCompressImageToJpeg_(take[pos]).then(function(dataUrl) {
      payloads.push({
        name: take[pos].name,
        mimeType: 'image/jpeg',
        base64: (dataUrl.split(',')[1] || '')
      });
      return compressOne(pos + 1);
    });
  };

  const uploadBatch = function(off) {
    const batch = payloads.slice(off, off + window.reqImageMaxFilesPerCall);
    return new Promise(function(resolve) {
      google.script.run
        .withSuccessHandler(function(res) {
          if (res && res.success && Array.isArray(res.urls) && res.urls.length) {
            // Re-read from the live cart each time: a concurrent edit (another
            // batch landing, a removal) must not be clobbered by a stale copy.
            const cur = window.normalizeCartImages(
              (window.cart[idx] || {}).images
            );
            res.urls.forEach(function(u, i) {
              cur.push({ url: u, name: (batch[i] && batch[i].name) || '' });
            });
            if (window.cart[idx]) window.cart[idx].images = cur;
          } else {
            Swal.fire(getI18nText('msg_error'),
              (res && res.error) || getI18nText('msg_error'), 'error');
          }
          resolve();
        })
        .withFailureHandler(function(err) {
          Swal.fire(getI18nText('msg_error'), String(err), 'error');
          resolve();
        })
        .uploadRequirementItemImages({ site: window.getCurrentSite(), files: batch });
    }).then(function() {
      const next = off + window.reqImageMaxFilesPerCall;
      return next < payloads.length ? uploadBatch(next) : null;
    });
  };

  compressOne(0)
    // NOTE: .then() would pass the resolved `payloads` array into uploadBatch as
    // `off`, and payloads.slice(array, array + 8) coerces to slice(0, 0) -> an
    // empty batch -> the server would reject with "No file content provided."
    // Always start at index 0 explicitly.
    .then(function() { return uploadBatch(0); })
    .catch(function(err) {
      Swal.fire(getI18nText('msg_error'),
        String(err && err.message ? err.message : err), 'error');
    })
    .then(function() {
      delete window.reqImageUploading[idx];
      // Re-render ONLY this row's cell so typing in the notes fields is not
      // interrupted (a full updateCartUI() would steal the input focus).
      window.renderCartImagesCell(idx);
    });
};

// Removes ONE image from a cart line (the x on a thumbnail).
window.removeCartImage = function(idx, url) {
  window.ensureCartImages();
  const item = window.cart[idx];
  if (!item) return;
  const target = String(url || '').trim();
  item.images = window.normalizeCartImages(item.images).filter(function(im) {
    return im.url !== target;
  });
  window.renderCartImagesCell(idx);
};

// Removes every image from a cart line.
window.removeAllCartImages = function(idx) {
  window.ensureCartImages();
  if (window.cart[idx]) window.cart[idx].images = [];
  window.renderCartImagesCell(idx);
};

// Renders the thumbnail strip + paperclip button for one cart row.
window.renderCartImagesCell = function(idx) {
  const td = document.getElementById('cartImgCell_' + idx);
  if (!td) return;
  window.ensureCartImages();
  const item = window.cart[idx];
  const images = window.normalizeCartImages(item ? item.images : []);
  const busy = !!window.reqImageUploading[idx];

  const esc = function(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };
  const jsArg = function(s) { return esc(s).replace(/\\/g, '\\\\'); };

  const thumbs = images.map(function(im) {
    const u = esc(im.url);
    const label = esc(im.name || 'image');
    // Drive view URLs are HTML pages, so <img> must point at the thumbnail
    // endpoint (see window.reqDriveThumbUrl_); the anchor keeps the full file.
    const thumb = esc(window.reqDriveThumbUrl_(im.url));
    const onerr = window.reqDriveImgOnerror_(im.url);
    return '<span class="cart-img-thumb">' +
      '<a href="' + u + '" target="_blank" rel="noopener" title="' + label + '">' +
        '<img src="' + thumb + '" alt="' + label + '" loading="lazy"' + onerr + '>' +
      '</a>' +
      '<button type="button" class="cart-img-x" title="' + esc(getI18nText('img_remove') || 'Remove image') + '" ' +
        'onclick="window.removeCartImage(' + idx + ',\'' + jsArg(im.url) + '\')">&times;</button>' +
      '</span>';
  }).join('');

  td.innerHTML =
    '<div class="cart-img-wrap">' + thumbs +
      (busy ? '<span class="spinner-border spinner-border-sm text-muted" title="Uploading..."></span>' : '') +
      '<button type="button" class="btn btn-sm btn-outline-secondary cart-img-btn" ' +
        'onclick="window.pickCartImages(' + idx + ')" ' +
        'title="' + esc(getI18nText('img_add') || 'Attach image(s)') + '">' +
        '<i class="bi bi-paperclip"></i>' +
        (images.length ? '<span class="cart-img-count">' + images.length + '</span>' : '') +
      '</button>' +
      (images.length
        ? '<button type="button" class="btn btn-sm btn-outline-danger cart-img-clear" ' +
          'onclick="window.removeAllCartImages(' + idx + ')" ' +
          'title="' + esc(getI18nText('img_remove_all') || 'Remove all images') + '">' +
          '<i class="bi bi-x-lg"></i></button>'
        : '') +
    '</div>' +
    '<input type="file" id="cartImgInput_' + idx + '" class="d-none" multiple ' +
      'accept="image/*" onchange="window.handleCartImagesSelected(' + idx + ', this)">';
};

// Renders one preview-table cell for a requirement line's photos (read-only
// thumbnails that open the Drive file in a new tab). `escFn` defaults to
// window.escAttr when available so an explicit helper is only needed in tests.
window.reqPreviewImagesCell = function(images, escFn) {
  const normalized = window.normalizeCartImages
    ? window.normalizeCartImages(images)
    : [];
  if (!normalized.length) return '<span class="text-muted">—</span>';
  const esc = escFn || window.escAttr || function(s) { return String(s == null ? '' : s); };
  const thumbs = normalized.map(function(im) {
    const u = esc(im.url);
    const label = esc(im.name || 'image');
    // Thumbnail endpoint instead of the raw Drive view URL (see reqDriveThumbUrl_).
    const thumb = esc(window.reqDriveThumbUrl_(im.url));
    const onerr = window.reqDriveImgOnerror_(im.url);
    return '<a href="' + u + '" target="_blank" rel="noopener" title="' + label + '">' +
      '<img src="' + thumb + '" alt="' + label + '" loading="lazy"' + onerr + '></a>';
  }).join('');
  return '<div class="prev-img-wrap">' + thumbs + '</div>';
};

// Styles for the per-row image widget, injected once (same pattern as
// injectEmailChipDragCss at the top of this file).
(function injectCartImagesCss() {
  if (document.getElementById('cart-images-css')) return;
  const style = document.createElement('style');
  style.id = 'cart-images-css';
  style.textContent = `
    .cart-img-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
    .cart-img-thumb { position: relative; display: inline-block; width: 34px; height: 34px; }
    .cart-img-thumb a { display: block; width: 100%; height: 100%; border-radius: 4px; overflow: hidden; border: 1px solid #dee2e6; }
    .cart-img-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .cart-img-x { position: absolute; top: -5px; right: -5px; width: 15px; height: 15px; line-height: 1; padding: 0;
                  border: none; border-radius: 50%; background: #dc3545; color: #fff; font-size: 11px; cursor: pointer; }
    .cart-img-btn { position: relative; padding: 2px 7px; line-height: 1.2; }
    .cart-img-count { margin-left: 3px; font-size: 10px; font-weight: 700; }
    .cart-img-clear { padding: 2px 6px; line-height: 1.2; }
    /* Email-preview thumbnails: read-only, no remove buttons, click opens Drive. */
    .prev-img-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 3px; }
    .prev-img-wrap a { display: block; width: 30px; height: 30px; border-radius: 4px; overflow: hidden; border: 1px solid #dee2e6; }
    .prev-img-wrap img { width: 100%; height: 100%; object-fit: cover; display: block; }
  `;
  document.head.appendChild(style);
})();

window.addItemToCart = async function(id) {
  const item = (window.fullInventory || []).find(i => String(i.id) === String(id));
  if (!item) return;

  console.log("if bundle, then its category", item.category, id);
  
  // =========================
  // BUNDLE HANDLING
  // =========================
  if (item.type === "bundle") {
    google.script.run
      .withSuccessHandler(async function(bundleItems) {
        window.cart = window.cart || [];

        // Check if any bundle item would exceed site Max
        const overMaxItems = (bundleItems || []).filter(bItem => {
          const existing = window.cart.find(c => c.geo === bItem.geo);
          const newTotal = (existing ? existing.qty : 0) + bItem.qty;
          return window.isBeyondMax(bItem.geo, newTotal);
        });

        if (overMaxItems.length > 0) {
          const geoList = overMaxItems.map(b => b.geo).join(', ');
          const proceed = await Swal.fire({
            icon: 'warning',
            title: `${getI18nText('minmax_beyond_max_title') || 'Exceeds Maximum'}`,
            html: `<small>${getI18nText('minmax_beyond_max_bundle') || 'Some bundle items exceed Max'}: <strong>${geoList}</strong></small>`,
            showCancelButton: true,
            confirmButtonText: getI18nText('minmax_beyond_max_confirm') || 'Add Anyway',
            cancelButtonText: getI18nText('btn_cancel') || 'Cancel'
          }).then(r => r.isConfirmed);
          if (!proceed) return;
        }

        bundleItems.forEach(bItem => {
          const existing = window.cart.find(c => c.geo === bItem.geo);
          console.log("Bundle item geo: ", bItem.geo);
          if (existing) {
            existing.qty += bItem.qty;
          } else {
            window.cart.push({
              ...bItem,
              qty: bItem.qty,
              itemNotes: "",
              supplierNotes: "",
              images: []
            });
          }
        });
        console.log("BUNDLE ITEMS:", bundleItems);
        window.updateCartUI();

        Swal.fire(
          "Bundle Added",
          `${bundleItems.length} items added from bundle`,
          "success"
        );
      })
      .withFailureHandler(function(err) {
        Swal.fire(i18n("msg_error"), String(err), "error");
      })
      .getBundleItems(item.bundleId);
    
    return;
  }

  // =========================
  // NORMAL ITEM HANDLING
  // =========================
  const qtyInput = document.getElementById('q_' + id);
  if (!qtyInput) return;

  const qtyToAdd = parseInt(qtyInput.value);
  if (qtyToAdd <= 0) return;

  window.cart = window.cart || [];
  const existing = window.cart.find(c => c.geo === item.geo);
  const newTotalQty = (existing ? existing.qty : 0) + qtyToAdd;

  // Blocking confirmation: if the requisition would exceed site Max, ask user to confirm
  if (window.isBeyondMax(item.geo, newTotalQty)) {
    const mm = window.getMinMaxForProduct(item.geo);
    const stock = Number(window.liveStockMap && window.liveStockMap[item.geo]) || 0;
    const proceed = await Swal.fire({
      icon: 'warning',
      title: `${item.geo}: ${getI18nText('minmax_beyond_max_title') || 'Exceeds Maximum'}`,
      html: `<small>${getI18nText('minmax_beyond_max_text') || 'Projected stock'} <strong>${stock + newTotalQty}</strong> ${getI18nText('minmax_beyond_max_limit') || 'exceeds Max'} <strong>${mm.max}</strong>.</small>`,
      showCancelButton: true,
      confirmButtonText: getI18nText('minmax_beyond_max_confirm') || 'Add Anyway',
      cancelButtonText: getI18nText('btn_cancel') || 'Cancel'
    }).then(r => r.isConfirmed);
    if (!proceed) return;
  }

  // Per-site Min/Max check (non-blocking warning): alert when the requisition
  // will not bring the site up to its minimum stock level.
  if (window.isBelowMin(item.geo, newTotalQty)) {
    const mm = window.getMinMaxForProduct(item.geo);
    const stock = Number(window.liveStockMap && window.liveStockMap[item.geo]) || 0;
    const suggest = window.suggestedQtyFor(item.geo);
    Swal.fire({
      toast: true,
      position: 'top-end',
      icon: 'warning',
      title: `${item.geo}: ${getI18nText('minmax_below_min_warn')}`.replace('{min}', mm.min).replace('{proj}', stock + newTotalQty).replace('{sugg}', suggest),
      showConfirmButton: false,
      timer: 5000
    });
  }

  if (existing) {
    existing.qty += qtyToAdd;
  } else {
    window.cart.push({
      geo: item.geo,
      pn: item.pn,
      en: item.en,
      es: item.es,
      category: item.category,
      qty: qtyToAdd,
      id: item.id,
      itemNotes: "",
      supplierNotes: "",
      images: []
    });
  }

  qtyInput.value = 1;
  window.updateCartUI();
};


window.updateCartUI = function() {
  const body = document.getElementById('cartBody');
  const btn = document.getElementById('btnSubmit');
  const btnDraft = document.getElementById('btnSaveDraft');
  const btnDrafts = document.getElementById('btnDrafts');
  const currentCart = window.cart || [];
  
  const draftAccess = typeof getReqDraftAccess_ === 'function' ? getReqDraftAccess_() : { canEdit: true };
  if (btn) btn.disabled = (currentCart.length === 0 || !draftAccess.canEdit);
  if (btnDraft) btnDraft.disabled = (currentCart.length === 0 || !draftAccess.canEdit);
  if (btnDrafts) btnDrafts.disabled = false; // Will be updated by updateDraftCount
  if (!body) return;

  // Per-item notes columns are available for EVERY site now:
  //   Item Notes     -> internal only (requirement email / PDF)
  //   Supplier Notes -> printed in the supplier RFQ (quote request) email
  // Per-item photos share that scope: they are attached in this cart and stored
  // per line in the Ordenes "Item Images" column.
  ['cartNotesTh', 'cartSupplierNotesTh', 'cartImagesTh'].forEach(function(id) {
    const th = document.getElementById(id);
    if (th) th.style.display = '';
  });

  window.ensureCartImages();

  body.innerHTML = currentCart.map((c, idx) => {
    const safeQty = Math.max(1, parseInt(c.qty, 10) || 1);
    const { rowClass, warningIcon, overMaxBadge } = getCartRowMinMaxState(c.geo, safeQty);
    const noteVal = String(c.itemNotes == null ? '' : c.itemNotes).replace(/"/g, '&quot;');
    const supplierNoteVal = String(c.supplierNotes == null ? '' : c.supplierNotes).replace(/"/g, '&quot;');
    return `
    <tr id="cartRow_${idx}"${rowClass ? ' class="' + rowClass + '"' : ''}>
      <td data-label="Geo" class="fw-bold">${c.geo}<span id="cartWarn_${idx}">${warningIcon}</span></td>
      <td data-label="P/N">${c.pn}</td>
      <td data-label="Description"><small>${c.es || c.en}</small></td>
      <td data-label="Qty" class="text-center" style="white-space: nowrap;">
        <div class="d-inline-flex align-items-center justify-content-center gap-1">
          <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-1" onclick="window.adjustCartItemQty(${idx}, -1)" title="-1" aria-label="Decrease quantity">-</button>
          <input type="number" min="1" step="1" inputmode="numeric" id="cartQtyInput_${idx}"
            class="form-control form-control-sm text-center fw-bold px-1 cart-qty-input"
            style="width: 58px;"
            value="${safeQty}"
            aria-label="Quantity"
            oninput="window.setCartItemQty(${idx}, this.value, false)"
            onchange="window.setCartItemQty(${idx}, this.value, true, this)"
            onkeydown="if(event.key==='Enter'){event.preventDefault();this.blur();}">
          <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-1" onclick="window.adjustCartItemQty(${idx}, 1)" title="+1" aria-label="Increase quantity">+</button>
        </div>
        <span id="cartOverMax_${idx}">${overMaxBadge}</span>
      </td>
      <td data-label="Item Notes"><input type="text" class="form-control form-control-sm cart-item-notes" data-idx="${idx}" maxlength="500" placeholder="${getI18nText('item_notes_placeholder') || 'Notes for this item...'}" value="${noteVal}" oninput="window.setCartItemNotes(${idx}, this.value)"></td>
      <td data-label="Supplier Notes"><input type="text" class="form-control form-control-sm cart-supplier-notes" data-idx="${idx}" maxlength="500" placeholder="${getI18nText('supplier_notes_placeholder') || 'Notes to send to the supplier...'}" value="${supplierNoteVal}" oninput="window.setCartSupplierNotes(${idx}, this.value)"></td>
      <td data-label="Images" id="cartImgCell_${idx}" class="cart-images-cell"></td>
      <td data-label="Remove" class="text-end">
        <button class="btn btn-sm text-danger" onclick="window.removeItemFromCart(${idx})">
          <i class="bi bi-x-lg"></i>
        </button>
      </td>
    </tr>`;
  }).join('');

  // Fill the per-row image cells now that the rows exist in the DOM.
  currentCart.forEach(function(c, idx) {
    if (c.images) window.renderCartImagesCell(idx);
  });
};

window.removeItemFromCart = function(idx) {
  if (window.cart) {
    window.cart.splice(idx, 1);
    // Uploads in flight are keyed by row index, which just shifted.
    if (window.reqImageUploading) delete window.reqImageUploading[idx];
    window.updateCartUI();
  }
};


// =========================
// DRAFT SYSTEM
// =========================

// Track if we're currently editing a draft
window.currentDraftId = null;
window.currentDraftIds = {};

const reqDraftCache = window.reqDraftCache || {
  userKey: '',
  drafts: null,
  expiresAt: 0,
  pending: null,
  version: 0
};
window.reqDraftCache = reqDraftCache;

function invalidateReqDraftCache() {
  reqDraftCache.drafts = null;
  reqDraftCache.expiresAt = 0;
  reqDraftCache.pending = null;
  reqDraftCache.version++;
}

function getReqDraftAccess_() {
  let user = window.currentUser;
  if (!user) {
    try { user = JSON.parse(localStorage.getItem('recon_user_secure') || 'null'); } catch (e) { user = null; }
  }
  const role = String((user && user.role) || '').trim().toLowerCase();
  const userSite = String((user && user.site) || '').trim();
  const isAdminOrGm = role === 'admin' || role === 'administrator' || role.includes('admin') || role === 'gm';
  if (isAdminOrGm) {
    return { canView: true, canEdit: true, allSites: true, userSite: userSite, role: role, user: user };
  }
  const perms = (user && user.permissions) || window.userPerms || {};
  const perm = perms && perms.req_create;
  if (perm) {
    return {
      canView: Boolean(perm.can_view),
      canEdit: Boolean(perm.can_edit),
      allSites: String(perm.site_scope || '').toLowerCase() === 'all',
      userSite: userSite,
      role: role,
      user: user
    };
  }
  if (role === 'driver') {
    return { canView: false, canEdit: false, allSites: false, userSite: userSite, role: role, user: user };
  }
  const elevated = role === 'manager' || role === 'office';
  return { canView: true, canEdit: true, allSites: elevated, userSite: userSite, role: role, user: user };
}

function isDraftAllowedForAccess_(draft, access) {
  if (!access || !access.canView) return false;
  if (access.allSites) return true;
  const userSite = String(access.userSite || '').trim().toLowerCase();
  if (!userSite) return false;
  return String((draft && draft.site) || '').trim().toLowerCase() === userSite;
}

function fetchReqDrafts() {
  const access = getReqDraftAccess_();
  if (!access.canView) return Promise.resolve([]);

  const user = access.user;
  const userKey = [
    String(user && (user.user_id || user.id || user.email) || 'anonymous'),
    access.role || '',
    access.userSite || '',
    access.allSites ? 'all' : 'assigned'
  ].join('|');
  if (reqDraftCache.userKey !== userKey) {
    reqDraftCache.userKey = userKey;
    invalidateReqDraftCache();
  }
  if (reqDraftCache.drafts !== null && Date.now() < reqDraftCache.expiresAt) {
    return Promise.resolve(reqDraftCache.drafts);
  }
  if (reqDraftCache.pending) return reqDraftCache.pending;

  const cacheVersion = reqDraftCache.version;
  reqDraftCache.pending = new Promise(function(resolve, reject) {
    google.script.run
      .withSuccessHandler(function(drafts) {
        const raw = Array.isArray(drafts) ? drafts : [];
        const result = raw.filter(function(d) { return isDraftAllowedForAccess_(d, access); });
        if (cacheVersion === reqDraftCache.version) {
          reqDraftCache.drafts = result;
          reqDraftCache.expiresAt = Date.now() + 15000;
          reqDraftCache.pending = null;
        }
        resolve(result);
      })
      .withFailureHandler(function(err) {
        if (cacheVersion === reqDraftCache.version) reqDraftCache.pending = null;
        reject(err);
      })
      .getDrafts();
  });
  return reqDraftCache.pending;
}

window.saveAsDraft = function() {
  const access = getReqDraftAccess_();
  if (!access.canEdit) {
    return Swal.fire(getI18nText('msg_error'), 'Permission denied: you do not have permission to save drafts.', 'error');
  }
  const currentCart = window.cart || [];
  const user = access.user;
  const siteSelect = document.getElementById('siteSelect');
  const btn = document.getElementById('btnSaveDraft');

  const finalSite = siteSelect ? siteSelect.value : '';
  const subAreaSel = document.getElementById('subAreaSelect');
  const finalSubArea = subAreaSel ? subAreaSel.value : '';
  const selectedSubAreaOption = subAreaSel && subAreaSel.selectedOptions
    ? subAreaSel.selectedOptions[0]
    : null;
  const finalEmails = selectedSubAreaOption
    ? String(selectedSubAreaOption.getAttribute('data-subarea-email') || '').trim()
    : '';
  const subAreaNumberEl = document.getElementById('subAreaNumberInput');
  const finalSubAreaNumber = subAreaNumberEl ? String(subAreaNumberEl.value || '').trim() : '';

  if (!finalSite) return Swal.fire(i18n("msg_error"), i18n("select_person"), "error");
  if (currentCart.length === 0) return Swal.fire(i18n("msg_error"), i18n("cart_empty"), "error");

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> ' + getI18nText('draft_saving');
  }

  const grouped = currentCart.reduce((acc, item) => {
    const cat = (item.category || "General").toUpperCase();
    if (!acc[cat]) acc[cat] = [];
    acc[cat].push(item);
    return acc;
  }, {});

  const categories = Object.keys(grouped);

  const shipments = categories.map(cat => ({
    draftId: window.currentDraftIds[cat] || (categories.length === 1 ? window.currentDraftId : undefined),
    to: finalEmails,
    subject: getI18nText('email_preview_requirement_prefix') + cat,
    // Notes typed in the preview "Additional Message (Body)" (kept in
    // window.draftNotes because the modal can be closed before saving a draft)
    body: (window.collectPreviewNotes ? window.collectPreviewNotes() : (window.draftNotes || "")) || "Internal Requirement Generated",
    category: cat,
    items: grouped[cat],
    site: finalSite,
    subArea: finalSubArea,
    subAreaNumber: finalSubAreaNumber,
    userName: window.getSolicitedBy(user),
    currentUserEmail: user ? user.email : ''
  }));

  google.script.run
    .withSuccessHandler(function(res) {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = '<i class="bi bi-pencil-square me-1"></i> ' + getI18nText('btn_save_draft');
      }
      if (res.success) {
        (res.drafts || []).forEach(function(savedDraft) {
          if (savedDraft.draftId && savedDraft.category) {
            window.currentDraftIds[String(savedDraft.category).toUpperCase()] = savedDraft.draftId;
          }
        });
        const savedIds = Object.keys(window.currentDraftIds);
        window.currentDraftId = savedIds.length === 1
          ? window.currentDraftIds[savedIds[0]]
          : null;
        invalidateReqDraftCache();
        Swal.fire(getI18nText('draft_saved'), getI18nText('draft_saved_desc'), 'success');
        window.updateDraftCount();
      } else {
        Swal.fire(getI18nText('msg_error'), res.message, 'error');
      }
    })
    .withFailureHandler(function(err) {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = '<i class="bi bi-pencil-square me-1"></i> ' + getI18nText('btn_save_draft');
      }
      Swal.fire(getI18nText('msg_error'), String(err), 'error');
    })
    .saveDraft(shipments);
};


window.updateDraftCount = function() {
  fetchReqDrafts()
    .then(function(drafts) {
      const badge = document.getElementById('draftCount');
      const btnDrafts = document.getElementById('btnDrafts');
      if (drafts && drafts.length > 0) {
        if (badge) {
          badge.textContent = drafts.length;
          badge.style.display = 'inline';
        }
        if (btnDrafts) btnDrafts.disabled = false;
      } else {
        if (badge) badge.style.display = 'none';
        if (btnDrafts) btnDrafts.disabled = true;
      }
    })
    .catch(function(err) {
      console.error('Failed to load REQ drafts:', err);
    });
};


window.openDraftsModal = function() {
  const access = getReqDraftAccess_();
  if (!access.canView) {
    Swal.fire(getI18nText('msg_error'), 'Permission denied: you do not have permission to view drafts.', 'error');
    return;
  }
  fetchReqDrafts()
    .then(function(drafts) {
      if (!drafts || drafts.length === 0) {
        Swal.fire(getI18nText('drafts_none'), getI18nText('drafts_none_desc'), 'info');
        return;
      }

      const escapeHtml = function(value) {
        return String(value == null ? '' : value)
          .replace(/&/g, '&amp;').replace(/</g, '&lt;')
          .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      };
      const values = function(key) {
        return Array.from(new Set(drafts.map(function(draft) {
          return String(draft[key] || '').trim();
        }).filter(Boolean))).sort();
      };
      const options = function(items, label) {
        return '<option value="">' + escapeHtml(label) + '</option>' + items.map(function(value) {
          return '<option value="' + escapeHtml(value) + '">' + escapeHtml(value) + '</option>';
        }).join('');
      };
      const cardHtml = drafts.map(function(draft, index) {
        const draftDate = draft.fecha ? new Date(draft.fecha) : null;
        const date = draftDate && Number.isFinite(draftDate.getTime())
          ? draftDate.toLocaleString()
          : '—';
        const itemCount = draft.items ? draft.items.length : 0;
        const subAreaDetails = [draft.subArea, draft.subAreaNo ? '#' + draft.subAreaNo : '']
          .filter(Boolean).join(' ');
        const canDeleteThisDraft = access.canEdit && isDraftAllowedForAccess_(draft, access);
        return `
          <div class="list-group-item d-flex justify-content-between align-items-center draft-list-item"
               data-index="${index}">
            <div>
              <div class="fw-bold text-primary">${escapeHtml(draft.draftId)}</div>
              <small class="text-muted">${escapeHtml(draft.site)} | ${escapeHtml(draft.category)} | ${itemCount} ${getI18nText('draft_items_label')} | ${escapeHtml(date)}</small>
              ${subAreaDetails ? `<div class="small">${escapeHtml(subAreaDetails)}</div>` : ''}
              ${draft.emails ? `<div class="small text-muted">${escapeHtml(draft.emails)}</div>` : ''}
            </div>
            <div class="d-flex gap-2">
              <button class="btn btn-sm btn-outline-primary" data-draft-action="load" data-draft-index="${index}">
                <i class="bi bi-pencil"></i> ${getI18nText('draft_load')}
              </button>
              ${canDeleteThisDraft ? `
                <button class="btn btn-sm btn-outline-danger" data-draft-action="delete" data-draft-index="${index}">
                  <i class="bi bi-trash"></i>
                </button>
              ` : ''}
            </div>
          </div>
        `;
      }).join('');
      const html = `
        <div class="row g-2 mb-3 text-start">
          <div class="col-md-3"><select id="draftFilterCategory" class="form-select form-select-sm">${options(values('category'), getI18nText('draft_filter_category'))}</select></div>
          <div class="col-md-3"><select id="draftFilterSite" class="form-select form-select-sm">${options(values('site'), getI18nText('draft_filter_site'))}</select></div>
          <div class="col-md-3"><select id="draftFilterSubArea" class="form-select form-select-sm">${options(values('subArea'), getI18nText('draft_filter_sub_area'))}</select></div>
          <div class="col-md-3"><input id="draftFilterItem" class="form-control form-control-sm" type="search" placeholder="${escapeHtml(getI18nText('draft_filter_item'))}"></div>
        </div>
        <div id="draftList" class="list-group text-start" style="height:60vh; overflow-y:auto;">${cardHtml}</div>
        <div id="draftNoMatches" class="text-muted text-center py-4" style="display:none">${escapeHtml(getI18nText('draft_filter_no_results'))}</div>
      `;

      Swal.fire({
        title: getI18nText('drafts_title'),
        html: html,
        width: '90vw',
        heightAuto: false,
        showConfirmButton: true,
        confirmButtonText: getI18nText('btn_close'),
        didOpen: function() {
          const root = Swal.getHtmlContainer();
          if (!root) return;
          const popup = Swal.getPopup();
          if (popup) {
            popup.style.maxWidth = '1200px';
            popup.style.height = '85vh';
          }
          const list = root.querySelector('#draftList');
          const category = root.querySelector('#draftFilterCategory');
          const site = root.querySelector('#draftFilterSite');
          const subArea = root.querySelector('#draftFilterSubArea');
          const itemSearch = root.querySelector('#draftFilterItem');
          const noMatches = root.querySelector('#draftNoMatches');
          const filter = function() {
            const categoryValue = category.value.toLowerCase();
            const siteValue = site.value.toLowerCase();
            const subAreaValue = subArea.value.toLowerCase();
            const itemValue = itemSearch.value.trim().toLowerCase();
            let visible = 0;
            drafts.forEach(function(draft, index) {
              const matches = (!categoryValue || String(draft.category || '').toLowerCase() === categoryValue) &&
                (!siteValue || String(draft.site || '').toLowerCase() === siteValue) &&
                (!subAreaValue || String(draft.subArea || '').toLowerCase() === subAreaValue) &&
                (!itemValue || (draft.items || []).some(function(item) {
                  return [item.geo, item.pn, item.desc, item.es, item.en, item.itemNotes]
                    .some(function(value) { return String(value || '').toLowerCase().indexOf(itemValue) !== -1; });
                }));
              const card = list.querySelector('[data-index="' + index + '"]');
              if (card) card.classList.toggle('d-none', !matches);
              if (matches) visible++;
            });
            if (noMatches) noMatches.style.display = visible ? 'none' : 'block';
          };
          [category, site, subArea].forEach(function(control) { control.addEventListener('change', filter); });
          itemSearch.addEventListener('input', filter);
          root.addEventListener('click', function(event) {
            const button = event.target.closest('[data-draft-action]');
            if (!button) return;
            const draft = drafts[Number(button.getAttribute('data-draft-index'))];
            if (!draft) return;
            if (button.getAttribute('data-draft-action') === 'load') window.loadDraft(draft.draftId);
            else window.deleteDraft(draft.draftId);
          });
        }
      });
    })
    .catch(function(err) {
      Swal.fire(getI18nText('msg_error'), String(err && err.message ? err.message : err), 'error');
    });
};


window.loadDraft = function(draftId) {
  fetchReqDrafts()
    .then(function(drafts) {
      const draft = drafts.find(d => d.draftId === draftId);
      if (!draft) {
        Swal.fire(getI18nText('msg_error'), getI18nText('draft_not_found'), 'error');
        return;
      }

      // Load items into cart
      window.cart = draft.items.map(function(item) {
        return {
          geo: item.geo,
          pn: item.pn,
          es: item.es || item.desc,
          en: item.en || item.desc,
          qty: item.qty,
          category: draft.category,
          // Per-item notes: restore what was typed before saving the draft
          itemNotes: item.itemNotes || "",
          // Supplier-facing notes (sent in the RFQ email) come back the same way
          supplierNotes: item.supplierNotes || "",
          // Attached photos come back as the raw comma-separated "Item Images"
          // cell; normalizeCartImages splits it back into {url,name} entries so
          // the thumbnails come back with the draft.
          images: window.normalizeCartImages(item.images)
        };
      });

      // Keep the notes that were typed before the draft was saved so the
      // preview editor can be re-hydrated with them (see continueFinalizeReq)
      window.draftNotes = draft.notes || "";

      // Set site
      const siteSelect = document.getElementById('siteSelect');
      if (siteSelect && draft.site) {
        siteSelect.value = draft.site;
        if (typeof window.refreshLiveStock === 'function') window.refreshLiveStock();
      }

      if (typeof window.updateSubAreaDropdown === 'function') {
        window.updateSubAreaDropdown(draft.subArea || '');
      }
      const subAreaNumberInput = document.getElementById('subAreaNumberInput');
      if (subAreaNumberInput) subAreaNumberInput.value = draft.subAreaNo || '';

      // Update UI
      if (window.updateCartUI) window.updateCartUI();

      // Track that we're editing this draft
      window.currentDraftId = draftId;
      window.currentDraftIds = {};
      if (draft.category) window.currentDraftIds[String(draft.category).toUpperCase()] = draftId;

      // Update button to indicate draft mode
      const btnSubmit = document.getElementById('btnSubmit');
      if (btnSubmit) {
        btnSubmit.innerHTML = '<i class="bi bi-eye me-2"></i> ' + getI18nText('preview_email');
      }

      // Close the drafts modal if open
      if (Swal.isVisible()) Swal.close();

      Swal.fire(getI18nText('draft_loaded'), getI18nText('draft_loaded_desc'), 'success');
    })
    .catch(function(err) {
      Swal.fire(getI18nText('msg_error'), String(err && err.message ? err.message : err), 'error');
    });
};


window.deleteDraft = function(draftId) {
  const access = getReqDraftAccess_();
  if (!access.canEdit) {
    Swal.fire(getI18nText('msg_error'), 'Permission denied: you do not have permission to delete drafts.', 'error');
    return;
  }
  Swal.fire({
    title: getI18nText('draft_delete_confirm'),
    text: getI18nText('draft_delete_warning'),
    icon: 'warning',
    showCancelButton: true,
    confirmButtonText: getI18nText('btn_delete'),
    cancelButtonText: getI18nText('btn_cancel')
  }).then((result) => {
    if (result.isConfirmed) {
      google.script.run
        .withSuccessHandler(function(res) {
          if (res && res.success) {
            invalidateReqDraftCache();
            Swal.fire(getI18nText('msg_success'), getI18nText('draft_deleted'), 'success');
            window.updateDraftCount();
          } else {
            Swal.fire(getI18nText('msg_error'), (res && res.message) || 'Could not delete draft.', 'error');
          }
        })
        .withFailureHandler(function(err) {
          Swal.fire(getI18nText('msg_error'), String(err && err.message ? err.message : err), 'error');
        })
        .deleteDraftRows(draftId);
    }
  });
};


window.finalizeReq = function() {
  const currentCart = window.cart || [];
  const user = window.currentUser || JSON.parse(localStorage.getItem('recon_user_secure'));
  const siteSelect = document.getElementById('siteSelect');
  const btn = document.getElementById('btnSubmit');

  // Pulled strictly from the UI dropdown selection
  const finalSite = siteSelect ? siteSelect.value : '';
  const subAreaSel = document.getElementById('subAreaSelect');
  const finalSubArea = subAreaSel ? subAreaSel.value : '';
  const subAreaNumberEl = document.getElementById('subAreaNumberInput');
  const finalSubAreaNumber = subAreaNumberEl ? String(subAreaNumberEl.value || '').trim() : '';

  if (!finalSite) return Swal.fire(i18n("msg_error"), i18n("select_person"), "error");
  if (currentCart.length === 0) return Swal.fire(i18n("msg_error"), i18n("cart_empty"), "error");

  const notificationEmails = getReqNotificationEmails();
  if (notificationEmails.invalid.length) {
    return Swal.fire(
      getI18nText('msg_error'),
      'Enter valid notification email addresses: ' + notificationEmails.invalid.join(', '),
      'error'
    );
  }

  // Workshop + SubArea selected => the SubArea folio number is required
  // (backend builds "SUFFIX-0000156" and hard-blocks duplicates)
  if (finalSite.toLowerCase() === 'workshop' && finalSubArea && !/^\d{1,7}$/.test(finalSubAreaNumber)) {
    return Swal.fire(i18n("msg_error"), i18n("sub_area_number_required"), "error");
  }

  // Defer deleting any loaded draft until processMassOrders confirms ALL
  // categories were saved. If any category fails, it is preserved as a draft.
  const draftIdsToDelete = Object.keys(window.currentDraftIds || {}).map(function(category) {
    return window.currentDraftIds[category];
  }).filter(Boolean);
  if (!draftIdsToDelete.length && window.currentDraftId) draftIdsToDelete.push(window.currentDraftId);
  window.pendingDraftIdsToDelete = draftIdsToDelete;

  // Normal flow
  continueFinalizeReq(currentCart, user, finalSite, finalSubArea, finalSubAreaNumber, btn);
};


// ============================================================
// CATEGORY ASSIGNMENT (bulk dialog for uncategorized items)
// Items with no category fall into "General" and generate a stray
// General email. Instead we ask the user to assign them to a real
// category (e.g. OPERACIONES / MANTENIMIENTO) with multi-select.
// ============================================================
window.GENERAL_TOKENS = ["", "general", "generica", "generico", "sin categoria", "sin cat", "uncategorized", "varios", "n/a", "na", "none", "-"];

window.isGeneralCategory = function(cat) {
  return window.GENERAL_TOKENS.indexOf(String(cat || "").trim().toLowerCase()) !== -1;
};

window.getValidCategories = function(extraCats) {
  const names = [];
  const push = function(n) {
    const s = String(n || "").trim();
    if (!s || window.isGeneralCategory(s)) return;
    const up = s.toUpperCase();
    if (names.indexOf(up) === -1) names.push(up);
  };
  const fromCache = (window.CachedDataVal && Array.isArray(window.CachedDataVal.categories))
    ? window.CachedDataVal.categories : [];
  fromCache.forEach(function(c) { push(c && (c.name || c)); });
  (extraCats || []).forEach(push);
  push("OPERACIONES");
  push("MANTENIMIENTO");
  return names.sort();
};

window.ensureCategoriesLoaded = function() {
  return new Promise(function(resolve) {
    const cached = window.CachedDataVal && Array.isArray(window.CachedDataVal.categories)
      ? window.CachedDataVal.categories : [];
    if (cached.length) { resolve(window.getValidCategories()); return; }
    try {
      google.script.run
        .withSuccessHandler(function(data) {
          try { window.CachedDataVal = data || {}; } catch (e) {}
          resolve(window.getValidCategories());
        })
        .withFailureHandler(function() { resolve(window.getValidCategories()); })
        .getValidationData();
    } catch (e) { resolve(window.getValidCategories()); }
  });
};

window.promptAssignCategories = function(items, validCats) {
  const escH = function(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  };
  const options = validCats.map(function(c) {
    return '<option value="' + escH(c) + '">' + escH(c) + '</option>';
  }).join("");
  const rows = items.map(function(it, i) {
    const es = escH(it.es || "");
    const en = escH(it.en || "");
    const descCell = (es ? '<div class="fw-bold">' + es + '</div>' : '') +
      (en ? '<div class="text-muted fst-italic" style="font-size:11px">' + en + '</div>' : '') +
      ((!es && !en) ? '<span class="text-muted">—</span>' : '');
    return '<tr data-row="' + i + '"><td class="text-center align-middle"><input type="checkbox" class="cat-check form-check-input" checked></td>' +
      '<td class="fw-bold align-middle" style="white-space:nowrap">' + escH(it.geo || "") + '</td>' +
      '<td class="align-middle" style="white-space:nowrap">' + escH(it.pn || "") + '</td>' +
      '<td class="small align-middle" style="min-width:280px">' + descCell + '</td>' +
      '<td class="text-center align-middle" style="white-space:nowrap"><strong>' + escH(it.qty) + '</strong></td>' +
      '<td class="align-middle"><select class="form-select form-select-sm cat-sel"><option value="">--</option>' + options + '</select></td></tr>';
  }).join("");
  return Swal.fire({
    title: "Asignar categoria (" + items.length + " sin categoria)",
    html: '<div class="text-start"><p class="small text-muted mb-2">Estos productos generarian un email <b>General</b>. ' +
      'Marca varios y asignales categoria antes de previsualizar.</p>' +
      '<div class="d-flex gap-2 align-items-center mb-2 flex-wrap">' +
      '<button type="button" id="catAll" class="btn btn-sm btn-outline-secondary">Todos</button>' +
      '<button type="button" id="catNone" class="btn btn-sm btn-outline-secondary">Ninguno</button>' +
      '<select id="catBulk" class="form-select form-select-sm" style="max-width:200px"><option value="">-- masiva --</option>' + options + '</select>' +
      '<button type="button" id="catApply" class="btn btn-sm btn-primary">Aplicar a marcados</button></div>' +
      '<div style="max-height:340px;overflow-y:auto;border:1px solid #dee2e6;border-radius:6px">' +
      '<table class="table table-sm mb-0"><thead class="table-light" style="position:sticky;top:0;z-index:1"><tr>' +
      '<th style="width:36px"><input type="checkbox" id="catCheckAll" class="form-check-input" checked></th>' +
      '<th>Geo</th><th>P/N</th><th style="min-width:280px">Descripcion (ES / EN)</th><th>Cant.</th><th style="width:200px">Categoria</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      '<div id="catWarn" class="text-danger small mt-2" style="display:none">Falta categoria en algun producto.</div></div>',
    width: "1000px",
    showCancelButton: true,
    confirmButtonText: "Asignar y continuar",
    cancelButtonText: "Cancelar",
    focusConfirm: false,
    didOpen: function() {
      const root = Swal.getHtmlContainer();
      if (!root) return;
      const all = function(s) { return root.querySelectorAll(s); };
      const checkAll = root.querySelector("#catCheckAll");
      const setAll = function(v) { all(".cat-check").forEach(function(c) { c.checked = v; }); if (checkAll) checkAll.checked = v; };
      root.querySelector("#catAll").onclick = function() { setAll(true); };
      root.querySelector("#catNone").onclick = function() { setAll(false); };
      if (checkAll) checkAll.onchange = function() { setAll(checkAll.checked); };
      root.querySelector("#catApply").onclick = function() {
        const bulk = root.querySelector("#catBulk");
        const v = bulk ? bulk.value : "";
        if (!v) return;
        all("tr[data-row]").forEach(function(tr) {
          if (tr.querySelector(".cat-check").checked) tr.querySelector(".cat-sel").value = v;
        });
      };
    },
    preConfirm: function() {
      const root = Swal.getHtmlContainer();
      const out = [];
      let missing = 0;
      root.querySelectorAll("tr[data-row]").forEach(function(tr) {
        const idx = Number(tr.getAttribute("data-row"));
        const sel = tr.querySelector(".cat-sel");
        const v = sel ? String(sel.value || "").trim().toUpperCase() : "";
        if (!v || window.isGeneralCategory(v)) missing++;
        else out.push({ index: idx, category: v });
      });
      if (!out.length || missing > 0) {
        const w = root.querySelector("#catWarn");
        if (w) w.style.display = "block";
        Swal.showValidationMessage("Asigna una categoria valida a todos (no General).");
        return false;
      }
      return out;
    }
  }).then(function(r) { return r.isConfirmed ? (r.value || []) : null; });
};

function continueFinalizeReq(currentCart, user, finalSite, finalSubArea, finalSubAreaNumber, btn) {
  const finalEmails = getReqNotificationEmails().emails;
  const enrichedCart = currentCart.map(item => {
    const inv = window.inventory || window.fullInventory || [];
    const product = inv.find(p => String(p.geo) === String(item.geo)) || {};
    return {
      ...item,
      es: product.es || item.es || item.desc || "",
      en: product.en || item.en || "",
      // Per-item notes stay untouched through enrichment (spread already keeps
      // them, but normalize here so every cart item always carries both fields).
      itemNotes: item.itemNotes || "",
      supplierNotes: item.supplierNotes || "",
      // Photos attached to the line (Drive URLs uploaded when they were picked).
      // Normalized here so every cart item always carries a clean images array.
      images: window.normalizeCartImages ? window.normalizeCartImages(item.images) : (item.images || []),
      category: (product.category && String(product.category).trim()) || item.category || ""
    };
  });

  // --- 1b. Uncategorized gate (bulk multi-select dialog) ---
  const uncategorized = enrichedCart
    .map(function(it, idx) { return { it: it, idx: idx }; })
    .filter(function(x) { return window.isGeneralCategory(x.it.category); });
  const startGrouping = function(finalCart) {
  // --- 2. Group by Category ---
  const grouped = finalCart.reduce((acc, item) => {
    const raw = String(item.category || "").trim();
    const cat = (window.isGeneralCategory(raw) ? "General" : raw).toUpperCase();
    if (!acc[cat]) acc[cat] = [];
    acc[cat].push(item);
    return acc;
  }, {});

  const categories = Object.keys(grouped);
  
  // --- 3. Check Configuration ---
  const configArray = window.globalConfig || [];
  const isEnabled = (val) => val === true || val === "TRUE" || val === 1 || val === "1";

  const getFlag = (featureName) => {
    const item = configArray.find(obj => obj.feature === featureName);
    const val = item ? item.status : "FALSE";
    return isEnabled(val);
  };

  const flags = {
    reqEmail: getFlag('reqEmailEnabled'),
    reqPdf:   getFlag('reqPdfEnabled'),
    quoEmail: getFlag('quoEmailEnabled'),
    quoPdf:   getFlag('quoPdfEnabled')
  };

  // --- PATH A: Email is DISABLED (Direct Processing) ---
  if (!flags.reqEmail) {
    if (confirm(getI18nText('email_disabled_confirm'))) {
      btn.innerText = getI18nText('email_processing');
      btn.disabled = true;
      
      const shipments = categories.map(cat => ({
        to: finalEmails,
        emails: finalEmails,
        subject: getI18nText('email_preview_requirement_prefix') + cat, 
        body: "Internal Requirement Generated", 
        category: cat, 
        items: grouped[cat], 
        site: finalSite,
        subArea: finalSubArea,
        subAreaNumber: finalSubAreaNumber,
        userName: window.getSolicitedBy(user),
        currentUserEmail: user ? user.email : ''
      }));

      google.script.run
        .withSuccessHandler(function(res) {
          const check = window.evaluateMassOrderResult_(shipments, res);
          if (check.allSaved) {
            window.cleanupPendingDrafts_();
            const modalEl = document.getElementById('emailModal');
            const modal = new bootstrap.Modal(modalEl);
            modal.show();
            window.showDirectSuccessUI({ ...res, data: check.savedResults }, btn);
          } else {
            window.saveUnsavedShipmentsAsDraft_(check.unsavedShipments, check.savedResults, check.failedReasons, res && res.message, function() {
              if (btn) {
                btn.innerText = getI18nText('btn_preview_email');
                btn.disabled = false;
              }
            });
          }
        })
        .withFailureHandler(function(err) {
          window.saveUnsavedShipmentsAsDraft_(shipments, [], {}, String(err), function() {
            if (btn) {
              btn.innerText = getI18nText('btn_preview_email');
              btn.disabled = false;
            }
          });
        })
        .processMassOrders(shipments);
    }
    return;
  }

  // --- PATH B: Email is ENABLED (Show Preview Modal) ---
  btn.innerText = getI18nText('email_preparing');
  btn.disabled = true;

  const routingPromises = categories.map(cat => {
    return new Promise((resolve) => {
      google.script.run
        .withSuccessHandler(res => resolve({ 
          category: cat, 
          items: grouped[cat], 
          ...res 
        }))
        .withFailureHandler(err => resolve({
          category: cat,
          items: grouped[cat],
          routing: { emails: '', suffix: 'GEN' },
          signature: '',
          routingError: String(err && err.message ? err.message : err)
        }))
        .getRoutingPreview(finalSite, cat, user ? user.email : "", finalSubArea);
    });
  });

  Promise.all(routingPromises).then(results => {
    // Always restore #emailModal body/footer to preview mode because a previous
    // submission overwrites .modal-body (destroying #emailPreview) and changes
    // footer button text/visibility/onclick.
    if (typeof window.resetEmailPreviewModal_ === 'function') {
      window.resetEmailPreviewModal_();
    }
    const previewContainer = document.getElementById('emailPreview');
    let fullHtml = `<div class="alert alert-info py-2 small mb-3" data-i18n="email_preview_title"></div>`;

    results.forEach((res, index) => {
      const showNotesCol = res.items.some(i => String(i.itemNotes || '').trim());
      const showSupplierNotesCol = res.items.some(i => String(i.supplierNotes || '').trim());
      // Show the Images column only when at least one line has photos — keeps the
      // preview table as narrow as before for imageless requirements.
      const showImagesCol = res.items.some(function(i) {
        return window.normalizeCartImages ? window.normalizeCartImages(i.images).length > 0 : false;
      });
      const itemsHtml = res.items.map(i => {
        const noteCell = showNotesCol
          ? `<td>${(window.notesToHtml ? window.notesToHtml(i.itemNotes || '') : (window.escapeHtml ? window.escapeHtml(i.itemNotes || '') : (i.itemNotes || ''))) || '—'}</td>`
          : '';
        // Supplier-facing note: shown here for review only — it is NOT part of the
        // internal requirement email/PDF, it travels with the RFQ to the supplier.
        const supplierNoteCell = showSupplierNotesCol
          ? `<td>${(window.notesToHtml ? window.notesToHtml(i.supplierNotes || '') : (window.escapeHtml ? window.escapeHtml(i.supplierNotes || '') : (i.supplierNotes || ''))) || '—'}</td>`
          : '';
        // Per-line photos (Drive thumbnails). Unlike Supplier Notes these ARE part
        // of the requirement email, so the preview shows exactly what the email
        // carries. (The PDF shows clickable "Photo N" links instead of inline
        // thumbnails — external images don't rasterize through HTML->PDF.)
        const imagesCell = showImagesCol
          ? `<td>${window.reqPreviewImagesCell ? window.reqPreviewImagesCell(i.images) : '—'}</td>`
          : '';
        return `
        <tr>
          <td>${i.geo}</td>
          <td>${i.pn}</td>
          <td>
            <div class="fw-bold">${i.es}</div>
            <div class="text-muted small" style="font-size:10px; font-style: italic;">${i.en}</div>
          </td>
          <td>${i.qty}</td>
          ${noteCell}
          ${supplierNoteCell}
          ${imagesCell}
        </tr>
      `; }).join('');
      const notesTh = showNotesCol ? `<th data-i18n="email_preview_table_notes">Notes</th>` : '';
      const supplierNotesTh = showSupplierNotesCol ? `<th data-i18n="email_preview_table_supplier_notes">Supplier Notes</th>` : '';
      const imagesTh = showImagesCol ? `<th data-i18n="email_preview_table_images">${(typeof getI18nText === 'function' ? getI18nText('email_preview_table_images') : '') || 'Images'}</th>` : '';

      fullHtml += `
        <div class="card mb-4 border-primary shipment-group" data-index="${index}">
          <div class="card-header bg-primary text-white d-flex justify-content-between py-1">
            <span class="small fw-bold"><span data-i18n="email_preview_email_label">EMAIL</span> ${index + 1}: ${res.category.toUpperCase()}</span>
          </div>
          <div class="card-body p-3 bg-light">
            <div class="mb-2">
              <label class="small fw-bold text-muted" data-i18n="email_preview_to_label">To:</label>
              <div class="edit-to" data-emails="${escAttr(res.routing ? res.routing.emails : '')}"></div>
              <small class="text-muted">Type or paste emails — comma, space or Enter creates a block. <b>×</b> removes, <b>double-click</b> edits.</small>
            </div>
            <div class="mb-2">
              <label class="small fw-bold text-muted">Cc:</label>
              <div class="edit-cc" data-emails=""></div>
            </div>
            <div class="mb-2">
              <label class="small fw-bold text-muted" data-i18n="email_preview_subject_label">Subject:</label>
              <input type="text" class="form-control form-control-sm edit-subject" value="${getI18nText('email_preview_requirement_prefix')}${res.category.toUpperCase()} - ${res.routing ? res.routing.suffix : ''}" data-i18n-placeholder="email_preview_subject_placeholder">
            </div>
            <div class="mb-3">
              <label class="small fw-bold text-muted" data-i18n="email_preview_body_label">Additional Message (Body):</label>
              <div class="btn-group btn-group-sm mb-1" role="toolbar" aria-label="Format body">
                <button type="button" class="btn btn-outline-secondary" onclick="window.execBodyCmd(this,'bold')"><b>B</b></button>
                <button type="button" class="btn btn-outline-secondary" onclick="window.execBodyCmd(this,'italic')"><i>I</i></button>
                <button type="button" class="btn btn-outline-secondary" onclick="window.execBodyCmd(this,'underline')"><u>U</u></button>
                <button type="button" class="btn btn-outline-secondary" onclick="window.execBodyCmd(this,'insertUnorderedList')">• List</button>
                <button type="button" class="btn btn-outline-secondary" onclick="window.execBodyCmd(this,'insertOrderedList')">1. List</button>
              </div>
              <div class="form-control form-control-sm edit-body-rich" contenteditable="true" style="min-height:70px; background:#fff;" data-i18n-placeholder="email_preview_body_placeholder"></div>
            </div>

            <div class="table-container" style="border: 1px solid #ddd; border-radius: 4px;">
              <table class="table table-sm table-bordered bg-white mb-0" style="font-size:11px;">
                <thead class="table-secondary">
                  <tr>
                    <th style="width: 15%" data-i18n="email_preview_table_geo">Geo</th>
                    <th style="width: 20%" data-i18n="email_preview_table_pn">P/N</th>
                    <th data-i18n="email_preview_table_desc">Description</th>
                    <th style="width: 10%" data-i18n="email_preview_table_qty">Qty</th>
                    ${notesTh}
                    ${supplierNotesTh}
                    ${imagesTh}
                  </tr>
                </thead>
                <tbody>${itemsHtml}</tbody>
              </table>
            </div>

            <div class="mt-2">
              <label class="small fw-bold text-muted" data-i18n="email_preview_signature_label">Signature:</label>
              <div class="border p-2 bg-white edit-signature" contenteditable="true" style="min-height:60px; font-size:11px;">
                ${res.signature || ""}
              </div>
            </div>
          </div>
        </div>
      `;
    });

    window.currentShipments = results;
    if (previewContainer) {
      previewContainer.innerHTML = fullHtml;

      // Hydrate Gmail-style chip fields (To + Cc) for each shipment card
      previewContainer.querySelectorAll('.shipment-group').forEach(function(card) {
      const toBox = card.querySelector('.edit-to');
      if (toBox && !toBox._chipApi && typeof window.createEmailChipField === 'function') {
        window.createEmailChipField(toBox, toBox.getAttribute('data-emails') || '');
      }
      const ccBox = card.querySelector('.edit-cc');
      if (ccBox && !ccBox._chipApi && typeof window.createEmailChipField === 'function') {
        window.createEmailChipField(ccBox, ccBox.getAttribute('data-emails') || '');
      }

            // Setup email autocomplete on To/CC inputs
      const toInput = toBox.querySelector('.email-chip-input');
      const ccInput = ccBox.querySelector('.email-chip-input');
      if (toInput && typeof window.setupEmailAutocomplete === 'function') {
        window.setupEmailAutocomplete(toInput);
      }
      if (ccInput && typeof window.setupEmailAutocomplete === 'function') {
        window.setupEmailAutocomplete(ccInput);
      }

// Re-hydrate the notes ("Additional Message (Body)") typed before the
      // draft was saved, and keep window.draftNotes in sync while typing so
      // Save Draft / a re-generated preview never lose them.
      const bodyBox = card.querySelector('.edit-body-rich');
      if (bodyBox) {
        const prefill = String(window.draftNotes || '').trim();
        if (prefill && !bodyBox.innerHTML.trim()) {
          bodyBox.innerHTML = window.sanitizeNotesHtml ? window.sanitizeNotesHtml(prefill) : prefill;
        }
        bodyBox.addEventListener('input', function() {
          if (typeof window.collectPreviewNotes === 'function') window.collectPreviewNotes();
        });
      }
    });
    }
    
    // Apply translations to dynamically generated content
    if (typeof updateUI === 'function') {
      updateUI();
    }
    
    const emailModal = new bootstrap.Modal(document.getElementById('emailModal'));
    emailModal.show();
    
    btn.innerText = getI18nText('btn_preview_email');
    btn.disabled = false;
  });
  }; // end startGrouping

  if (!uncategorized.length) { startGrouping(enrichedCart); return; }
  window.ensureCategoriesLoaded().then(function(validCats) {
    const dialogItems = uncategorized.map(function(x) {
      return { geo: x.it.geo, pn: x.it.pn, es: x.it.es, en: x.it.en, qty: x.it.qty };
    });
    window.promptAssignCategories(dialogItems, validCats).then(function(assign) {
      if (!assign) return; // user cancelled -> stay on cart, no preview
      assign.forEach(function(a) {
        const target = uncategorized[a.index];
        if (target) enrichedCart[target.idx].category = a.category;
      });
      // Also persist choice back to the live cart so a second preview keeps it
      try {
        assign.forEach(function(a) {
          const target = uncategorized[a.index];
          if (!target) return;
          const c = (currentCart || []).find(function(ci) { return String(ci.geo) === String(target.it.geo); });
          if (c) c.category = a.category;
        });
        if (window.updateCartUI) window.updateCartUI();
      } catch (e) {}
      startGrouping(enrichedCart);
    });
  });
};

// Restore #emailModal to its clean preview state so subsequent previews never
// show the previous "Requirements Generated!" success screen or wrong footer buttons.
window.resetEmailPreviewModal_ = function() {
  const modalBody = document.querySelector('#emailModal .modal-body');
  const modalFooter = document.querySelector('#emailModal .modal-footer');
  if (modalBody) {
    modalBody.innerHTML =
      '<div class="mb-3">' +
        '<label class="form-label fw-bold" data-i18n="modal_body">Message Body:</label>' +
        '<div id="emailPreview" contenteditable="true" style="border: 1px solid #ced4da; padding: 15px; min-height: 300px; border-radius: 5px; background: #fff;"></div>' +
      '</div>';
  }
  if (modalFooter) {
    const cancelBtn = modalFooter.querySelector('.btn-secondary');
    if (cancelBtn) cancelBtn.style.display = '';
  }
  const btnFinal = document.getElementById('btnFinalConfirm');
  if (btnFinal) {
    btnFinal.disabled = false;
    btnFinal.className = 'btn btn-success';
    btnFinal.innerText = (typeof getI18nText === 'function' ? getI18nText('modal_send') : '') || 'Send & Save Order';
    btnFinal.onclick = function() {
      window.confirmAndSend();
    };
  }
};

window.showDirectSuccessUI = function(res, mainBtn) {
  const modalBody = document.querySelector('#emailModal .modal-body');
  const btnFinal = document.getElementById('btnConfirmSend') || document.getElementById('btnFinalConfirm');

  modalBody.innerHTML = `
    <div class="text-center p-3">
      <div class="mb-3">
          <i class="bi bi-check-circle-fill text-success" style="font-size: 3rem;"></i>
      </div>
      <h4 class="fw-bold mt-2" data-i18n="email_direct_success">Requirements Generated!</h4>
      <p class="text-muted small" data-i18n="email_direct_subtitle">Documents have been saved to Drive.</p>
      <hr>
      <div id="pdfDownloadList" class="text-start"></div>
    </div>`;

  // Apply translations to dynamically generated content
  if (typeof updateUI === 'function') {
    updateUI();
  }

  const downloadList = document.getElementById('pdfDownloadList');
  if (res.data && Array.isArray(res.data)) {
    res.data.forEach(order => {
      const div = document.createElement('div');
      div.className = "d-flex justify-content-between align-items-center border rounded p-2 mb-2 bg-light";
      div.innerHTML = `
        <span class="small fw-bold">${order.orderId}</span>
        <a href="${order.pdfUrl}" target="_blank" class="btn btn-danger btn-sm" data-i18n="email_pdf_download">
          <i class="bi bi-file-pdf"></i> Download
        </a>
      `;
      downloadList.appendChild(div);
    });
  }

  if (btnFinal) {
    btnFinal.innerText = getI18nText('btn_done_close');
    btnFinal.className = "btn btn-primary px-4";
    btnFinal.onclick = () => {
      const modalEl = document.getElementById('emailModal');
      const modal = bootstrap.Modal.getInstance(modalEl);
      if (modal) modal.hide();

      document.getElementById('searchResults').innerHTML = "";
      document.getElementById('itemSearch').value = "";
      document.getElementById('itemSearch').focus();

      if (window.refreshHistory) window.refreshHistory();
    };
  }
  
  if (mainBtn) {
    mainBtn.innerText = getI18nText('btn_preview_email');
    mainBtn.disabled = false;
  }
  
  const subAreaNumberInput = document.getElementById('subAreaNumberInput');
  if (subAreaNumberInput) subAreaNumberInput.value = '';
  window.cart = [];
  window.draftNotes = '';
  if (window.updateCartUI) window.updateCartUI();
};


window.loadEmailSuggestionPool();

window.confirmAndSend = function() {
  const btn =  document.getElementById('btnFinalConfirm');
  const shipmentCards = document.querySelectorAll('.shipment-group');
  const modalBody = document.querySelector('#emailModal .modal-body');
  const modalFooter = document.querySelector('#emailModal .modal-footer');

  if (!shipmentCards.length) {
    if (btn) {
      btn.disabled = false;
      btn.innerText = (typeof getI18nText === 'function' ? getI18nText('modal_send') : '') || 'Send & Save Order';
    }
    return;
  }
  
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> ' + getI18nText('email_processing');
  }

  const user = window.currentUser || JSON.parse(localStorage.getItem('recon_user_secure'));
  const senderEmail = String(user && user.email || '').trim().toLowerCase();
  if (!/@recondrilling\.com$/i.test(senderEmail)) {
    if (btn) {
      btn.disabled = false;
      btn.innerText = getI18nText('btn_try_again');
    }
    Swal.fire(
      getI18nText('msg_error'),
      'Email cannot be sent because the logged-in user does not have a recondrilling.com email address.',
      'error'
    );
    return;
  }
  const siteSelect = document.getElementById('siteSelect');
  
  // Straight from the UI dropdown element
  const finalSite = siteSelect ? siteSelect.value : '';
  const subAreaSel = document.getElementById('subAreaSelect');
  const finalSubArea = subAreaSel ? subAreaSel.value : '';
  const notificationEmailState = getReqNotificationEmails();
  if (notificationEmailState.invalid.length) {
    if (btn) {
      btn.disabled = false;
      btn.innerText = getI18nText('btn_try_again');
    }
    Swal.fire(
      getI18nText('msg_error'),
      'Enter valid notification email addresses: ' + notificationEmailState.invalid.join(', '),
      'error'
    );
    return;
  }
  const notificationEmails = notificationEmailState.emails;
  const subAreaNumberEl = document.getElementById('subAreaNumberInput');
  const finalSubAreaNumber = subAreaNumberEl ? String(subAreaNumberEl.value || '').trim() : '';

  const finalShipments = Array.from(shipmentCards).map(card => {
    const idx = card.getAttribute('data-index');
    const originalData = window.currentShipments[idx];
    const signatureEl = card.querySelector('.edit-signature');
    const signatureContent = signatureEl ? signatureEl.innerHTML : "";
    const subjEl = card.querySelector('.edit-subject');
    const bodyRichEl = card.querySelector('.edit-body-rich');
    const bodyLegacyEl = card.querySelector('.edit-body');
    // Chips: tolerant parse (comma/space/semicolon/newline) -> clean comma string
    const toVal = window.getChipFieldValue(card, '.edit-to');
    const ccVal = window.getChipFieldValue(card, '.edit-cc');
    const toEmails = window.parseEmailsLoose(toVal);
    const ccEmails = window.parseEmailsLoose(ccVal);
    const badTo = toEmails.filter(function(e) { return !window.EMAIL_RE.test(e); });
    const badCc = ccEmails.filter(function(e) { return !window.EMAIL_RE.test(e); });

    return {
      to: toEmails.join(', '),
      cc: ccEmails.join(', '),
      _badTo: badTo,
      _badCc: badCc,
      subject: subjEl ? subjEl.value : '',
      // FIX #3: send user's formatted message as sanitized HTML (Graph contentType HTML)
      body: window.formatBodyForEmail(bodyRichEl ? bodyRichEl.innerHTML : (bodyLegacyEl ? bodyLegacyEl.value : '')),
      signature: signatureContent,
      initialRecipientEmails: toEmails.join(', '),
      emails: notificationEmails,
      category: originalData.category,
      items: originalData.items,
      site: finalSite,
      subArea: finalSubArea,
      subAreaNumber: finalSubAreaNumber,
      userName: window.getSolicitedBy(user),
      currentUserEmail: user ? user.email : ''
    };
  });

  // FIX #2 (client guard): block send when To is empty or a chip is invalid.
  // Server also re-sanitizes per-recipient, but we stop here with a clear message
  // so one typo no longer silently kills the whole Graph send.
  const badCards = [];
  finalShipments.forEach(function(s, i) {
    if (!s.to || !window.parseEmailsLoose(s.to).length) badCards.push({ i: i, reason: 'empty' });
    else if ((s._badTo && s._badTo.length) || (s._badCc && s._badCc.length)) {
      badCards.push({ i: i, reason: 'invalid',
        detail: [].concat(s._badTo || [], s._badCc || []).join(', ') });
    }
    delete s._badTo; delete s._badCc;
  });
  if (badCards.length) {
    if (btn) { btn.disabled = false; btn.innerText = getI18nText('btn_try_again'); }
    const first = badCards[0];
    const msg = first.reason === 'empty'
      ? ('Email ' + (first.i + 1) + ': "To" is empty — add at least one recipient.')
      : ('Email ' + (first.i + 1) + ': invalid email(s): ' + first.detail + ' — double-click the red block to fix.');
    Swal.fire(getI18nText('msg_error'), msg, 'error');
    return;
  }

  google.script.run
    .withSuccessHandler(function(res) {
      const check = window.evaluateMassOrderResult_(finalShipments, res);
      if (check.allSaved) {
        window.cleanupPendingDrafts_();
        const savedData = check.savedResults;
        const emailWarning = res.emailConfigured === false || (Array.isArray(savedData) &&
          savedData.some(order => order && order.emailSent === false));
        // Surface the concrete reason (if any) so the message is actionable,
        // not just a generic "not configured."
        const firstEmailError = Array.isArray(savedData)
          ? savedData.find(order => order && order.emailError)?.emailError || ''
          : '';
        const emailHint = firstEmailError ? ` — ${firstEmailError}` : '';
        modalBody.innerHTML = `
          <div class="text-center p-3">
            <div class="mb-3">
                <i class="bi ${emailWarning ? 'bi-check-circle-fill text-warning' : 'bi-check-circle-fill text-success'}" style="font-size: 3rem;"></i>
            </div>
            <h4 class="fw-bold">${emailWarning ? 'Requirements Saved' : 'Requirements Generated!'}</h4>
            <p class="text-muted small">${emailWarning
              ? 'The requisition was saved, but email delivery is not configured in the API.' + emailHint
              : 'Documents have been saved and emails sent.'}</p>
            <hr>
            <div id="pdfDownloadList" class="text-start"></div>
          </div>
        `;

        // Apply translations to dynamically generated content
        if (typeof updateUI === 'function') {
          updateUI();
        }

        const downloadList = document.getElementById('pdfDownloadList');
        savedData.forEach(order => {
          const div = document.createElement('div');
          div.className = "d-flex justify-content-between align-items-center border rounded p-2 mb-2 bg-light";
          const emailStatus = order.emailSent
            ? `<span class="badge bg-success ms-2"><i class="bi bi-envelope-check"></i> ${getI18nText('email_status_sent').replace('{service}', order.emailService)}</span>`
            : `<span class="badge bg-warning ms-2"><i class="bi bi-envelope-slash"></i> ${order.emailError || 'Email not configured'}</span>`;
          div.innerHTML = `
            <div style="flex: 1;">
              <span class="small fw-bold">${order.orderId}</span>
              ${emailStatus}
            </div>
            ${order.pdfUrl ? `<a href="${order.pdfUrl}" target="_blank" class="btn btn-danger btn-sm ms-2" data-i18n="email_pdf_download">
              <i class="bi bi-file-pdf"></i> Download
            </a>` : ''}
          `;
          downloadList.appendChild(div);
        });

        if (btn) {
          btn.disabled = false;
          btn.innerText = getI18nText('btn_done_close');
          btn.className = "btn btn-primary px-4";
          btn.onclick = () => {
             const modalEl = document.getElementById('emailModal');
             document.getElementById('searchResults').innerHTML="";
             document.getElementById('itemSearch').value="";
             document.getElementById('itemSearch').focus();
             const modal = bootstrap.Modal.getInstance(modalEl);
             if (modal) modal.hide();
             if(window.refreshHistory) window.refreshHistory();
          };
        }
        
        const cancelBtn = modalFooter ? modalFooter.querySelector('.btn-secondary') : null;
        if (cancelBtn) cancelBtn.style.display = 'none';

        window.cart = [];
        window.draftNotes = '';
        window.currentDraftId = null;
        window.currentDraftIds = {};
        if (window.updateCartUI) window.updateCartUI();

      } else {
        window.saveUnsavedShipmentsAsDraft_(check.unsavedShipments, check.savedResults, check.failedReasons, res && res.message, function() {
          if (btn) {
            btn.disabled = false;
            btn.innerText = getI18nText('btn_try_again');
          }
          if (check.savedResults.length && window.refreshHistory) window.refreshHistory();
        });
      }
    })
    .withFailureHandler(function(err) {
      window.saveUnsavedShipmentsAsDraft_(finalShipments, [], {}, String(err), function() {
        if (btn) {
          btn.disabled = false;
          btn.innerText = getI18nText('btn_try_again');
        }
      });
    })
    .processMassOrders(finalShipments);
};

// Verify every submitted category returned a saved requisition orderId.
window.evaluateMassOrderResult_ = function(submittedShipments, res) {
  const list = Array.isArray(submittedShipments) ? submittedShipments : [];
  const data = (res && Array.isArray(res.data)) ? res.data : [];
  const savedResults = [];
  const unsavedShipments = [];
  const failedReasons = {};

  list.forEach(function(shipment, idx) {
    const catKey = String((shipment && shipment.category) || 'GENERAL').trim().toUpperCase();
    // Match by category first (new API), fallback to positional index for legacy responses
    let match = data.find(function(r) {
      return r && r.category && String(r.category).trim().toUpperCase() === catKey;
    });
    if (!match && data.length === list.length && data[idx] && !data[idx].category) {
      match = data[idx];
    }

    const isSaved = !!(match && match.saved !== false && String(match.orderId || '').trim());
    if (isSaved) {
      savedResults.push(match);
    } else {
      unsavedShipments.push(shipment);
      failedReasons[catKey] = (match && (match.error || match.emailError))
        || (res && res.message)
        || 'Requirement was not saved.';
    }
  });

  return {
    allSaved: list.length > 0 && unsavedShipments.length === 0,
    savedResults: savedResults,
    unsavedShipments: unsavedShipments,
    failedReasons: failedReasons
  };
};

// Delete drafts that were loaded for editing only after all categories saved.
window.cleanupPendingDrafts_ = function() {
  const ids = Array.isArray(window.pendingDraftIdsToDelete) ? window.pendingDraftIdsToDelete.filter(Boolean) : [];
  window.pendingDraftIdsToDelete = [];
  if (!ids.length) return;
  google.script.run
    .withSuccessHandler(function() {
      window.currentDraftId = null;
      window.currentDraftIds = {};
      invalidateReqDraftCache();
      if (window.updateDraftCount) window.updateDraftCount();
    })
    .withFailureHandler(function(err) {
      console.warn('Failed to delete finalized draft rows:', err);
    })
    .deleteDraftRows(ids);
};

// Auto-save any category shipments that failed to persist so nothing is lost.
window.saveUnsavedShipmentsAsDraft_ = function(unsavedShipments, savedResults, failedReasons, fallbackError, doneCb) {
  const unsaved = Array.isArray(unsavedShipments) ? unsavedShipments : [];
  const saved = Array.isArray(savedResults) ? savedResults : [];
  const reasons = failedReasons || {};

  // Keep only the unsaved categories' items in the cart
  const unsavedCatSet = new Set(unsaved.map(function(s) {
    return String((s && s.category) || 'GENERAL').trim().toUpperCase();
  }));
  window.cart = (window.cart || []).filter(function(item) {
    return unsavedCatSet.has(String((item && item.category) || 'GENERAL').trim().toUpperCase());
  });
  if (window.updateCartUI) window.updateCartUI();

  // Delete loaded drafts for categories that DID save
  const pendingIds = window.currentDraftIds || {};
  const savedDraftIdsToDelete = [];
  saved.forEach(function(r) {
    const k = String((r && r.category) || '').trim().toUpperCase();
    if (k && pendingIds[k]) {
      savedDraftIdsToDelete.push(pendingIds[k]);
      delete pendingIds[k];
    }
  });
  window.pendingDraftIdsToDelete = [];
  if (savedDraftIdsToDelete.length) {
    google.script.run
      .withSuccessHandler(function() { invalidateReqDraftCache(); if (window.updateDraftCount) window.updateDraftCount(); })
      .withFailureHandler(function() {})
      .deleteDraftRows(savedDraftIdsToDelete);
  }

  const esc = window.escapeHtml || function(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  };
  const savedHtml = saved.length
    ? '<div class="text-start small mb-2"><strong>Saved Requirements:</strong><ul class="mb-0">' +
        saved.map(function(r) {
          return '<li>' + esc((r.category || '') + (r.orderId ? ' — ' + r.orderId : '')) + '</li>';
        }).join('') +
      '</ul></div>'
    : '';
  const failedListHtml = unsaved.length
    ? '<ul class="mb-0">' + unsaved.map(function(s) {
        const k = String((s && s.category) || 'GENERAL').trim().toUpperCase();
        return '<li><b>' + esc(k) + '</b>: ' + esc(reasons[k] || fallbackError || 'Not saved') + '</li>';
      }).join('') + '</ul>'
    : esc(fallbackError || 'Not saved');

  const draftPayload = unsaved.map(function(s) {
    const k = String((s && s.category) || 'GENERAL').trim().toUpperCase();
    return {
      draftId: (window.currentDraftIds && window.currentDraftIds[k]) || undefined,
      to: s.to || s.emails || '',
      subject: s.subject || (getI18nText('email_preview_requirement_prefix') + k),
      body: s.body || window.draftNotes || 'Internal Requirement Generated',
      category: k,
      items: s.items || [],
      site: s.site || '',
      subArea: s.subArea || '',
      subAreaNumber: s.subAreaNumber || s.subAreaNo || '',
      userName: s.userName || '',
      currentUserEmail: s.currentUserEmail || ''
    };
  });

  if (!draftPayload.length) {
    Swal.fire({
      icon: 'error',
      title: getI18nText('msg_error'),
      html: savedHtml + '<div class="text-start small">' + failedListHtml + '</div>'
    });
    if (typeof doneCb === 'function') doneCb();
    return;
  }

  google.script.run
    .withSuccessHandler(function(draftRes) {
      if (draftRes && draftRes.success) {
        (draftRes.drafts || []).forEach(function(savedDraft) {
          if (savedDraft && savedDraft.draftId && savedDraft.category) {
            window.currentDraftIds = window.currentDraftIds || {};
            window.currentDraftIds[String(savedDraft.category).trim().toUpperCase()] = savedDraft.draftId;
          }
        });
        const remainingIds = Object.keys(window.currentDraftIds || {});
        window.currentDraftId = remainingIds.length === 1 ? window.currentDraftIds[remainingIds[0]] : null;
        invalidateReqDraftCache();
        if (window.updateDraftCount) window.updateDraftCount();
      }
      const draftNote = (draftRes && draftRes.success)
        ? '<div class="alert alert-warning py-2 small mt-2 mb-0"><i class="bi bi-pencil-square me-1"></i>Unsaved category(ies) were automatically saved to <strong>Drafts</strong>.</div>'
        : '<div class="alert alert-danger py-2 small mt-2 mb-0">Could not auto-save to Drafts — items remain in your cart.</div>';
      Swal.fire({
        icon: saved.length ? 'warning' : 'error',
        title: saved.length ? 'Partially Saved' : 'Not Saved — Moved to Draft',
        html: savedHtml + '<div class="text-start small"><strong>Not Saved:</strong>' + failedListHtml + '</div>' + draftNote
      });
      if (typeof doneCb === 'function') doneCb();
    })
    .withFailureHandler(function(draftErr) {
      Swal.fire({
        icon: 'error',
        title: saved.length ? 'Partially Saved' : getI18nText('msg_error'),
        html: savedHtml +
          '<div class="text-start small"><strong>Not Saved:</strong>' + failedListHtml + '</div>' +
          '<div class="alert alert-danger py-2 small mt-2 mb-0">Auto-draft failed (' + esc(String(draftErr)) + '). Items remain in your cart.</div>'
      });
      if (typeof doneCb === 'function') doneCb();
    })
    .saveDraft(draftPayload);
};

function getReqNotificationEmails() {
  const subAreaSelect = document.getElementById('subAreaSelect');
  const selectedSubAreaOption = subAreaSelect && subAreaSelect.selectedOptions
    ? subAreaSelect.selectedOptions[0]
    : null;
  const subAreaEmail = selectedSubAreaOption
    ? String(selectedSubAreaOption.getAttribute('data-subarea-email') || '').trim()
    : '';
  const input = document.getElementById('reqRelatedEmails');
  const enteredEmails = window.parseEmailsLoose(input ? input.value : '');
  const emails = window.parseEmailsLoose([subAreaEmail, enteredEmails.join(', ')].filter(Boolean).join(', '));
  const invalid = enteredEmails.filter(function(email) {
    return !window.EMAIL_RE.test(email);
  });
  const uniqueEmails = [];
  const seen = new Set();
  emails.forEach(function(email) {
    const key = email.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      uniqueEmails.push(email);
    }
  });
  return { emails: uniqueEmails.join(', '), invalid: invalid };
}

function resetButton(btn) {
  if (btn) {
    btn.disabled = false;
    btn.innerText = "Send & Save Order";
  }
}

// Auto-locking script block
(function() {
  const user = JSON.parse(localStorage.getItem('recon_user_secure'));
  const siteSelect = document.getElementById('siteSelect');

  if (!siteSelect || !user || !user.role) return;

  const access = typeof getReqDraftAccess_ === 'function' ? getReqDraftAccess_() : null;
  const roleLower = user.role.toLowerCase();
  const hasAllSiteScope = access
    ? access.allSites
    : (roleLower === 'admin' || roleLower === 'gm' || roleLower === 'office' || roleLower === 'manager');

  if (hasAllSiteScope) {
    // Bind site selection changes to trigger fresh live stock data updates for privileged routing profiles
    siteSelect.addEventListener('change', () => {
      if (typeof window.refreshLiveStock === 'function') window.refreshLiveStock();
    });
    return;
  }

  const observer = new MutationObserver(function(mutations, obs) {
    if (siteSelect.options.length > 1) {
      siteSelect.value = user.site;
      siteSelect.disabled = true;
      siteSelect.style.backgroundColor = "#e9ecef";
      
      console.log("🔒 Site selection locked via Observer: " + user.site);
      
      // Trigger standard initial live stock loading once locked to their exact site assignment
      if (typeof window.refreshLiveStock === 'function') window.refreshLiveStock();
      obs.disconnect();
    }
  });

  observer.observe(siteSelect, { childList: true });

  setTimeout(() => {
    if (siteSelect.disabled === false) {
       siteSelect.value = user.site;
       siteSelect.disabled = true;
       if (typeof window.refreshLiveStock === 'function') window.refreshLiveStock();
    }
    if (typeof window.applyCategoryLock === 'function') {
       window.applyCategoryLock('categorySelect');
    }
  }, 2000);
})();
