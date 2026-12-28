// ================================================================
// GuiaDespachoJS.js — Create Guía de Despacho & InputDTE Bridge
// ================================================================
(function () {
  'use strict';

  const MAX_LINES_PER_GUIA = 60;
  const MAX_DESC_LENGTH = 70;
  const INPUTSOFT_DEFAULT_URL = 'https://apps.inputsoft.cl/AppWeb/Appdtebo/w_master-pages';

  // Exact #ddlUnidad options from InputSoft DocumentoDetalle
  const INPUTSOFT_UNITS = [
    { value: '1', text: 'UNIDAD' },
    { value: '42', text: 'BIDON' },
    { value: '22', text: 'BLISTER' },
    { value: '20', text: 'BOLSA' },
    { value: '41', text: 'BOTELLA' },
    { value: '2', text: 'BULTO' },
    { value: '3', text: 'CAJA' },
    { value: '6', text: 'CM' },
    { value: '35', text: 'DOCENA' },
    { value: '33', text: 'GALON' },
    { value: '25', text: 'GRAMO' },
    { value: '38', text: 'HOJA' },
    { value: '23', text: 'JUEGO' },
    { value: '7', text: 'KG' },
    { value: '28', text: 'KM' },
    { value: '12', text: 'LITRO' },
    { value: '32', text: 'M3' },
    { value: '13', text: 'METRO' },
    { value: '31', text: 'MILILITRO' },
    { value: '27', text: 'MM' },
    { value: '15', text: 'PACK' },
    { value: '34', text: 'PAR' },
    { value: '30', text: 'PIE' },
    { value: '16', text: 'PIEZA' },
    { value: '36', text: 'PLANCHA' },
    { value: '39', text: 'PLIEGO' },
    { value: '29', text: 'PULGADA' },
    { value: '26', text: 'QUINTAL' },
    { value: '37', text: 'ROLLO' },
    { value: '44', text: 'SACO' },
    { value: '24', text: 'SET' },
    { value: '21', text: 'SOBRE' },
    { value: '43', text: 'TAMBOR' },
    { value: '40', text: 'TARRO' },
    { value: '19', text: 'TONELADA' }
  ];

  const UNIT_ALIAS_MAP = {
    '1': '1', 'UN': '1', 'UNI': '1', 'UND': '1', 'UNIDAD': '1', 'UNIDADES': '1', 'EA': '1', 'EACH': '1', 'UNIT': '1', 'PC': '1', 'PCS': '1', 'U': '1',
    '2': '2', 'BULTO': '2', 'BULTOS': '2',
    '3': '3', 'CAJA': '3', 'CAJAS': '3', 'CJ': '3', 'BOX': '3',
    '6': '6', 'CM': '6',
    '7': '7', 'KG': '7', 'KGS': '7', 'KILO': '7', 'KILOS': '7', 'KILOGRAMO': '7',
    '12': '12', 'L': '12', 'LT': '12', 'LTS': '12', 'LITRO': '12', 'LITROS': '12', 'LTR': '12',
    '13': '13', 'M': '13', 'MT': '13', 'MTS': '13', 'METRO': '13', 'METROS': '13',
    '15': '15', 'PACK': '15', 'PK': '15', 'PAQ': '15', 'PAQUETE': '15',
    '16': '16', 'PIEZA': '16', 'PZ': '16', 'PZA': '16',
    '19': '19', 'TON': '19', 'TONELADA': '19',
    '20': '20', 'BOLSA': '20', 'BAG': '20',
    '21': '21', 'SOBRE': '21',
    '22': '22', 'BLISTER': '22',
    '23': '23', 'JUEGO': '23', 'KIT': '23',
    '24': '24', 'SET': '24',
    '25': '25', 'G': '25', 'GR': '25', 'GRAMO': '25', 'GRAMOS': '25',
    '27': '27', 'MM': '27',
    '28': '28', 'KM': '28',
    '29': '29', 'IN': '29', 'PULG': '29', 'PULGADA': '29',
    '30': '30', 'FT': '30', 'PIE': '30', 'PIES': '30',
    '31': '31', 'ML': '31', 'MILILITRO': '31',
    '32': '32', 'M3': '32',
    '33': '33', 'GAL': '33', 'GALON': '33', 'GLN': '33',
    '34': '34', 'PAR': '34', 'PR': '34', 'PAIR': '34',
    '35': '35', 'DOC': '35', 'DOCENA': '35',
    '36': '36', 'PLANCHA': '36',
    '37': '37', 'RL': '37', 'ROLLO': '37', 'ROLL': '37',
    '38': '38', 'HOJA': '38',
    '39': '39', 'PLIEGO': '39',
    '40': '40', 'TARRO': '40',
    '41': '41', 'BOTELLA': '41', 'BTL': '41',
    '42': '42', 'BIDON': '42',
    '43': '43', 'TAMBOR': '43', 'DRUM': '43',
    '44': '44', 'SACO': '44'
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

  function normalizeUnitId(raw) {
    const key = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    return UNIT_ALIAS_MAP[key] || '1';
  }

  function unitTextById(unitId) {
    const found = INPUTSOFT_UNITS.find((u) => u.value === String(unitId));
    return found ? found.text : 'UNIDAD';
  }

  function extractNumericLineId(geo, productId, fallbackLineNo) {
    const digits = String(geo || '').replace(/\D+/g, '');
    if (digits) {
      const parsed = parseInt(digits, 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    if (productId && !isNaN(Number(productId)) && Number(productId) > 0) {
      return Number(productId);
    }
    return fallbackLineNo || 1;
  }

  function splitDescription(rawDesc, existingObs, maxLen = MAX_DESC_LENGTH) {
    const clean = String(rawDesc || '').trim().replace(/\s+/g, ' ');
    const obs = String(existingObs || '').trim();
    if (clean.length <= maxLen) {
      return { descripcion: clean, observacion: obs };
    }
    let cut = clean.lastIndexOf(' ', maxLen);
    if (cut < Math.floor(maxLen * 0.5)) cut = maxLen;
    const head = clean.slice(0, cut).trim();
    const tail = clean.slice(cut).trim();
    return {
      descripcion: head,
      observacion: tail ? (obs ? `${tail} | ${obs}` : tail) : obs
    };
  }

  function generateUuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'gd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  }

  window.GuiaDespachoModule = {
    requisitions: [],
    selectedReq: null,
    selectedReqItems: [],
    productsLoaded: false,
    productPage: 1,
    cart: [],
    extensionConnected: false,
    _messageListenerAttached: false,
    _pendingAckResolvers: {},

    init: function () {
      this.cart = [];
      this.selectedReq = null;
      this.selectedReqItems = [];
      this.productsLoaded = false;
      this.productPage = 1;

      const fechaEl = document.getElementById('gdRefFecha');
      if (fechaEl && !fechaEl.value) {
        fechaEl.value = new Date().toISOString().slice(0, 10);
      }

      this.attachEvents();
      this.attachBridgeListener();
      this.pingExtension();
      this.loadReferenceFilters();
      this.loadRequisitions();
      this.refreshPendingFolioCount();
      this.renderCart();
    },

    refresh: function () {
      this.loadRequisitions();
      this.refreshPendingFolioCount();
      const histPane = document.getElementById('gdHistoryPane');
      if (histPane && histPane.classList.contains('show')) {
        this.loadHistory();
      }
    },

    showAlert: function (msg, type = 'info') {
      const el = document.getElementById('gdAlert');
      if (!el) return;
      el.className = `alert alert-${type} mb-3`;
      el.textContent = msg;
      el.classList.remove('d-none');
      clearTimeout(this._alertTimer);
      this._alertTimer = setTimeout(() => {
        el.classList.add('d-none');
      }, 6000);
    },

    attachEvents: function () {
      const reqSearch = document.getElementById('gdReqSearch');
      if (reqSearch) {
        reqSearch.onkeypress = (e) => {
          if (e.key === 'Enter') this.loadRequisitions();
        };
      }
      const siteFilter = document.getElementById('gdReqSiteFilter');
      if (siteFilter) siteFilter.onchange = () => this.loadRequisitions();
      const statusFilter = document.getElementById('gdReqStatusFilter');
      if (statusFilter) statusFilter.onchange = () => this.loadRequisitions();

      const prodSearch = document.getElementById('gdProdSearch');
      if (prodSearch) {
        prodSearch.onkeypress = (e) => {
          if (e.key === 'Enter') this.searchProducts(1);
        };
      }
      const prodCat = document.getElementById('gdProdCategoryFilter');
      if (prodCat) prodCat.onchange = () => this.searchProducts(1);

      const histSearch = document.getElementById('gdHistSearch');
      if (histSearch) {
        histSearch.onkeypress = (e) => {
          if (e.key === 'Enter') this.loadHistory();
        };
      }
      const histStatus = document.getElementById('gdHistStatusFilter');
      if (histStatus) histStatus.onchange = () => this.loadHistory();

      const includeRefCb = document.getElementById('gdIncludeRef');
      const refFields = document.getElementById('gdRefFields');
      if (includeRefCb && refFields) {
        includeRefCb.onchange = () => {
          refFields.style.opacity = includeRefCb.checked ? '1' : '0.45';
          refFields.querySelectorAll('input, select').forEach((inp) => {
            inp.disabled = !includeRefCb.checked;
          });
        };
      }
    },

    attachBridgeListener: function () {
      if (this._messageListenerAttached) return;
      this._messageListenerAttached = true;

      window.addEventListener('message', (event) => {
        if (event.source !== window || event.origin !== window.location.origin) return;
        const data = event.data;
        if (!data || typeof data !== 'object') return;

        if (data.type === 'RECON_GUIA_BRIDGE_READY' || data.type === 'RECON_GUIA_BRIDGE_PONG') {
          this.setExtensionStatus(true, data.version || '1.0');
        } else if (data.type === 'RECON_GUIA_ACK' && data.requestId) {
          const resolver = this._pendingAckResolvers[data.requestId];
          if (resolver) {
            delete this._pendingAckResolvers[data.requestId];
            resolver(data);
          }
        }
      });
    },

    setExtensionStatus: function (connected, version) {
      this.extensionConnected = !!connected;
      const badge = document.getElementById('gdExtStatusBadge');
      const text = document.getElementById('gdExtStatusText');
      if (!badge || !text) return;

      if (connected) {
        badge.className = 'badge bg-success text-white px-3 py-2';
        text.textContent = `InputDTE Extension Connected${version ? ' (v' + version + ')' : ''}`;
      } else {
        badge.className = 'badge bg-warning text-dark px-3 py-2';
        text.textContent = 'InputDTE Extension Not Detected (Click for Setup)';
      }
    },

    pingExtension: function () {
      if (document.documentElement.dataset.reconInputdteBridge) {
        this.setExtensionStatus(true, document.documentElement.dataset.reconInputdteBridge);
        return;
      }
      this.setExtensionStatus(false);
      window.postMessage({ type: 'RECON_GUIA_BRIDGE_PING' }, window.location.origin);
      setTimeout(() => {
        if (document.documentElement.dataset.reconInputdteBridge) {
          this.setExtensionStatus(true, document.documentElement.dataset.reconInputdteBridge);
        }
      }, 600);
    },

    showExtensionHelp: function () {
      const el = document.getElementById('gdExtHelpModal');
      if (el && typeof bootstrap !== 'undefined') {
        bootstrap.Modal.getOrCreateInstance(el).show();
      }
    },

    applyReconInternalPreset: function () {
      document.getElementById('gdRutReceptor').value = '77634636-5';
      document.getElementById('gdRazonSocial').value = 'RECON DRILLING CHILE SPA';
      document.getElementById('gdTipoTraslado').value = '5';
      document.getElementById('gdFormaPago').value = '8508';
      this.showAlert('Applied RECON Internal Transfer preset (77634636-5, Traslados internos).', 'info');
    },

    clearHeaderPreset: function () {
      document.getElementById('gdRutReceptor').value = '';
      document.getElementById('gdRazonSocial').value = '';
      document.getElementById('gdTipoTraslado').value = '1';
      document.getElementById('gdFormaPago').value = '8507';
    },

    loadReferenceFilters: async function () {
      try {
        const [sitesRes, catsRes] = await Promise.all([
          RECON_API.getSites().catch(() => ({ data: [] })),
          RECON_API.getCategories().catch(() => ({ data: [] }))
        ]);

        const siteSel = document.getElementById('gdReqSiteFilter');
        const fromSel = document.getElementById('gdSourceSite');
        const toSel = document.getElementById('gdTargetSite');
        const sites = (sitesRes && sitesRes.data) || [];
        this.sites = sites;

        if (siteSel) {
          siteSel.innerHTML = '<option value="">All Sites / Faenas</option>' +
            sites.map((s) => `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)}</option>`).join('');
        }
        const siteOptions = '<option value="">Select Site...</option>' +
          sites.map((s) => `<option value="${escapeHtml(s.name)}" data-site-id="${s.id}">${escapeHtml(s.name)}</option>`).join('');
        if (fromSel) {
          fromSel.innerHTML = siteOptions;
          const store = sites.find((s) => String(s.name || '').trim().toLowerCase() === 'store') ||
            sites.find((s) => String(s.name || '').toLowerCase().includes('store') || String(s.name || '').toLowerCase().includes('bodega'));
          if (store) fromSel.value = store.name;
        }
        if (toSel) {
          toSel.innerHTML = siteOptions;
        }

        const catSel = document.getElementById('gdProdCategoryFilter');
        if (catSel) {
          const cats = (catsRes && catsRes.data) || [];
          catSel.innerHTML = '<option value="">All Categories</option>' +
            cats.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
        }
      } catch (err) {
        console.warn('[GuiaDespacho] Failed loading filters:', err);
      }
    },

    loadRequisitions: async function () {
      const tbody = document.getElementById('gdReqListBody');
      if (!tbody) return;
      tbody.innerHTML = '<tr><td colspan="5" class="text-center text-muted py-4">Loading requisitions...</td></tr>';

      try {
        const search = (document.getElementById('gdReqSearch')?.value || '').trim();
        const site = document.getElementById('gdReqSiteFilter')?.value || '';
        const status = document.getElementById('gdReqStatusFilter')?.value || '';

        const res = await RECON_API.getGuiaRequisitions({ search, site, status, limit: 100 });
        this.requisitions = (res && res.data) || [];

        if (this.requisitions.length === 0) {
          tbody.innerHTML = '<tr><td colspan="5" class="text-center text-muted py-4">No requisitions found.</td></tr>';
          return;
        }

        tbody.innerHTML = this.requisitions.map((r) => {
          const dateStr = r.created_at ? String(r.created_at).slice(0, 10) : '';
          const active = this.selectedReq && this.selectedReq.id === r.id ? 'table-primary' : '';
          return `
            <tr class="${active}" style="cursor:pointer;" onclick="GuiaDespachoModule.selectRequisition('${escapeHtml(r.id)}')">
              <td class="fw-semibold text-primary">${escapeHtml(r.requisition_no)}</td>
              <td class="small">${escapeHtml(r.site_name || '-')}</td>
              <td class="small text-muted">${escapeHtml(dateStr)}</td>
              <td><span class="badge bg-light text-dark border">${escapeHtml(r.status || 'Pending')}</span></td>
              <td class="text-end fw-semibold">${Number(r.item_count) || 0}</td>
            </tr>
          `;
        }).join('');
      } catch (err) {
        console.error('[GuiaDespacho] loadRequisitions error:', err);
        tbody.innerHTML = `<tr><td colspan="5" class="text-center text-danger py-4">${escapeHtml(err.message || 'Error loading requisitions')}</td></tr>`;
      }
    },

    selectRequisition: async function (reqId) {
      const tbody = document.getElementById('gdReqItemsBody');
      const titleEl = document.getElementById('gdSelectedReqTitle');
      const metaEl = document.getElementById('gdSelectedReqMeta');
      const btnSel = document.getElementById('gdBtnAddSelReq');
      const btnAll = document.getElementById('gdBtnAddAllReq');

      if (tbody) tbody.innerHTML = '<tr><td colspan="9" class="text-center text-muted py-4">Loading items...</td></tr>';

      try {
        const res = await RECON_API.getGuiaRequisitionItems(reqId);
        const payload = res && res.data;
        if (!payload || !payload.requisition) {
          throw new Error('Requisition details not found');
        }

        this.selectedReq = payload.requisition;
        this.selectedReqItems = payload.items || [];

        // Re-highlight selected row
        this.loadRequisitionsHighlightOnly();

        if (titleEl) titleEl.textContent = `${this.selectedReq.requisition_no}`;
        if (metaEl) metaEl.textContent = `${this.selectedReq.site_name || ''} • ${this.selectedReq.requested_by_name || ''}`;

        const hasItems = this.selectedReqItems.length > 0;
        if (btnSel) btnSel.disabled = !hasItems;
        if (btnAll) btnAll.disabled = !hasItems;
        const checkAll = document.getElementById('gdReqCheckAll');
        if (checkAll) checkAll.checked = hasItems;

        if (!hasItems) {
          tbody.innerHTML = '<tr><td colspan="9" class="text-center text-muted py-4">No line items on this requisition.</td></tr>';
          return;
        }

        tbody.innerHTML = this.selectedReqItems.map((it, idx) => {
          const defaultQty = it.remaining_qty > 0 ? it.remaining_qty : (it.quantity_requested || 1);
          const desc = it.description_es || it.description || it.product_name || '';
          return `
            <tr>
              <td><input type="checkbox" class="gd-req-item-cb" data-idx="${idx}" checked></td>
              <td class="small fw-semibold">${escapeHtml(it.geo || '-')}</td>
              <td class="small">${escapeHtml(it.pn || '-')}</td>
              <td class="small">${escapeHtml(desc)}</td>
              <td class="text-end small">${it.quantity_requested}</td>
              <td class="text-end small fw-semibold">${it.remaining_qty}</td>
              <td>
                <input type="number" min="0.01" step="any" class="form-control form-control-sm gd-req-qty" data-idx="${idx}" value="${defaultQty}">
              </td>
              <td class="small">${escapeHtml(it.unit || 'UN')}</td>
              <td class="text-end small">${Number(it.cost || 0).toLocaleString()}</td>
            </tr>
          `;
        }).join('');
      } catch (err) {
        console.error('[GuiaDespacho] selectRequisition error:', err);
        if (tbody) tbody.innerHTML = `<tr><td colspan="9" class="text-center text-danger py-4">${escapeHtml(err.message)}</td></tr>`;
      }
    },

    loadRequisitionsHighlightOnly: function () {
      const tbody = document.getElementById('gdReqListBody');
      if (!tbody || !this.selectedReq) return;
      const rows = tbody.querySelectorAll('tr');
      this.requisitions.forEach((r, idx) => {
        if (!rows[idx]) return;
        rows[idx].classList.toggle('table-primary', r.id === this.selectedReq.id);
      });
    },

    toggleAllReqCheckboxes: function (checked) {
      document.querySelectorAll('.gd-req-item-cb').forEach((cb) => {
        cb.checked = !!checked;
      });
    },

    addSelectedReqItems: function () {
      if (!this.selectedReq || !this.selectedReqItems.length) return;
      let added = 0;
      document.querySelectorAll('.gd-req-item-cb:checked').forEach((cb) => {
        const idx = parseInt(cb.dataset.idx, 10);
        const item = this.selectedReqItems[idx];
        const qtyInput = document.querySelector(`.gd-req-qty[data-idx="${idx}"]`);
        const qty = parseFloat(qtyInput ? qtyInput.value : item.remaining_qty) || 1;
        if (item && qty > 0) {
          this.addCartItem({
            sourceType: 'requisition',
            sourceRef: this.selectedReq.requisition_no,
            productId: item.product_id,
            geo: item.geo || '',
            pn: item.pn || '',
            rawDesc: item.description_es || item.description || item.product_name || item.geo || 'ITEM',
            unit: item.unit || 'UN',
            precio: Number(item.cost) || 0,
            cantidad: qty,
            extraObs: item.item_notes || ''
          });
          added++;
        }
      });
      if (added > 0) {
        this.autoFillRefFromReq(this.selectedReq);
        this.renderCart();
        this.showAlert(`Added ${added} item(s) from ${this.selectedReq.requisition_no}.`, 'success');
      } else {
        this.showAlert('Please check at least one requisition item with quantity > 0.', 'warning');
      }
    },

    addAllReqItems: function () {
      this.toggleAllReqCheckboxes(true);
      this.addSelectedReqItems();
    },

    autoFillRefFromReq: function (reqObj) {
      if (!reqObj) return;
      const docEl = document.getElementById('gdRefDoc');
      const glosaEl = document.getElementById('gdRefGlosa');
      if (docEl) {
        const existing = String(docEl.value || '').trim();
        if (!existing) {
          docEl.value = reqObj.requisition_no;
        } else if (!existing.split(/\s*,\s*/).includes(reqObj.requisition_no)) {
          docEl.value = `${existing}, ${reqObj.requisition_no}`;
        }
      }
      if (glosaEl && !String(glosaEl.value || '').trim()) {
        glosaEl.value = `Requerimiento ${reqObj.requisition_no}${reqObj.site_name ? ' - ' + reqObj.site_name : ''}`;
      }
      // Auto-fill Destination Site from REQ, and lock Source Site to Store for REQ dispatches
      const toSel = document.getElementById('gdTargetSite');
      if (toSel && reqObj.site_name && !toSel.value) {
        toSel.value = reqObj.site_name;
      }
      const fromSel = document.getElementById('gdSourceSite');
      if (fromSel && Array.isArray(this.sites)) {
        const store = this.sites.find((s) => String(s.name || '').trim().toLowerCase() === 'store') ||
          this.sites.find((s) => String(s.name || '').toLowerCase().includes('store') || String(s.name || '').toLowerCase().includes('bodega'));
        if (store) {
          fromSel.value = store.name;
          fromSel.disabled = true;
        }
      }
    },

    ensureProductsLoaded: function () {
      if (!this.productsLoaded) {
        this.searchProducts(1);
      }
    },

    searchProducts: async function (page = 1) {
      const tbody = document.getElementById('gdProdListBody');
      const pagEl = document.getElementById('gdProdPagination');
      if (!tbody) return;
      this.productPage = page;
      tbody.innerHTML = '<tr><td colspan="8" class="text-center text-muted py-4">Searching products...</td></tr>';

      try {
        const search = (document.getElementById('gdProdSearch')?.value || '').trim();
        const category = document.getElementById('gdProdCategoryFilter')?.value || '';
        const res = await RECON_API.getProducts({ search, category, page, limit: 30 });
        this.productsLoaded = true;
        this._lastProducts = (res && res.data) || [];
        const pag = (res && res.pagination) || { page: 1, pages: 1, total: this._lastProducts.length };

        if (this._lastProducts.length === 0) {
          tbody.innerHTML = '<tr><td colspan="8" class="text-center text-muted py-4">No products found.</td></tr>';
          if (pagEl) pagEl.innerHTML = '';
          return;
        }

        tbody.innerHTML = this._lastProducts.map((p, idx) => {
          const desc = p.description_es || p.description || p.name || '';
          return `
            <tr>
              <td class="small fw-semibold">${escapeHtml(p.geo)}</td>
              <td class="small">${escapeHtml(p.pn || '-')}</td>
              <td class="small">${escapeHtml(desc)}</td>
              <td class="small text-muted">${escapeHtml(p.category_name || '-')}</td>
              <td class="small">${escapeHtml(p.unit || 'UN')}</td>
              <td class="text-end small">${Number(p.cost || 0).toLocaleString()}</td>
              <td>
                <input type="number" min="0.01" step="any" class="form-control form-control-sm gd-prod-qty" data-idx="${idx}" value="1">
              </td>
              <td>
                <button type="button" class="btn btn-outline-primary btn-sm w-100" onclick="GuiaDespachoModule.addCatalogProduct(${idx})">
                  <i class="bi bi-plus"></i> Add
                </button>
              </td>
            </tr>
          `;
        }).join('');

        if (pagEl) {
          pagEl.innerHTML = `
            <span>Showing page ${pag.page} of ${Math.max(1, pag.pages)} (${pag.total} products)</span>
            <div class="btn-group btn-group-sm">
              <button type="button" class="btn btn-outline-secondary" ${pag.page <= 1 ? 'disabled' : ''} onclick="GuiaDespachoModule.searchProducts(${pag.page - 1})">Prev</button>
              <button type="button" class="btn btn-outline-secondary" ${pag.page >= pag.pages ? 'disabled' : ''} onclick="GuiaDespachoModule.searchProducts(${pag.page + 1})">Next</button>
            </div>
          `;
        }
      } catch (err) {
        console.error('[GuiaDespacho] searchProducts error:', err);
        tbody.innerHTML = `<tr><td colspan="8" class="text-center text-danger py-4">${escapeHtml(err.message)}</td></tr>`;
      }
    },

    addCatalogProduct: function (idx) {
      const p = this._lastProducts && this._lastProducts[idx];
      if (!p) return;
      const qtyInput = document.querySelector(`.gd-prod-qty[data-idx="${idx}"]`);
      const qty = parseFloat(qtyInput ? qtyInput.value : 1) || 1;
      if (qty <= 0) return;

      this.addCartItem({
        sourceType: 'product',
        sourceRef: 'Catalog',
        productId: p.id,
        geo: p.geo || '',
        pn: p.pn || '',
        rawDesc: p.description_es || p.description || p.name || p.geo || 'ITEM',
        unit: p.unit || 'UN',
        precio: Number(p.cost) || 0,
        cantidad: qty,
        extraObs: ''
      });
      this.renderCart();
    },

    addCartItem: function (input) {
      const merge = !!document.getElementById('gdMergeDuplicates')?.checked;
      const autoObs = !!document.getElementById('gdAutoObs')?.checked;

      if (merge && input.geo) {
        const existing = this.cart.find((c) => c.geo && c.geo === input.geo);
        if (existing) {
          existing.cantidad = Number(existing.cantidad) + Number(input.cantidad);
          if (input.sourceType === 'requisition' && input.sourceRef && !existing.sourceRef.includes(input.sourceRef)) {
            existing.sourceRef = existing.sourceRef === 'Catalog' ? input.sourceRef : `${existing.sourceRef}, ${input.sourceRef}`;
          }
          return;
        }
      }

      const obsParts = [];
      if (autoObs) {
        if (input.geo) obsParts.push(`GEO: ${input.geo}`);
        if (input.pn) obsParts.push(`P/N: ${input.pn}`);
        if (input.sourceType === 'requisition' && input.sourceRef) obsParts.push(`Ref: ${input.sourceRef}`);
      }
      if (input.extraObs) obsParts.push(input.extraObs);

      const split = splitDescription(input.rawDesc, obsParts.join(' | '), MAX_DESC_LENGTH);
      const lineNo = this.cart.length + 1;

      this.cart.push({
        sourceType: input.sourceType,
        sourceRef: input.sourceRef || (input.sourceType === 'requisition' ? '' : 'Catalog'),
        productId: input.productId || null,
        geo: input.geo || '',
        pn: input.pn || '',
        descripcion: split.descripcion,
        idInternoLinea: extractNumericLineId(input.geo, input.productId, lineNo),
        cantidad: Number(input.cantidad) || 1,
        unidad: normalizeUnitId(input.unit),
        precio: 1, // Always forced to 1 on Guia Despacho
        observacion: split.observacion
      });
    },

    updateCartField: function (idx, field, value) {
      const item = this.cart[idx];
      if (!item) return;
      if (field === 'cantidad') {
        item[field] = Math.max(0, parseFloat(value) || 0);
        this.renderTotalsOnly();
        const rowSub = document.getElementById(`gdRowSub-${idx}`);
        if (rowSub) {
          rowSub.textContent = '$' + Math.round((Number(item.cantidad) || 0) * 1).toLocaleString();
        }
      } else if (field === 'precio') {
        item.precio = 1;
      } else if (field === 'idInternoLinea') {
        item.idInternoLinea = String(value || '').replace(/\D+/g, '');
      } else if (field === 'descripcion') {
        item.descripcion = String(value || '').slice(0, MAX_DESC_LENGTH);
        const cntEl = document.getElementById(`gdDescCount-${idx}`);
        if (cntEl) cntEl.textContent = `${item.descripcion.length}/${MAX_DESC_LENGTH}`;
      } else {
        item[field] = value;
      }
    },

    removeCartItem: function (idx) {
      this.cart.splice(idx, 1);
      this.renderCart();
    },

    clearCart: function () {
      this.cart = [];
      const fromSel = document.getElementById('gdSourceSite');
      if (fromSel) fromSel.disabled = false;
      this.renderCart();
    },

    renderTotalsOnly: function () {
      let neto = 0;
      this.cart.forEach((it) => {
        neto += (Number(it.cantidad) || 0) * 1;
      });
      const iva = neto * 0.19;
      const gross = neto + iva;
      const elNeto = document.getElementById('gdTotalNeto');
      const elIva = document.getElementById('gdTotalIva');
      const elGross = document.getElementById('gdTotalGross');
      if (elNeto) elNeto.textContent = '$' + Math.round(neto).toLocaleString();
      if (elIva) elIva.textContent = '$' + Math.round(iva).toLocaleString();
      if (elGross) elGross.textContent = '$' + Math.round(gross).toLocaleString();
    },

    renderCart: function () {
      const tbody = document.getElementById('gdCartBody');
      const badge = document.getElementById('gdBatchCounterBadge');
      const banner = document.getElementById('gdMultiGuiaBanner');
      const bannerText = document.getElementById('gdMultiGuiaText');
      if (!tbody) return;

      const total = this.cart.length;
      const numGuias = total === 0 ? 0 : Math.ceil(total / MAX_LINES_PER_GUIA);

      if (badge) {
        if (total <= MAX_LINES_PER_GUIA) {
          badge.className = 'badge bg-primary';
          badge.textContent = `${total} / ${MAX_LINES_PER_GUIA} lines (${numGuias} Guía${numGuias === 1 ? '' : 's'})`;
        } else {
          badge.className = 'badge bg-warning text-dark';
          const counts = [];
          for (let i = 0; i < total; i += MAX_LINES_PER_GUIA) {
            counts.push(Math.min(MAX_LINES_PER_GUIA, total - i));
          }
          badge.textContent = `${total} lines -> ${numGuias} Guías (${counts.join(' / ')})`;
        }
      }

      if (banner && bannerText) {
        if (total > MAX_LINES_PER_GUIA) {
          banner.classList.remove('d-none');
          bannerText.textContent = `This selection has ${total} items and exceeds the 60-line limit per Guía de Despacho. It will be split into ${numGuias} Guías. The extension will populate 60 lines in InputSoft and pause so you can emit that Guía, open a new Guía, and resume.`;
        } else {
          banner.classList.add('d-none');
        }
      }

      if (total === 0) {
        tbody.innerHTML = '<tr><td colspan="10" class="text-center text-muted py-4">No items selected yet. Add items from a Requisition or Product List above.</td></tr>';
        this.renderTotalsOnly();
        return;
      }

      const unitOptionsHtml = (selectedVal) => INPUTSOFT_UNITS.map((u) =>
        `<option value="${u.value}" ${String(selectedVal) === u.value ? 'selected' : ''}>${u.text}</option>`
      ).join('');

      let rowsHtml = '';
      this.cart.forEach((it, idx) => {
        if (idx % MAX_LINES_PER_GUIA === 0 && total > MAX_LINES_PER_GUIA) {
          const batchNum = Math.floor(idx / MAX_LINES_PER_GUIA) + 1;
          const endLine = Math.min(idx + MAX_LINES_PER_GUIA, total);
          rowsHtml += `
            <tr class="table-info">
              <td colspan="10" class="fw-bold small py-1">
                <i class="bi bi-layers me-1"></i>Guía #${batchNum} of ${numGuias} (Lines ${idx + 1} – ${endLine})
              </td>
            </tr>
          `;
        }

        const lineInBatch = (idx % MAX_LINES_PER_GUIA) + 1;
        const srcBadge = it.sourceType === 'requisition'
          ? `<span class="badge bg-primary-subtle text-primary border border-primary-subtle">${escapeHtml(it.sourceRef)}</span>`
          : `<span class="badge bg-secondary-subtle text-secondary border">Catalog</span>`;
        const sub = Math.round((Number(it.cantidad) || 0) * 1);

        rowsHtml += `
          <tr>
            <td class="small text-muted fw-semibold">${lineInBatch}</td>
            <td class="small">${srcBadge}</td>
            <td>
              <input type="text" maxlength="${MAX_DESC_LENGTH}" class="form-control form-control-sm" value="${escapeHtml(it.descripcion)}"
                     oninput="GuiaDespachoModule.updateCartField(${idx}, 'descripcion', this.value)">
              <div class="d-flex justify-content-between text-muted" style="font-size:0.7rem;">
                <span>${escapeHtml(it.geo || '')}</span>
                <span id="gdDescCount-${idx}">${String(it.descripcion || '').length}/${MAX_DESC_LENGTH}</span>
              </div>
            </td>
            <td>
              <input type="number" min="1" class="form-control form-control-sm" value="${escapeHtml(it.idInternoLinea)}"
                     onchange="GuiaDespachoModule.updateCartField(${idx}, 'idInternoLinea', this.value)">
            </td>
            <td>
              <input type="number" min="0.01" step="any" class="form-control form-control-sm" value="${it.cantidad}"
                     oninput="GuiaDespachoModule.updateCartField(${idx}, 'cantidad', this.value)">
            </td>
            <td>
              <select class="form-select form-select-sm" onchange="GuiaDespachoModule.updateCartField(${idx}, 'unidad', this.value)">
                ${unitOptionsHtml(it.unidad)}
              </select>
            </td>
            <td>
              <input type="number" class="form-control form-control-sm bg-light text-muted" value="1" readonly title="Price is always 1 on Guía de Despacho">
            </td>
            <td>
              <input type="text" class="form-control form-control-sm" value="${escapeHtml(it.observacion)}"
                     onchange="GuiaDespachoModule.updateCartField(${idx}, 'observacion', this.value)">
            </td>
            <td class="text-end small fw-semibold" id="gdRowSub-${idx}">$${sub.toLocaleString()}</td>
            <td class="text-center">
              <button type="button" class="btn btn-outline-danger btn-sm py-0 px-1" title="Remove" onclick="GuiaDespachoModule.removeCartItem(${idx})">
                <i class="bi bi-x-lg"></i>
              </button>
            </td>
          </tr>
        `;
      });

      tbody.innerHTML = rowsHtml;
      this.renderTotalsOnly();
    },

    buildPayloadData: function (dispatchGroupId, createdLogs = []) {
      const includeRef = !!document.getElementById('gdIncludeRef')?.checked;
      const refDoc = (document.getElementById('gdRefDoc')?.value || '').trim();
      const referencias = (includeRef && refDoc) ? [{
        tipo: document.getElementById('gdRefTipo')?.value || '802',
        documento: refDoc,
        fecha: document.getElementById('gdRefFecha')?.value || new Date().toISOString().slice(0, 10),
        glosa: (document.getElementById('gdRefGlosa')?.value || '').trim() || `Ref ${refDoc}`
      }] : [];

      const tipoSel = document.getElementById('gdTipoTraslado');
      const tipoVal = tipoSel ? tipoSel.value : '5';
      const tipoLabel = tipoSel && tipoSel.selectedOptions[0] ? tipoSel.selectedOptions[0].textContent : '5 - Traslados internos';

      const batches = [];
      const totalBatches = Math.ceil(this.cart.length / MAX_LINES_PER_GUIA);

      for (let i = 0; i < this.cart.length; i += MAX_LINES_PER_GUIA) {
        const bIdx = Math.floor(i / MAX_LINES_PER_GUIA);
        const slice = this.cart.slice(i, i + MAX_LINES_PER_GUIA).map((it, lIdx) => ({
          lineNo: lIdx + 1,
          sourceType: it.sourceType,
          sourceRef: it.sourceRef,
          productId: it.productId,
          geo: it.geo,
          pn: it.pn,
          descripcion: String(it.descripcion || '').slice(0, MAX_DESC_LENGTH),
          idInternoLinea: String(it.idInternoLinea || (lIdx + 1)),
          precio: 1, // Always forced to 1 on Guia Despacho
          cantidad: Number(it.cantidad) || 1,
          unidad: String(it.unidad || '1'),
          unidadLabel: unitTextById(it.unidad),
          observacion: it.observacion || ''
        }));

        const logRecord = createdLogs[bIdx] || {};
        batches.push({
          batchIndex: bIdx + 1,
          totalBatches,
          erpBatchLogId: logRecord.id || null,
          itemRange: `${i + 1}-${i + slice.length}`,
          items: slice
        });
      }

      return {
        dispatchGroupId,
        maxLinesPerGuia: MAX_LINES_PER_GUIA,
        totalItems: this.cart.length,
        totalBatches,
        targetUrl: INPUTSOFT_DEFAULT_URL,
        header: {
          rutReceptor: (document.getElementById('gdRutReceptor')?.value || '').trim(),
          razonSocialReceptor: (document.getElementById('gdRazonSocial')?.value || '').trim(),
          tipoTraslado: tipoVal,
          tipoTrasladoLabel: tipoLabel,
          formaPago: document.getElementById('gdFormaPago')?.value || '8508'
        },
        referencias,
        batches
      };
    },

    validateBeforeSend: function () {
      if (this.cart.length === 0) {
        this.showAlert('Please add at least one item to the Guía list.', 'warning');
        return false;
      }
      for (let i = 0; i < this.cart.length; i++) {
        const it = this.cart[i];
        if (!String(it.descripcion || '').trim()) {
          this.showAlert(`Line ${i + 1}: Descripción cannot be empty.`, 'warning');
          return false;
        }
        if (!(Number(it.cantidad) > 0)) {
          this.showAlert(`Line ${i + 1}: Cantidad must be greater than 0.`, 'warning');
          return false;
        }
      }
      return true;
    },

    persistBatchesToErp: async function (status = 'pending_folio') {
      const dispatchGroupId = generateUuid();
      const draftPayload = this.buildPayloadData(dispatchGroupId);

      const apiBatches = draftPayload.batches.map((b) => ({
        batch_index: b.batchIndex,
        items: b.items.map((it) => ({
          line_no: it.lineNo,
          source_type: it.sourceType,
          source_ref: it.sourceRef,
          product_id: it.productId,
          geo: it.geo,
          pn: it.pn,
          descripcion: it.descripcion,
          cantidad: it.cantidad,
          unidad: it.unidad,
          precio: 1, // Always forced to 1 on Guia Despacho
          observacion: it.observacion
        }))
      }));

      const fromSel = document.getElementById('gdSourceSite');
      const toSel = document.getElementById('gdTargetSite');
      const fromOpt = fromSel && fromSel.selectedOptions[0];
      const toOpt = toSel && toSel.selectedOptions[0];

      const res = await RECON_API.createGuiaDespachoLogs({
        dispatch_group_id: dispatchGroupId,
        source_site: fromSel ? fromSel.value : '',
        source_site_id: fromOpt ? (fromOpt.dataset.siteId || null) : null,
        target_site: toSel ? toSel.value : '',
        target_site_id: toOpt ? (toOpt.dataset.siteId || null) : null,
        rut_receptor: draftPayload.header.rutReceptor,
        razon_social: draftPayload.header.razonSocialReceptor,
        tipo_traslado: draftPayload.header.tipoTraslado,
        referencias: draftPayload.referencias,
        status,
        batches: apiBatches
      });

      const createdLogs = (res && res.data && res.data.logs) || [];
      return {
        createdLogs,
        payload: this.buildPayloadData(dispatchGroupId, createdLogs)
      };
    },

    saveDraftOnly: async function () {
      if (!this.validateBeforeSend()) return;
      try {
        const { createdLogs } = await this.persistBatchesToErp('draft');
        this.showAlert(`Saved ${createdLogs.length} Guía draft batch(es) to RECON ERP.`, 'success');
        this.refreshPendingFolioCount();
      } catch (err) {
        this.showAlert('Failed to save draft: ' + err.message, 'danger');
      }
    },

    copyJsonPayload: function () {
      if (!this.validateBeforeSend()) return;
      const payload = this.buildPayloadData(generateUuid());
      const json = JSON.stringify(payload, null, 2);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(json).then(() => {
          this.showAlert('Copied InputDTE JSON payload to clipboard.', 'info');
        }).catch(() => {
          console.log('InputDTE Payload:', json);
          this.showAlert('Clipboard blocked; payload printed to browser console.', 'warning');
        });
      }
    },

    sendToInputDTE: async function () {
      if (!this.validateBeforeSend()) return;

      const btn = document.getElementById('gdSendBtn');
      if (btn) btn.disabled = true;

      try {
        const { createdLogs, payload } = await this.persistBatchesToErp('pending_folio');
        this.renderPostSendFolioCard(createdLogs, payload);
        this.refreshPendingFolioCount();

        if (!this.extensionConnected && !document.documentElement.dataset.reconInputdteBridge) {
          this.showAlert('Saved batch(es) to ERP, but InputDTE browser extension was not detected. Install/enable the extension or copy the JSON payload.', 'warning');
          return;
        }

        const requestId = generateUuid();
        const ackPromise = new Promise((resolve) => {
          this._pendingAckResolvers[requestId] = resolve;
          setTimeout(() => {
            if (this._pendingAckResolvers[requestId]) {
              delete this._pendingAckResolvers[requestId];
              resolve({ ok: false, timeout: true });
            }
          }, 3000);
        });

        window.postMessage({
          type: 'RECON_SEND_GUIA_TO_INPUTDTE',
          version: 1,
          requestId,
          createdAt: new Date().toISOString(),
          payload
        }, window.location.origin);

        const ack = await ackPromise;
        if (ack && ack.ok) {
          const msg = payload.totalBatches > 1
            ? `Sent ${payload.totalItems} items in ${payload.totalBatches} Guías (max 60 lines each) to InputDTE extension. Save each returned Guía No below!`
            : `Sent ${payload.totalItems} item(s) to InputDTE extension! After emitting in InputSoft, save the Guía No below.`;
          this.showAlert(msg, 'success');
        } else {
          this.showAlert('Saved in ERP, but extension did not acknowledge. Check extension popup or reload this tab.', 'warning');
        }
      } catch (err) {
        console.error('[GuiaDespacho] sendToInputDTE error:', err);
        this.showAlert('Error preparing Guía de Despacho: ' + err.message, 'danger');
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    renderPostSendFolioCard: function (createdLogs, payload) {
      const card = document.getElementById('gdPostSendCard');
      const container = document.getElementById('gdPostSendBatches');
      if (!card || !container) return;

      container.innerHTML = createdLogs.map((log, idx) => {
        const batchMeta = (payload && payload.batches && payload.batches[idx]) || {};
        return `
          <div class="d-flex align-items-center justify-content-between flex-wrap gap-2 border rounded-3 p-2 bg-light" id="gdPostBatchRow-${log.id}">
            <div class="small">
              <strong>Guía ${log.batch_index} of ${log.total_batches}</strong>
              <span class="text-muted ms-2">(${log.item_count} lines${batchMeta.itemRange ? ': ' + batchMeta.itemRange : ''})</span>
              ${log.requisition_nos ? `<span class="badge bg-primary-subtle text-primary ms-2">${escapeHtml(log.requisition_nos)}</span>` : ''}
            </div>
            <div class="d-flex align-items-center gap-2">
              <input type="text" class="form-control form-control-sm" style="width:180px;" id="gdPostFolioInput-${log.id}" placeholder="Enter Guía No (Folio)">
              <button type="button" class="btn btn-success btn-sm" onclick="GuiaDespachoModule.saveFolioFromPostCard(${log.id})">
                <i class="bi bi-check2-circle me-1"></i>Save Guía No
              </button>
            </div>
          </div>
        `;
      }).join('');

      card.classList.remove('d-none');
    },

    saveFolioFromPostCard: async function (logId) {
      const inp = document.getElementById(`gdPostFolioInput-${logId}`);
      const folio = inp ? String(inp.value || '').trim() : '';
      if (!folio) {
        this.showAlert('Please enter the Guía No returned by InputSoft.', 'warning');
        return;
      }
      try {
        await RECON_API.saveGuiaDespachoFolio(logId, { guia_folio: folio });
        const row = document.getElementById(`gdPostBatchRow-${logId}`);
        if (row) {
          row.classList.remove('bg-light');
          row.classList.add('bg-success-subtle');
          row.querySelector('button').disabled = true;
          row.querySelector('button').innerHTML = '<i class="bi bi-check2-all me-1"></i>Saved';
          if (inp) inp.readOnly = true;
        }
        this.refreshPendingFolioCount();
        this.showAlert(`Guía No "${folio}" saved to RECON ERP.`, 'success');
      } catch (err) {
        this.showAlert('Error saving Guía No: ' + err.message, 'danger');
      }
    },

    refreshPendingFolioCount: async function () {
      try {
        const res = await RECON_API.getGuiaDespachoLogs({ status: 'pending_folio', limit: 1 });
        const total = (res && res.pagination && res.pagination.total) || 0;
        const badge = document.getElementById('gdPendingFolioBadge');
        if (badge) {
          badge.textContent = total;
          badge.classList.toggle('d-none', total === 0);
        }
      } catch (e) {
        // Ignore silent badge refresh failure
      }
    },

    loadHistory: async function () {
      const tbody = document.getElementById('gdHistoryBody');
      if (!tbody) return;
      tbody.innerHTML = '<tr><td colspan="10" class="text-center text-muted py-4">Loading history...</td></tr>';

      try {
        const search = (document.getElementById('gdHistSearch')?.value || '').trim();
        const status = document.getElementById('gdHistStatusFilter')?.value || '';
        const res = await RECON_API.getGuiaDespachoLogs({ search, status, limit: 100 });
        const rows = (res && res.data) || [];

        if (rows.length === 0) {
          tbody.innerHTML = '<tr><td colspan="10" class="text-center text-muted py-4">No Guía Despacho records found.</td></tr>';
          return;
        }

        tbody.innerHTML = rows.map((r) => {
          const dateStr = r.created_at ? String(r.created_at).slice(0, 16).replace('T', ' ') : '';
          const folioBadge = r.guia_folio
            ? `<span class="badge bg-success">${escapeHtml(r.guia_folio)}</span>`
            : `<span class="badge bg-warning text-dark">Pending Folio</span>`;
          const statusBadge = r.status === 'emitted'
            ? '<span class="badge bg-success-subtle text-success border">Emitted</span>'
            : (r.status === 'draft'
              ? '<span class="badge bg-secondary-subtle text-secondary border">Draft</span>'
              : '<span class="badge bg-warning-subtle text-warning-emphasis border">Pending Folio</span>');

          return `
            <tr>
              <td class="small text-muted">#${r.id}</td>
              <td class="small">${escapeHtml(dateStr)}</td>
              <td class="small">${r.batch_index} / ${r.total_batches}</td>
              <td>${folioBadge}</td>
              <td class="small">${escapeHtml(r.requisition_nos || '-')}</td>
              <td class="small">${escapeHtml(r.razon_social || r.rut_receptor || '-')}</td>
              <td class="text-end fw-semibold">${r.item_count}</td>
              <td>${statusBadge}</td>
              <td class="small">${escapeHtml(r.created_by_name || r.created_by || '')}</td>
              <td class="text-end text-nowrap">
                <button type="button" class="btn btn-outline-success btn-sm py-0 px-2" title="Save / Edit Guía No" onclick="GuiaDespachoModule.promptSaveFolio(${r.id}, '${escapeHtml(r.guia_folio || '')}')">
                  <i class="bi bi-hash"></i> Guía No
                </button>
                <button type="button" class="btn btn-outline-primary btn-sm py-0 px-2" title="View Items" onclick="GuiaDespachoModule.viewLogItems(${r.id})">
                  <i class="bi bi-eye"></i>
                </button>
                <button type="button" class="btn btn-outline-secondary btn-sm py-0 px-2" title="Resend Batch to InputDTE" onclick="GuiaDespachoModule.resendLogToInputDTE(${r.id})">
                  <i class="bi bi-send"></i>
                </button>
                ${r.status !== 'emitted' ? `
                  <button type="button" class="btn btn-outline-danger btn-sm py-0 px-2" title="Delete" onclick="GuiaDespachoModule.deleteLog(${r.id})">
                    <i class="bi bi-trash"></i>
                  </button>` : ''}
              </td>
            </tr>
          `;
        }).join('');
      } catch (err) {
        console.error('[GuiaDespacho] loadHistory error:', err);
        tbody.innerHTML = `<tr><td colspan="10" class="text-center text-danger py-4">${escapeHtml(err.message)}</td></tr>`;
      }
    },

    promptSaveFolio: async function (logId, currentFolio) {
      let folio = null;
      if (typeof Swal !== 'undefined') {
        const result = await Swal.fire({
          title: 'Save InputSoft Guía No (Folio)',
          input: 'text',
          inputValue: currentFolio || '',
          inputPlaceholder: 'e.g. 5450',
          showCancelButton: true,
          confirmButtonText: 'Save Guía No',
          inputValidator: (v) => (!v || !String(v).trim()) ? 'Please enter a Guía No' : null
        });
        if (!result.isConfirmed) return;
        folio = String(result.value).trim();
      } else {
        const val = window.prompt('Enter InputSoft Guía No (Folio):', currentFolio || '');
        if (!val || !val.trim()) return;
        folio = val.trim();
      }

      try {
        await RECON_API.saveGuiaDespachoFolio(logId, { guia_folio: folio });
        this.showAlert(`Saved Guía No "${folio}" for record #${logId}.`, 'success');
        this.loadHistory();
        this.refreshPendingFolioCount();
      } catch (err) {
        this.showAlert('Failed to save Guía No: ' + err.message, 'danger');
      }
    },

    viewLogItems: async function (logId) {
      try {
        const res = await RECON_API.getGuiaDespachoLog(logId);
        const log = res && res.data;
        if (!log) return;

        const titleEl = document.getElementById('gdItemsModalTitle');
        const bodyEl = document.getElementById('gdItemsModalBody');
        if (titleEl) {
          titleEl.textContent = `Guía Record #${log.id} ${log.guia_folio ? '— Folio ' + log.guia_folio : '(Pending Folio)'}`;
        }
        if (bodyEl) {
          const items = log.items || [];
          bodyEl.innerHTML = `
            <div class="row g-2 small mb-3 bg-light p-2 rounded">
              <div class="col-md-4"><strong>Receptor:</strong> ${escapeHtml(log.razon_social || log.rut_receptor || '-')}</div>
              <div class="col-md-3"><strong>RUT:</strong> ${escapeHtml(log.rut_receptor || '-')}</div>
              <div class="col-md-3"><strong>REQ(s):</strong> ${escapeHtml(log.requisition_nos || '-')}</div>
              <div class="col-md-2"><strong>Batch:</strong> ${log.batch_index} / ${log.total_batches}</div>
            </div>
            <div class="table-responsive">
              <table class="table table-sm table-bordered">
                <thead class="table-light">
                  <tr>
                    <th>#</th>
                    <th>Source</th>
                    <th>GEO</th>
                    <th>P/N</th>
                    <th>Descripción</th>
                    <th class="text-end">Cantidad</th>
                    <th>Unidad</th>
                    <th class="text-end">Precio</th>
                    <th>Observación</th>
                  </tr>
                </thead>
                <tbody>
                  ${items.map((it) => `
                    <tr>
                      <td>${it.line_no}</td>
                      <td>${escapeHtml(it.source_ref || it.source_type)}</td>
                      <td>${escapeHtml(it.geo || '-')}</td>
                      <td>${escapeHtml(it.pn || '-')}</td>
                      <td>${escapeHtml(it.descripcion)}</td>
                      <td class="text-end">${it.cantidad}</td>
                      <td>${escapeHtml(unitTextById(it.unidad))}</td>
                      <td class="text-end">${Number(it.precio || 0).toLocaleString()}</td>
                      <td>${escapeHtml(it.observacion || '')}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          `;
        }

        const modalEl = document.getElementById('gdItemsModal');
        if (modalEl && typeof bootstrap !== 'undefined') {
          bootstrap.Modal.getOrCreateInstance(modalEl).show();
        }
      } catch (err) {
        this.showAlert('Error loading items: ' + err.message, 'danger');
      }
    },

    resendLogToInputDTE: async function (logId) {
      try {
        const res = await RECON_API.getGuiaDespachoLog(logId);
        const log = res && res.data;
        if (!log || !log.items || log.items.length === 0) return;

        let refs = [];
        try { refs = log.referencias_json ? JSON.parse(log.referencias_json) : []; } catch (e) {}

        const requestId = generateUuid();
        const payload = {
          dispatchGroupId: log.dispatch_group_id || generateUuid(),
          maxLinesPerGuia: MAX_LINES_PER_GUIA,
          totalItems: log.items.length,
          totalBatches: 1,
          targetUrl: INPUTSOFT_DEFAULT_URL,
          header: {
            rutReceptor: log.rut_receptor || '',
            razonSocialReceptor: log.razon_social || '',
            tipoTraslado: log.tipo_traslado || '5',
            formaPago: '8508'
          },
          referencias: refs,
          batches: [{
            batchIndex: 1,
            totalBatches: 1,
            erpBatchLogId: log.id,
            itemRange: `1-${log.items.length}`,
            items: log.items.map((it, idx) => ({
              lineNo: idx + 1,
              sourceType: it.source_type,
              sourceRef: it.source_ref,
              productId: it.product_id,
              geo: it.geo,
              pn: it.pn,
              descripcion: it.descripcion,
              idInternoLinea: String(extractNumericLineId(it.geo, it.product_id, idx + 1)),
              precio: 1, // Always forced to 1 on Guia Despacho
              cantidad: Number(it.cantidad) || 1,
              unidad: String(it.unidad || '1'),
              unidadLabel: unitTextById(it.unidad),
              observacion: it.observacion || ''
            }))
          }]
        };

        window.postMessage({
          type: 'RECON_SEND_GUIA_TO_INPUTDTE',
          version: 1,
          requestId,
          createdAt: new Date().toISOString(),
          payload
        }, window.location.origin);

        this.showAlert(`Resent record #${logId} (${log.items.length} items) to InputDTE extension.`, 'success');
      } catch (err) {
        this.showAlert('Failed to resend: ' + err.message, 'danger');
      }
    },

    deleteLog: async function (logId) {
      if (!window.confirm(`Delete Guía record #${logId}?`)) return;
      try {
        await RECON_API.deleteGuiaDespachoLog(logId);
        this.showAlert(`Deleted Guía record #${logId}.`, 'info');
        this.loadHistory();
        this.refreshPendingFolioCount();
      } catch (err) {
        this.showAlert('Delete failed: ' + err.message, 'danger');
      }
    }
  };

  window.initGuiaDespachoModule = function () {
    window.GuiaDespachoModule.init();
  };
})();
