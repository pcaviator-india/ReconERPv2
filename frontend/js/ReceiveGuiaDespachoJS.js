// ================================================================
// ReceiveGuiaDespachoJS.js — Receive Incoming Guías de Despacho
// Site-locked for site users. Multi-select Guías, group by REQ,
// edit/confirm received qty, and Approve/Receive All.
// NOTE: Prices/costs are intentionally NOT displayed here.
// ================================================================
(function () {
  'use strict';

  const UNIT_LABELS = {
    '1': 'UNIDAD', '2': 'BULTO', '3': 'CAJA', '6': 'CM', '7': 'KG',
    '12': 'LITRO', '13': 'METRO', '15': 'PACK', '16': 'PIEZA', '19': 'TONELADA',
    '20': 'BOLSA', '21': 'SOBRE', '22': 'BLISTER', '23': 'JUEGO', '24': 'SET',
    '25': 'GRAMO', '26': 'QUINTAL', '27': 'MM', '28': 'KM', '29': 'PULGADA',
    '30': 'PIE', '31': 'MILILITRO', '32': 'M3', '33': 'GALON', '34': 'PAR',
    '35': 'DOCENA', '36': 'PLANCHA', '37': 'ROLLO', '38': 'HOJA', '39': 'PLIEGO',
    '40': 'TARRO', '41': 'BOTELLA', '42': 'BIDON', '43': 'TAMBOR', '44': 'SACO'
  };

  function escapeHtml(text) {
    if (text == null) return '';
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function unitLabel(id) {
    return UNIT_LABELS[String(id || '1')] || String(id || 'UN');
  }

  function getCurrentUser() {
    if (window.currentUser && typeof window.currentUser === 'object') return window.currentUser;
    try {
      return JSON.parse(localStorage.getItem('recon_user_secure') || 'null');
    } catch (e) {
      return null;
    }
  }

  function isSiteLockedUser(user) {
    if (!user) return false;
    const role = String(user.role || '').toLowerCase();
    // Admin, GM, Manager, Office can view all sites; site users are locked to their own site
    return !(role === 'admin' || role === 'gm' || role === 'manager' || role === 'office');
  }

  function statusBadge(status) {
    const s = String(status || 'pending').toLowerCase();
    if (s === 'received') return '<span class="badge bg-success">Received</span>';
    if (s === 'partial') return '<span class="badge bg-warning text-dark">Partial Received</span>';
    return '<span class="badge bg-secondary-subtle text-dark border">Pending</span>';
  }

  window.ReceiveGuiaModule = {
    guias: [],
    selectedGuiaIds: new Set(),
    items: [],
    siteLocked: false,
    userSite: '',

    init: async function () {
      this.selectedGuiaIds = new Set();
      this.guias = [];
      this.items = [];

      const user = getCurrentUser();
      this.userSite = (user && user.site) ? String(user.site).trim() : '';
      this.siteLocked = isSiteLockedUser(user) && !!this.userSite;

      this.attachEvents();
      await this.loadSites();
      await this.loadIncomingGuias();
      this.renderItems();
    },

    showAlert: function (msg, type = 'info') {
      const el = document.getElementById('rgdAlert');
      if (!el) return;
      el.className = `alert alert-${type} mb-3`;
      el.textContent = msg;
      el.classList.remove('d-none');
      clearTimeout(this._alertTimer);
      this._alertTimer = setTimeout(() => el.classList.add('d-none'), 6500);
    },

    attachEvents: function () {
      const siteSel = document.getElementById('rgdSiteFilter');
      if (siteSel) siteSel.onchange = () => this.loadIncomingGuias();

      const statusSel = document.getElementById('rgdStatusFilter');
      if (statusSel) statusSel.onchange = () => this.loadIncomingGuias();

      const searchEl = document.getElementById('rgdSearch');
      if (searchEl) {
        searchEl.onkeypress = (e) => {
          if (e.key === 'Enter') this.loadIncomingGuias();
        };
      }
    },

    loadSites: async function () {
      const siteSel = document.getElementById('rgdSiteFilter');
      const lockBadge = document.getElementById('rgdSiteLockBadge');
      const lockText = document.getElementById('rgdSiteLockText');
      if (!siteSel) return;

      try {
        const res = await RECON_API.getSites().catch(() => ({ data: [] }));
        const sites = (res && res.data) || [];

        if (this.siteLocked) {
          siteSel.innerHTML = `<option value="${escapeHtml(this.userSite)}" selected>${escapeHtml(this.userSite)}</option>`;
          siteSel.value = this.userSite;
          siteSel.disabled = true;
          if (lockBadge) lockBadge.classList.remove('d-none');
          if (lockText) lockText.textContent = `Site Locked: ${this.userSite}`;
        } else {
          siteSel.disabled = false;
          if (lockBadge) lockBadge.classList.add('d-none');
          siteSel.innerHTML = '<option value="">All Sites</option>' +
            sites.map((s) => `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}</option>`).join('');
        }
      } catch (err) {
        console.warn('[ReceiveGuia] Failed loading sites:', err);
      }
    },

    loadIncomingGuias: async function () {
      const tbody = document.getElementById('rgdGuiasBody');
      if (!tbody) return;
      tbody.innerHTML = '<tr><td colspan="9" class="text-center text-muted py-4">Loading incoming Guías...</td></tr>';

      try {
        const site = this.siteLocked
          ? this.userSite
          : (document.getElementById('rgdSiteFilter')?.value || '');
        const receive_status = document.getElementById('rgdStatusFilter')?.value || '';
        const search = (document.getElementById('rgdSearch')?.value || '').trim();

        const res = await RECON_API.getIncomingGuias({ site, receive_status, search, limit: 150 });
        this.guias = (res && res.data) || [];

        // Drop selections no longer present
        const validIds = new Set(this.guias.map((g) => Number(g.id)));
        Array.from(this.selectedGuiaIds).forEach((id) => {
          if (!validIds.has(id)) this.selectedGuiaIds.delete(id);
        });

        if (this.guias.length === 0) {
          tbody.innerHTML = '<tr><td colspan="9" class="text-center text-muted py-4">No incoming emitted Guías found for the selected filter.</td></tr>';
          this.items = [];
          this.renderItems();
          this.updateSummary();
          return;
        }

        tbody.innerHTML = this.guias.map((g) => {
          const id = Number(g.id);
          const checked = this.selectedGuiaIds.has(id) ? 'checked' : '';
          const emittedStr = g.emitted_at ? String(g.emitted_at).slice(0, 10) : (g.created_at ? String(g.created_at).slice(0, 10) : '');
          return `
            <tr class="${checked ? 'table-success-subtle' : ''}" style="cursor:pointer;" onclick="ReceiveGuiaModule.toggleGuiaRow(event, ${id})">
              <td class="ps-3">
                <input type="checkbox" class="rgd-guia-cb" data-id="${id}" ${checked} onclick="event.stopPropagation();" onchange="ReceiveGuiaModule.onGuiaToggle(${id}, this.checked)">
              </td>
              <td class="fw-bold text-primary">GD #${escapeHtml(g.guia_folio || '-')}</td>
              <td class="small text-muted">${escapeHtml(emittedStr)}</td>
              <td class="small">${escapeHtml(g.source_site || 'Store')}</td>
              <td class="small fw-semibold">${escapeHtml(g.target_site || '-')}</td>
              <td class="small">${escapeHtml(g.requisition_nos || 'Direct / Catalog')}</td>
              <td class="text-end small fw-semibold">${Number(g.total_qty_sent) || 0}</td>
              <td class="text-end small">${Number(g.total_qty_received) || 0}</td>
              <td>${statusBadge(g.receive_status)}</td>
            </tr>
          `;
        }).join('');

        if (this.selectedGuiaIds.size > 0) {
          await this.loadSelectedItems();
        } else {
          this.items = [];
          this.renderItems();
        }
        this.updateSummary();
      } catch (err) {
        console.error('[ReceiveGuia] loadIncomingGuias error:', err);
        tbody.innerHTML = `<tr><td colspan="9" class="text-center text-danger py-4">${escapeHtml(err.message || 'Error loading incoming Guías')}</td></tr>`;
      }
    },

    toggleGuiaRow: function (event, id) {
      const cb = document.querySelector(`.rgd-guia-cb[data-id="${id}"]`);
      if (!cb) return;
      cb.checked = !cb.checked;
      this.onGuiaToggle(id, cb.checked);
    },

    onGuiaToggle: async function (id, checked) {
      if (checked) this.selectedGuiaIds.add(Number(id));
      else this.selectedGuiaIds.delete(Number(id));
      await this.loadSelectedItems();
      this.updateSummary();
    },

    toggleAllGuias: async function (checked) {
      this.selectedGuiaIds.clear();
      document.querySelectorAll('.rgd-guia-cb').forEach((cb) => {
        cb.checked = !!checked;
        if (checked) this.selectedGuiaIds.add(Number(cb.dataset.id));
      });
      await this.loadSelectedItems();
      this.updateSummary();
    },

    selectAllOpenGuias: async function () {
      this.selectedGuiaIds.clear();
      this.guias.forEach((g) => {
        if (String(g.receive_status || 'pending').toLowerCase() !== 'received') {
          this.selectedGuiaIds.add(Number(g.id));
        }
      });
      document.querySelectorAll('.rgd-guia-cb').forEach((cb) => {
        cb.checked = this.selectedGuiaIds.has(Number(cb.dataset.id));
      });
      await this.loadSelectedItems();
      this.updateSummary();
    },

    clearSelectedGuias: function () {
      this.selectedGuiaIds.clear();
      document.querySelectorAll('.rgd-guia-cb').forEach((cb) => { cb.checked = false; });
      const checkAll = document.getElementById('rgdCheckAllGuias');
      if (checkAll) checkAll.checked = false;
      this.items = [];
      this.renderItems();
      this.updateSummary();
    },

    loadSelectedItems: async function () {
      const container = document.getElementById('rgdItemsContainer');
      if (this.selectedGuiaIds.size === 0) {
        this.items = [];
        this.renderItems();
        return;
      }
      if (container) {
        container.innerHTML = '<div class="text-center text-muted py-4">Loading items for selected Guías...</div>';
      }
      try {
        const res = await RECON_API.getIncomingGuiaItems(Array.from(this.selectedGuiaIds));
        this.items = (res && res.data) || [];
        this.renderItems();
      } catch (err) {
        console.error('[ReceiveGuia] loadSelectedItems error:', err);
        if (container) {
          container.innerHTML = `<div class="alert alert-danger mb-0">${escapeHtml(err.message || 'Error loading items')}</div>`;
        }
      }
    },

    renderItems: function () {
      const container = document.getElementById('rgdItemsContainer');
      if (!container) return;

      if (!this.items.length) {
        container.innerHTML = '<div class="text-center text-muted py-4">Select one or more Guías above to view and confirm their items.</div>';
        this.updateSummary();
        return;
      }

      // Group items by REQ (catalog items go into "Direct / Catalog Items")
      const groups = new Map();
      this.items.forEach((it, idx) => {
        const key = (it.source_type === 'requisition' && it.source_ref) ? it.source_ref : 'DIRECT_CATALOG';
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            label: key === 'DIRECT_CATALOG' ? 'Direct / Catalog Items (Intra-Site Transfer)' : key,
            isReq: key !== 'DIRECT_CATALOG',
            guias: new Set(),
            entries: []
          });
        }
        const g = groups.get(key);
        if (it.guia_folio) g.guias.add(`GD #${it.guia_folio}`);
        g.entries.push({ it, idx });
      });

      let html = '';
      groups.forEach((grp) => {
        const groupId = grp.key.replace(/[^a-zA-Z0-9_-]/g, '_');
        const foliosText = Array.from(grp.guias).join(', ');

        html += `
          <div class="border rounded-3 mb-3 overflow-hidden">
            <div class="bg-light px-3 py-2 d-flex justify-content-between align-items-center flex-wrap gap-2 border-bottom">
              <div class="d-flex align-items-center gap-2">
                <input type="checkbox" class="form-check-input mt-0" checked onchange="ReceiveGuiaModule.toggleGroup('${groupId}', this.checked)">
                <span class="fw-bold ${grp.isReq ? 'text-primary' : 'text-secondary'}">
                  <i class="bi ${grp.isReq ? 'bi-file-earmark-text' : 'bi-box-seam'} me-1"></i>${escapeHtml(grp.label)}
                </span>
                ${foliosText ? `<span class="badge bg-info-subtle text-info-emphasis border">${escapeHtml(foliosText)}</span>` : ''}
              </div>
              <span class="small text-muted">${grp.entries.length} line(s)</span>
            </div>
            <div class="table-responsive">
              <table class="table table-sm align-middle mb-0">
                <thead class="table-white small text-muted">
                  <tr>
                    <th style="width:36px;" class="ps-3"></th>
                    <th>Guía No</th>
                    <th>GEO</th>
                    <th>P/N</th>
                    <th>Description</th>
                    <th class="text-end">Sent</th>
                    <th class="text-end">Prev Recv</th>
                    <th style="width:115px;">Receive Qty</th>
                    <th>Unit</th>
                    <th style="min-width:150px;">Notes</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  ${grp.entries.map(({ it, idx }) => {
                    const rem = Number(it.remaining_qty) || 0;
                    const disabled = rem <= 0 ? 'disabled' : '';
                    const checked = rem > 0 ? 'checked' : '';
                    return `
                      <tr class="${rem <= 0 ? 'table-light text-muted' : ''}">
                        <td class="ps-3">
                          <input type="checkbox" class="rgd-item-cb rgd-group-${groupId}" data-idx="${idx}" ${checked} ${disabled} onchange="ReceiveGuiaModule.updateSummary()">
                        </td>
                        <td class="small fw-semibold">GD #${escapeHtml(it.guia_folio || '-')}</td>
                        <td class="small fw-semibold">${escapeHtml(it.geo || '-')}</td>
                        <td class="small">${escapeHtml(it.pn || '-')}</td>
                        <td class="small">${escapeHtml(it.descripcion)}</td>
                        <td class="text-end small">${Number(it.cantidad) || 0}</td>
                        <td class="text-end small">${Number(it.received_qty) || 0}</td>
                        <td>
                          <input type="number" min="0" step="any" class="form-control form-control-sm rgd-item-qty"
                                 data-idx="${idx}" value="${rem}" ${disabled} oninput="ReceiveGuiaModule.updateSummary()">
                        </td>
                        <td class="small">${escapeHtml(unitLabel(it.unidad))}</td>
                        <td>
                          <input type="text" class="form-control form-control-sm rgd-item-note"
                                 data-idx="${idx}" placeholder="Shortage / note..." value="" ${disabled}>
                        </td>
                        <td>${statusBadge(it.receive_status)}</td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
          </div>
        `;
      });

      container.innerHTML = html;
      this.updateSummary();
    },

    toggleGroup: function (groupId, checked) {
      document.querySelectorAll(`.rgd-group-${groupId}:not(:disabled)`).forEach((cb) => {
        cb.checked = !!checked;
      });
      this.updateSummary();
    },

    toggleAllItems: function (checked) {
      document.querySelectorAll('.rgd-item-cb:not(:disabled)').forEach((cb) => {
        cb.checked = !!checked;
      });
      this.updateSummary();
    },

    updateSummary: function () {
      const checkedItems = Array.from(document.querySelectorAll('.rgd-item-cb:checked'));
      let totalQty = 0;
      checkedItems.forEach((cb) => {
        const idx = cb.dataset.idx;
        const inp = document.querySelector(`.rgd-item-qty[data-idx="${idx}"]`);
        totalQty += Math.max(0, parseFloat(inp ? inp.value : 0) || 0);
      });

      const gBadge = document.getElementById('rgdSelectedGuiasBadge');
      if (gBadge) gBadge.textContent = `${this.selectedGuiaIds.size} selected`;

      const iBadge = document.getElementById('rgdSelectedItemsBadge');
      if (iBadge) iBadge.textContent = `${checkedItems.length} selected`;

      const sumEl = document.getElementById('rgdSummaryText');
      if (sumEl) {
        sumEl.textContent = `${this.selectedGuiaIds.size} Guía(s) selected • ${checkedItems.length} item(s) selected • Total receive qty: ${totalQty}`;
      }

      const btn = document.getElementById('rgdBtnReceiveAll');
      if (btn) btn.disabled = checkedItems.length === 0 || totalQty <= 0;
    },

    submitReceive: async function () {
      const payloadItems = [];
      let partialCount = 0;

      document.querySelectorAll('.rgd-item-cb:checked').forEach((cb) => {
        const idx = parseInt(cb.dataset.idx, 10);
        const it = this.items[idx];
        const qtyEl = document.querySelector(`.rgd-item-qty[data-idx="${idx}"]`);
        const noteEl = document.querySelector(`.rgd-item-note[data-idx="${idx}"]`);
        const qty = parseFloat(qtyEl ? qtyEl.value : 0) || 0;
        if (it && qty > 0) {
          if (qty < (Number(it.remaining_qty) || 0)) partialCount++;
          payloadItems.push({
            guia_item_id: it.guia_item_id,
            receive_qty: qty,
            notes: noteEl ? String(noteEl.value || '').trim() : ''
          });
        }
      });

      if (!payloadItems.length) {
        this.showAlert('Select at least one item with a receive quantity greater than 0.', 'warning');
        return;
      }

      const confirmMsg = partialCount > 0
        ? `Confirm receipt of ${payloadItems.length} item(s) (${partialCount} partial)? Partial items will be marked "Partial Received" and full items "Final Received".`
        : `Confirm full receipt of ${payloadItems.length} item(s)? Linked REQs and Quotes will be marked "Final Received".`;

      if (typeof Swal !== 'undefined') {
        const res = await Swal.fire({
          title: 'Confirm Guía Receipt',
          text: confirmMsg,
          icon: 'question',
          showCancelButton: true,
          confirmButtonColor: '#198754',
          confirmButtonText: 'Approve & Receive'
        });
        if (!res.isConfirmed) return;
      } else if (!window.confirm(confirmMsg)) {
        return;
      }

      const btn = document.getElementById('rgdBtnReceiveAll');
      if (btn) btn.disabled = true;

      try {
        const receive_notes = (document.getElementById('rgdGlobalNotes')?.value || '').trim();
        const res = await RECON_API.receiveGuiaDespachoItems({
          guia_log_ids: Array.from(this.selectedGuiaIds),
          receive_notes,
          items: payloadItems
        });
        this.showAlert((res && res.message) || 'Items received successfully.', 'success');
        const notesEl = document.getElementById('rgdGlobalNotes');
        if (notesEl) notesEl.value = '';
        await this.loadIncomingGuias();
      } catch (err) {
        console.error('[ReceiveGuia] submitReceive error:', err);
        this.showAlert('Receive failed: ' + err.message, 'danger');
      } finally {
        this.updateSummary();
      }
    }
  };

  window.initReceiveGuiaDespachoModule = function () {
    window.ReceiveGuiaModule.init();
  };
})();
