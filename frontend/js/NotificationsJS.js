// ============================================================
// Notifications Module (Feature 1)
// ============================================================
(function () {
  'use strict';

  const STORAGE_FILTER_KEY = 'recon_notif_filter';
  const STORAGE_GROUP_KEY = 'recon_notif_group';

  window.NotificationsModule = {
    pageSize: 50,
    filter: { relatedType: null, relatedId: null },
    groupByRecord: false,

    init: function () {
      this.load();
      this.updateUnreadBadge();
      this.renderSubscriptions();
      setInterval(() => this.updateUnreadBadge(), 30000);

      // Restore persisted filter / grouping
      try {
        const f = JSON.parse(localStorage.getItem(STORAGE_FILTER_KEY) || 'null');
        if (f && f.relatedType) this.filter = f;
      } catch (e) {}
      try {
        this.groupByRecord = localStorage.getItem(STORAGE_GROUP_KEY) === 'true';
      } catch (e) {}
      this.applyFilterUI();
    },

    load: function (unreadOnly) {
      const list = document.getElementById('notifList');
      const empty = document.getElementById('notifEmpty');
      if (!list) return;
      Array.from(list.children).forEach(function (child) {
        if (child !== empty) child.remove();
      });
      if (empty) empty.style.display = 'none';

      const params = {
        unread: unreadOnly ? 1 : 0,
        page: 1,
        limit: this.pageSize,
      };
      if (this.filter.relatedType && this.filter.relatedId) {
        params.related_type = this.filter.relatedType;
        params.related_id = this.filter.relatedId;
      }

      RECON_API.getNotifications(params)
        .then(function (res) {
          const items = (res && res.data) || [];
          NotificationsModule.render(items);
          NotificationsModule.updateUnreadBadge();
        })
        .catch(function (err) {
          console.error('Notifications load error:', err);
          list.innerHTML = '<div class="text-center p-4 text-danger">Error loading notifications</div>';
        });
    },

    render: function (items) {
      const list = document.getElementById('notifList');
      const empty = document.getElementById('notifEmpty');
      if (!list) return;
      if (items.length === 0) {
        empty.style.display = 'block';
        return;
      }
      empty.style.display = 'none';

      if (this.groupByRecord) {
        this.renderGrouped(items);
      } else {
        items.forEach(function (n) {
          NotificationsModule.renderItem(list, n);
        });
      }
    },

    renderGrouped: function (items) {
      const list = document.getElementById('notifList');
      const groups = new Map();
      items.forEach(function (n) {
        const key = (n.related_type || 'general') + '|' + (n.related_id || '');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(n);
      });

      groups.forEach(function (groupItems, key) {
        const parts = key.split('|');
        const type = parts[0];
        const id = parts[1];
        const label = (type === 'requisition' ? 'REQ' : type === 'quote' ? 'QT' : type) + ' #' + (id || '');

        const header = document.createElement('div');
        header.className = 'list-group-item bg-light small fw-bold text-muted border-bottom py-2';
        header.textContent = label;
        list.appendChild(header);

        groupItems.forEach(function (n) {
          NotificationsModule.renderItem(list, n);
        });
      });
    },

    renderItem: function (list, n) {
      const isRead = Number(n.is_read) === 1;
      const badgeClass = {
        info: 'bg-info text-dark', success: 'bg-success',
        warning: 'bg-warning text-dark', error: 'bg-danger',
        po: 'bg-primary', quote: 'bg-secondary',
        limit: 'bg-danger', chat: 'bg-info', system: 'bg-dark'
      }[n.type] || 'bg-secondary';
      const row = document.createElement('div');
      row.className = 'list-group-item list-group-item-action ' + (isRead ? '' : 'bg-light fw-bold');
      row.style.cursor = 'pointer';
      row.onclick = function () {
        if (!isRead) NotificationsModule.markRead(n.id);
        if (n.related_type && n.related_id) {
          NotificationsModule.openRelated(n.related_type, n.related_id);
        }
      };
      const timeAgo = NotificationsModule.timeAgo(n.created_at);
      row.innerHTML =
        '<div class="d-flex w-100 justify-content-between align-items-start">' +
        '  <div class="me-2"><span class="badge ' + badgeClass + '">' + NotificationsModule.escapeHtml(n.type) + '</span></div>' +
        '  <small class="text-muted">' + NotificationsModule.escapeHtml(timeAgo) + '</small>' +
        '</div>' +
        '<h6 class="mb-1">' + NotificationsModule.escapeHtml(n.title) + '</h6>' +
        (n.body ? '<p class="mb-1 small text-body-secondary">' + NotificationsModule.escapeHtml(n.body) + '</p>' : '') +
        (n.related_type ? '<small class="text-muted">Related: ' + NotificationsModule.escapeHtml(n.related_type) + '#' + NotificationsModule.escapeHtml(n.related_id) + '</small>' : '') +
        (isRead ? '' : '<span class="badge bg-danger ms-2" style="font-size:0.65rem;">UNREAD</span>');
      list.appendChild(row);
    },

    markAllRead: function () {
      RECON_API.markAllNotificationsRead()
        .then(function () { NotificationsModule.load(); })
        .catch(function (err) { console.error('markAllRead error:', err); });
    },

    markRead: function (id) {
      RECON_API.markNotificationRead(id)
        .then(function () { NotificationsModule.load(); })
        .catch(function (err) { console.error('markRead error:', err); });
    },

    updateUnreadBadge: function () {
      RECON_API.getNotificationUnreadCount()
        .then(function (res) {
          const count = (res && res.data && res.data.unread_count) || 0;
          const badge = document.getElementById('notifBellBadge');
          const navBadge = document.getElementById('notifNavBadge');
          const alert = document.getElementById('notifUnreadAlert');
          const countEl = document.getElementById('notifUnreadCount');
          if (badge) {
            badge.textContent = count;
            badge.style.display = count > 0 ? 'inline-block' : 'none';
          }
          if (navBadge) {
            navBadge.textContent = count;
            navBadge.style.display = count > 0 ? 'inline-block' : 'none';
          }
          if (alert && countEl) {
            if (count > 0) {
              alert.classList.remove('d-none');
              countEl.textContent = count;
            } else {
              alert.classList.add('d-none');
            }
          }
        })
        .catch(function (err) { console.error('updateUnreadBadge error:', err); });
    },

    timeAgo: function (isoString) {
      if (!isoString) return '';
      const d = new Date(isoString);
      const now = new Date();
      const seconds = Math.floor((now - d) / 1000);
      if (seconds < 60) return 'Just now';
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return minutes + ' min ago';
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return hours + ' hr ago';
      const days = Math.floor(hours / 24);
      return days + ' day' + (days > 1 ? 's' : '') + ' ago';
    },

    escapeHtml: function (text) {
      if (!text) return '';
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    },

    openRelated: function (type, id) {
      const moduleMap = {
        purchase_order: 'CreatePO', quote: 'QuoteMgmt',
        requisition: 'ViewReq', conversation: 'Chat', limit: 'Limits'
      };
      const module = moduleMap[type];
      if (module) {
        sessionStorage.setItem('recon_open_related', JSON.stringify({ type: type, id: id }));
        loadModule(module);
      }
    },

    // ---------- Filter / Group UI ----------
    applyFilterUI: function () {
      const filterBtn = document.getElementById('notifFilterBtn');
      const groupBtn = document.getElementById('notifGroupBtn');
      const clearBtn = document.getElementById('notifClearFilter');
      if (filterBtn) {
        if (this.filter.relatedType && this.filter.relatedId) {
          filterBtn.textContent = 'Filter: ' + (this.filter.relatedType === 'requisition' ? 'REQ' : 'QT') + ' #' + this.filter.relatedId;
          filterBtn.classList.add('btn-primary');
          filterBtn.classList.remove('btn-outline-secondary');
        } else {
          filterBtn.textContent = 'Filter by Req/Quote';
          filterBtn.classList.remove('btn-primary');
          filterBtn.classList.add('btn-outline-secondary');
        }
      }
      if (clearBtn) {
        clearBtn.style.display = (this.filter.relatedType && this.filter.relatedId) ? 'inline-block' : 'none';
      }
      if (groupBtn) {
        groupBtn.textContent = this.groupByRecord ? 'Grouping: ON' : 'Grouping: OFF';
        groupBtn.classList.toggle('btn-primary', this.groupByRecord);
        groupBtn.classList.toggle('btn-outline-secondary', !this.groupByRecord);
      }
    },

    setFilter: function (relatedType, relatedId) {
      this.filter = { relatedType: relatedType, relatedId: relatedId };
      try { localStorage.setItem(STORAGE_FILTER_KEY, JSON.stringify(this.filter)); } catch (e) {}
      this.applyFilterUI();
      this.load();
    },

    clearFilter: function () {
      this.filter = { relatedType: null, relatedId: null };
      try { localStorage.removeItem(STORAGE_FILTER_KEY); } catch (e) {}
      this.applyFilterUI();
      this.load();
    },

    toggleGrouping: function () {
      this.groupByRecord = !this.groupByRecord;
      try { localStorage.setItem(STORAGE_GROUP_KEY, String(this.groupByRecord)); } catch (e) {}
      this.applyFilterUI();
      this.load();
    },

    // ---------- Subscriptions ----------
    renderSubscriptions: function () {
      const container = document.getElementById('notifSubscriptionsList');
      if (!container) return;
      container.innerHTML = '<div class="text-center text-muted small">Loading subscriptions...</div>';

      RECON_API.getNotificationSubscriptions()
        .then(function (res) {
          const data = (res && res.data) || [];
          NotificationsModule.renderSubscriptionList(data);
          NotificationsModule.applyFilterUI();
        })
        .catch(function (err) {
          console.error('renderSubscriptions error:', err);
          container.innerHTML = '<div class="text-center text-danger small">Failed to load subscriptions</div>';
        });
    },

    renderSubscriptionList: function (data) {
      const container = document.getElementById('notifSubscriptionsList');
      if (!container) return;
      if (data.length === 0) {
        container.innerHTML = '<div class="text-center text-muted small py-3">No subscribed requisitions or quotes.</div>';
        return;
      }
      let html = '';
      data.forEach(function (s) {
        const checked = s.subscribed ? 'checked' : '';
        const label = (s.record_no || s.related_id || '') + ' (' + (s.related_type || '') + ')';
        html +=
          '<div class="form-check d-flex justify-content-between align-items-center mb-2">' +
          '  <span class="text-truncate" style="max-width:160px;" title="' + NotificationsModule.escapeHtml(label) + '">' +
          NotificationsModule.escapeHtml(label) + '</span>' +
          '  <input class="form-check-input ms-2" type="checkbox" ' + checked +
          '     data-type="' + NotificationsModule.escapeHtml(s.related_type) + '"' +
          '     data-id="' + NotificationsModule.escapeHtml(s.related_id) + '">' +
          '</div>';
      });
      container.innerHTML = html;
      // wire checkboxes
      container.querySelectorAll('input.form-check-input').forEach(function (cb) {
        cb.addEventListener('change', function () {
          const t = cb.getAttribute('data-type');
          const id = cb.getAttribute('data-id');
          NotificationsModule.toggleSubscription(t, id, cb.checked);
        });
      });
    },

    toggleSubscription: function (relatedType, relatedId, subscribed) {
      RECON_API.upsertNotificationSubscription(relatedType, relatedId, subscribed)
        .then(function () {
          NotificationsModule.renderSubscriptions();
          NotificationsModule.load();
        })
        .catch(function (err) {
          console.error('toggleSubscription error:', err);
        });
    },
  };
})();


