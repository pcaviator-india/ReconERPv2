// ============================================================
// Purchase Limits Module (Feature 4)
// ============================================================
(function () {
  'use strict';

  window.LimitsModule = {
    init: function () {
      this.load();
    },

    load: function () {
      const tbody = document.getElementById('limitsBody');
      if (!tbody) return;
      tbody.innerHTML = '';
      RECON_API.getPurchaseLimits()
        .then(function (res) {
          const items = (res && res.data) || [];
          items.forEach(function (l) {
            const tr = document.createElement('tr');
            tr.innerHTML =
              '<td>' + LimitsModule.escapeHtml(l.limit_type) + '</td>' +
              '<td>' + LimitsModule.escapeHtml(l.scope_type) + '</td>' +
              '<td>' + LimitsModule.escapeHtml(l.scope_id) + '</td>' +
              '<td class="text-end">' + Number(l.amount || 0).toLocaleString(undefined, { minimumFractionDigits: 0 }) + '</td>' +
              '<td>' + LimitsModule.escapeHtml(l.currency) + '</td>' +
              '<td><span class="badge ' + (Number(l.active) === 1 ? 'bg-success' : 'bg-secondary') + '">' + (Number(l.active) === 1 ? 'Active' : 'Inactive') + '</span></td>' +
              '<td>' +
              '<button class="btn btn-sm btn-outline-primary me-1" onclick="LimitsModule.editLimit(\'' + l.id + '\')">Edit</button>' +
              '<button class="btn btn-sm btn-outline-danger" onclick="LimitsModule.deleteLimit(\'' + l.id + '\')">Delete</button>' +
              '</td>';
            tbody.appendChild(tr);
          });
        })
        .catch(function (err) { console.error('Limits load error:', err); });
    },

    newLimit: function () {
      const limit_type = prompt('Limit type (daily/weekly/monthly):');
      if (!limit_type) return;
      const scope_type = prompt('Scope type (site/manager/user):');
      if (!scope_type) return;
      const scope_id = prompt('Scope ID:');
      if (!scope_id) return;
      const amount = prompt('Amount:');
      if (!amount) return;
      const currency = prompt('Currency (CLP):', 'CLP') || 'CLP';
      RECON_API.createPurchaseLimit({ limit_type: limit_type, scope_type: scope_type, scope_id: scope_id, amount: amount, currency: currency })
        .then(function () { LimitsModule.load(); })
        .catch(function (err) { alert('Error: ' + (err.message || 'Failed to create limit')); });
    },

    editLimit: function (id) {
      const amount = prompt('New amount:');
      if (!amount) return;
      RECON_API.updatePurchaseLimit(id, { amount: amount })
        .then(function () { LimitsModule.load(); })
        .catch(function (err) { alert('Error: ' + (err.message || 'Failed to update limit')); });
    },

    deleteLimit: function (id) {
      if (!confirm('Delete this limit?')) return;
      RECON_API.deletePurchaseLimit(id)
        .then(function () { LimitsModule.load(); })
        .catch(function (err) { alert('Error: ' + (err.message || 'Failed to delete limit')); });
    },

    escapeHtml: function (text) {
      if (!text) return '';
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }
  };
})();