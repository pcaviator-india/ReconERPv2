// ============================================================
// Create Purchase Order Module (Feature 3)
// ============================================================
(function () {
  'use strict';

  window.CreatePOModule = {
    selectedQuoteIds: [],
    selectedSupplierId: null,
    allQuotes: [],

    init: function () {
      this.selectedQuoteIds = [];
      this.selectedSupplierId = null;
      var selSup = document.getElementById('poSupplier');
      if (selSup) selSup.value = '';
      var selSite = document.getElementById('poSite');
      if (selSite) selSite.value = '';
      var notesEl = document.getElementById('poNotes');
      if (notesEl) notesEl.value = '';
      var noEl = document.getElementById('poNo');
      if (noEl) noEl.value = '';
      var grandEl = document.getElementById('poGrandTotal');
      if (grandEl) grandEl.textContent = '0.00';
      var qBody = document.getElementById('poQuoteBody');
      if (qBody) qBody.innerHTML = '';
      var iBody = document.getElementById('poItemBody');
      if (iBody) iBody.innerHTML = '';
      var resultEl = document.getElementById('poResult');
      if (resultEl) resultEl.innerHTML = '';

      this.loadSuppliers();
      this.loadSites();
      this.loadCurrencies();
      this.loadQuotes();

      document.getElementById('poSelectAll').onchange = function () {
        var checked = this.checked;
        document.querySelectorAll('#poQuoteTable tbody input[type="checkbox"]').forEach(function (cb) {
          cb.checked = checked;
          CreatePOModule.toggleQuote(cb.value, checked);
        });
      };
      document.getElementById('poSupplier').onchange = function () {
        CreatePOModule.selectedSupplierId = this.value;
        CreatePOModule.filterQuotes();
      };
    },

    load: function () {
      this.loadSuppliers();
      this.loadQuotes();
    },

    loadSuppliers: function () {
      RECON_API.getQuotes({ status: 'Approved', limit: 500 })
        .then(function (qRes) {
          var quotes = (qRes && qRes.data) || [];
          var quotedSupplierIds = [];
          var seen = {};
          quotes.forEach(function (q) {
            var sid = String(q.supplier_id);
            if (sid && !seen[sid]) { seen[sid] = true; quotedSupplierIds.push(sid); }
          });
          return RECON_API.getSuppliers().then(function (sRes) {
            var suppliers = (sRes && sRes.data) || [];
            var filtered = suppliers.filter(function (s) {
              return quotedSupplierIds.indexOf(String(s.id)) !== -1;
            });
            var uniqueMap = {};
            filtered.forEach(function (s) { uniqueMap[String(s.id)] = s; });
            var unique = Object.keys(uniqueMap).map(function (k) { return uniqueMap[k]; });
            var sel = document.getElementById('poSupplier');
            sel.disabled = false;
            sel.innerHTML = '<option value="" data-i18n="po_select_supplier">Select Supplier</option>';
            unique.forEach(function (s) {
              sel.innerHTML += '<option value="' + s.id + '">' + CreatePOModule.escapeHtml(s.name) + '</option>';
            });
          });
        })
        .catch(function (err) { console.error('CreatePO loadSuppliers error:', err); });
    },

    loadSites: function () {
      RECON_API.getSites()
        .then(function (res) {
          var sites = (res && res.data) || [];
          var sel = document.getElementById('poSite');
          sites.forEach(function (s) {
            sel.innerHTML += '<option value="' + s.id + '">' + CreatePOModule.escapeHtml(s.name) + '</option>';
          });
        })
        .catch(function (err) { console.error('CreatePO loadSites error:', err); });
    },

    renderCurrencyOptions: function (list) {
      var sel = document.getElementById('poCurrency');
      if (!sel) return;
      var currentVal = String(sel.value || '').trim();
      var rows = Array.isArray(list) ? list : [];
      var seen = {};
      var optionsHtml = '';
      rows.forEach(function (c) {
        var name = String((c && (c.name || c.Name)) || '').trim();
        var code = String((c && (c.code || c.Code)) || '').trim();
        var value = code || name;
        if (!value) return;
        var key = value.toUpperCase();
        if (seen[key]) return;
        seen[key] = true;
        var sym = String((c && c.symbol) || '').trim();
        var display = (code && name && code.toUpperCase() !== name.toUpperCase())
          ? (code + ' - ' + name)
          : value;
        var label = sym ? (display + ' (' + sym + ')') : display;
        optionsHtml += '<option value="' + CreatePOModule.escapeHtml(value) + '">' + CreatePOModule.escapeHtml(label) + '</option>';
      });
      if (!optionsHtml) {
        optionsHtml = '<option value="CLP">CLP</option><option value="USD">USD</option>';
      }
      sel.innerHTML = optionsHtml;
      if (currentVal && Array.from(sel.options).some(function (o) { return o.value === currentVal; })) {
        sel.value = currentVal;
      }
    },

    loadCurrencies: function () {
      var cached = (window.CachedDataVal && Array.isArray(window.CachedDataVal.currencies))
        ? window.CachedDataVal.currencies
        : null;
      if (cached && cached.length > 0) {
        this.renderCurrencyOptions(cached);
      }
      if (typeof RECON_API !== 'undefined' && typeof RECON_API.getCurrencies === 'function') {
        RECON_API.getCurrencies(false)
          .then(function (res) {
            var list = (res && Array.isArray(res.data)) ? res.data : [];
            if (list.length > 0) {
              CreatePOModule.renderCurrencyOptions(list);
            } else if (!cached || cached.length === 0) {
              CreatePOModule.renderCurrencyOptions([]);
            }
          })
          .catch(function (err) { console.error('CreatePO loadCurrencies error:', err); });
      }
    },

    loadQuotes: function () {
      RECON_API.getQuotes({ status: 'Approved', limit: 500 })
        .then(function (res) {
          CreatePOModule.allQuotes = (res && res.data) || [];
          CreatePOModule.filterQuotes();
        })
        .catch(function (err) { console.error('CreatePO loadQuotes error:', err); });
    },

    getQuoteItems: function (q) {
      console.log('[CreatePO] getQuoteItems:', !!q, q ? q.quote_no : null, 'items_json:', typeof q.items_json, q && q.items_json ? String(q.items_json).substring(0, 80) : '');
      if (!q || !q.items_json) { console.log('[CreatePO] getQuoteItems: no items_json, returning []'); return []; }
      if (Array.isArray(q.items_json)) { console.log('[CreatePO] getQuoteItems: already array'); return q.items_json; }
      try { return JSON.parse(q.items_json); } catch (e) { console.log('[CreatePO] getQuoteItems: parse error', e.message); return []; }
    },

    filterQuotes: function () {
      console.log('[CreatePO] filterQuotes:', 'supplierId:', this.selectedSupplierId, 'selectedIds:', this.selectedQuoteIds);
      var supplierId = this.selectedSupplierId;
      var tbody = document.getElementById('poQuoteBody');
      var alert = document.getElementById('poNoQuotesAlert');
      tbody.innerHTML = '';
      if (!supplierId) {
        alert.innerHTML = '<i class="bi bi-info-circle"></i> <strong>' + CreatePOModule.escapeHtml(getI18nText('po_select_supplier') || 'Select Supplier') + '</strong> ' + CreatePOModule.escapeHtml(getI18nText('po_no_quotes') || 'to list approved quotes.');
        alert.classList.remove('d-none');
        CreatePOModule.renderItems();
        return;
      }
      var filtered = this.allQuotes.filter(function (q) { return String(q.supplier_id) === String(supplierId); });
      if (filtered.length === 0) {
        alert.classList.remove('d-none');
        CreatePOModule.renderItems();
        return;
      }
      alert.classList.add('d-none');
      filtered.forEach(function (q) {
        var isSelected = CreatePOModule.selectedQuoteIds.indexOf(q.id) !== -1;
        var tr = document.createElement('tr');
        tr.innerHTML =
          '<td><input type="checkbox" value="' + q.id + '" ' + (isSelected ? 'checked' : '') + '></td>' +
          '<td>' + CreatePOModule.escapeHtml(q.quote_no) + '</td>' +
          '<td>' + CreatePOModule.getQuoteItems(q).length + '</td>' +
          '<td class="text-end">' + Number(q.total || 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + '</td>' +
          '<td><span class="badge bg-secondary">' + CreatePOModule.escapeHtml(q.status) + '</span></td>';
        var cb = tr.querySelector('input[type="checkbox"]');
        cb.onclick = function () {
          CreatePOModule.toggleQuote(q.id, cb.checked);
        };
        tbody.appendChild(tr);
      });
      CreatePOModule.updateSelectAll();
      CreatePOModule.renderItems();
    },

    toggleQuote: function (quoteId, checked) {
      console.log('[CreatePO] toggleQuote:', quoteId, checked, 'selectedIds:', this.selectedQuoteIds);
      if (checked) {
        if (this.selectedQuoteIds.indexOf(quoteId) === -1) this.selectedQuoteIds.push(quoteId);
      } else {
        this.selectedQuoteIds = this.selectedQuoteIds.filter(function (id) { return id !== quoteId; });
      }
      var q = this.allQuotes.find(function (x) { return x.id === quoteId; });
      if (!q) q = this.allQuotes.find(function (x) { return String(x.quote_id) === String(quoteId); });
      if (!q) q = this.allQuotes.find(function (x) { return String(x.quote_no) === String(quoteId); });
      console.log('[CreatePO] toggleQuote found q:', !!q, q ? q.quote_no : null);

      if (q && q.supplier_id && checked && !this.selectedSupplierId) {
        this.selectedSupplierId = q.supplier_id;
        var selSup = document.getElementById('poSupplier');
        if (selSup) selSup.value = this.selectedSupplierId;
      }
      if (q && checked) {
        if (q.currency) {
          var curEl = document.getElementById('poCurrency');
          if (curEl) {
            var hasCur = Array.from(curEl.options).some(function (o) { return o.value === q.currency; });
            if (!hasCur) {
              var opt = document.createElement('option');
              opt.value = q.currency;
              opt.textContent = q.currency;
              curEl.appendChild(opt);
            }
            curEl.value = q.currency;
          }
        }
        var siteVal = q.site || q.req_site;
        if (siteVal) {
          var siteEl = document.getElementById('poSite');
          if (siteEl) siteEl.value = siteVal;
        }
      }
      this.filterQuotes();
    },

    updateSelectAll: function () {
      var cb = document.getElementById('poSelectAll');
      var boxes = document.querySelectorAll('#poQuoteTable tbody input[type="checkbox"]');
      if (!cb) return;
      if (boxes.length === 0) { cb.checked = false; cb.indeterminate = false; return; }
      var checkedCount = document.querySelectorAll('#poQuoteTable tbody input[type="checkbox"]:checked').length;
      cb.checked = checkedCount === boxes.length;
      cb.indeterminate = checkedCount > 0 && checkedCount < boxes.length;
    },

    renderItems: function (retryCount) {
      if (retryCount === undefined) retryCount = 0;
      console.log('[CreatePO] renderItems attempt', retryCount, 'selectedIds:', this.selectedQuoteIds);
      var tbody = document.getElementById('poItemBody');
      var grandEl = document.getElementById('poGrandTotal');
      console.log('[CreatePO] renderItems DOM check: tbody=', !!tbody, 'grandEl=', !!grandEl);
      if (!tbody || !grandEl) {
        if (retryCount < 50) {
          var self = this;
          setTimeout(function () { self.renderItems(retryCount + 1); }, 100);
        }
        return;
      }
      tbody.innerHTML = '';
      var grandTotal = 0;
      var itemMap = {};
      this.selectedQuoteIds.forEach(function (qid) {
        var q = CreatePOModule.allQuotes.find(function (x) { return x.id === qid; });
        if (!q) return;
        CreatePOModule.getQuoteItems(q).forEach(function (it) {
          var key = it.geo || it.pn || String(it.id);
          if (!itemMap[key]) {
            itemMap[key] = { geo: it.geo, pn: it.pn, desc: it.description_es, qty: 0, unit_price: it.unit_price, total_price: 0 };
          }
          itemMap[key].qty += Number(it.quantity || 0);
          itemMap[key].total_price += Number(it.total_price || 0);
          grandTotal += Number(it.total_price || 0);
        });
      });
      Object.values(itemMap).forEach(function (it) {
        var tr = document.createElement('tr');
        tr.innerHTML =
          '<td>' + CreatePOModule.escapeHtml(it.geo) + '</td>' +
          '<td>' + CreatePOModule.escapeHtml(it.pn) + '</td>' +
          '<td>' + CreatePOModule.escapeHtml(it.desc) + '</td>' +
          '<td class="text-end">' + it.qty.toLocaleString() + '</td>' +
          '<td class="text-end">' + Number(it.unit_price || 0).toLocaleString(undefined, { minimumFractionDigits: 0 }) + '</td>' +
          '<td class="text-end">' + Number(it.total_price || 0).toLocaleString(undefined, { minimumFractionDigits: 0 }) + '</td>';
        tbody.appendChild(tr);
      });
      grandEl.textContent = Number(grandTotal || 0).toLocaleString(undefined, { minimumFractionDigits: 0 });
    },

    reset: function () {
      this.selectedQuoteIds = [];
      this.selectedSupplierId = null;
      var selSup = document.getElementById('poSupplier');
      if (selSup) selSup.value = '';
      var selSite = document.getElementById('poSite');
      if (selSite) selSite.value = '';
      var notesEl = document.getElementById('poNotes');
      if (notesEl) notesEl.value = '';
      var noEl = document.getElementById('poNo');
      if (noEl) noEl.value = '';
      var grandEl = document.getElementById('poGrandTotal');
      if (grandEl) grandEl.textContent = '0.00';
      this.filterQuotes();
    },

    createPO: function () {
      if (this.selectedQuoteIds.length === 0) {
        alert('Please select at least one quote');
        return;
      }
      if (!this.selectedSupplierId) {
        alert('Please select a supplier');
        return;
      }
      var siteId = document.getElementById('poSite').value || null;
      var curEl = document.getElementById('poCurrency');
      var currency = (curEl && curEl.value) ? curEl.value : 'CLP';
      var notes = document.getElementById('poNotes').value || '';
      RECON_API.createPurchaseOrder({
        supplier_id: this.selectedSupplierId,
        site_id: siteId,
        quote_ids: this.selectedQuoteIds,
        currency: currency,
        notes: notes
      })
        .then(function (res) {
          document.getElementById('poResult').innerHTML =
            '<div class="alert alert-success">PO created: <strong>' + (res.data && res.data.po_no) + '</strong></div>';
          CreatePOModule.reset();
        })
        .catch(function (err) {
          document.getElementById('poResult').innerHTML =
            '<div class="alert alert-danger">Error: ' + (err.message || 'Failed to create PO') + '</div>';
        });
    },

    escapeHtml: function (text) {
      if (!text) return '';
      var div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }
  };
})();