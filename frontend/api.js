// ============================================
// RECON ERP API Client
// Replaces google.script.run with fetch() REST API calls
// ============================================

// Default: same-origin /api/v1 (frontend served by the API server).
// Override with window.RECON_API_BASE_URL before this script loads
// (e.g. for a separate static host pointing at a remote API).
const IS_LOCAL_HOST = typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
const IS_TEST_HOST = typeof window !== 'undefined' &&
  /^recon-erp-ui-test(\.|$)/i.test(window.location.hostname);
const RECON_ENV = IS_TEST_HOST ? 'test' : (IS_LOCAL_HOST ? 'local' : 'production');
if (typeof window !== 'undefined') {
  window.RECON_ENV = RECON_ENV;
}
const API_BASE_URL = window.RECON_API_BASE_URL ||
  (IS_LOCAL_HOST
    ? 'http://localhost:3000/api/v1'
    : IS_TEST_HOST
      ? 'https://recon-erp-api-test.reconerp.workers.dev/api/v1'
      : 'https://recon-erp-api.reconerp.workers.dev/api/v1');
const AUTH_TOKEN_KEY = IS_LOCAL_HOST
  ? 'recon_auth_token_local'
  : IS_TEST_HOST
    ? 'recon_auth_token_test'
    : 'recon_auth_token';

// High-visibility banner so users always know when they are in the Test DB
if (IS_TEST_HOST && typeof document !== 'undefined') {
  const showTestBanner = () => {
    if (document.getElementById('recon-test-env-banner')) return;
    if (document.title && !document.title.startsWith('[TEST] ')) {
      document.title = '[TEST] ' + document.title;
    }
    const banner = document.createElement('div');
    banner.id = 'recon-test-env-banner';
    banner.setAttribute('role', 'status');
    banner.style.cssText = [
      'position:fixed',
      'top:0',
      'left:0',
      'right:0',
      'z-index:2147483000',
      'background:#d97706',
      'color:#fff',
      'font-family:system-ui,-apple-system,Segoe UI,sans-serif',
      'font-size:12px',
      'font-weight:700',
      'letter-spacing:0.03em',
      'text-align:center',
      'padding:4px 10px',
      'line-height:1.3',
      'box-shadow:0 2px 6px rgba(0,0,0,0.2)',
      'pointer-events:none'
    ].join(';');
    banner.textContent = 'TEST DATABASE — Sandbox only. Changes here do NOT affect live data.';
    document.body.prepend(banner);
    document.body.style.paddingTop = (parseFloat(getComputedStyle(document.body).paddingTop) || 0) + 24 + 'px';
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', showTestBanner);
  } else {
    showTestBanner();
  }
}

const RECON_API = {
  _token: null,
  _authExpiredFired: false,

  init() {
    try {
      this._token = sessionStorage.getItem(AUTH_TOKEN_KEY) || (localStorage.getItem(AUTH_TOKEN_KEY) || null);
    } catch (e) {
      // Tracking prevention or private mode may block storage access
      this._token = null;
    }
  },

  setToken(token) {
    this._token = token;
    if (token) {
      this._authExpiredFired = false;
    }
    try {
      if (token) sessionStorage.setItem(AUTH_TOKEN_KEY, token);
      else sessionStorage.removeItem(AUTH_TOKEN_KEY);
    } catch(e) {}
    try {
      if (token) {
        localStorage.setItem(AUTH_TOKEN_KEY, token);
      } else {
        localStorage.removeItem(AUTH_TOKEN_KEY);
      }
    } catch(e) {}
  },

  getToken() {
    if (!this._token) {
      try {
        this._token = sessionStorage.getItem(AUTH_TOKEN_KEY) || (localStorage.getItem(AUTH_TOKEN_KEY) || null);
      } catch (e) {
        this._token = null;
      }
    }
    return this._token;
  },

  clearToken() {
    this.setToken(null);
  },

  clearSessionStorage() {
    this.clearToken();
    try { localStorage.removeItem('recon_user_secure'); } catch (e) {}
    try { sessionStorage.removeItem('recon_user_secure'); } catch (e) {}
  },

  decodeTokenPayload(token) {
    const raw = token || this.getToken();
    if (!raw || typeof raw !== 'string') return null;
    const parts = raw.split('.');
    if (parts.length !== 3) return null;
    try {
      const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
      return JSON.parse(atob(padded));
    } catch (e) {
      return null;
    }
  },

  isTokenExpired(token = null) {
    const raw = token || this.getToken();
    if (!raw) return true;
    const payload = this.decodeTokenPayload(raw);
    if (!payload) return true;
    if (typeof payload.exp === 'number') {
      return Date.now() >= payload.exp * 1000;
    }
    return false;
  },

  _isAuthError(status, data) {
    if (status === 401) return true;
    if (status === 403 && data) {
      if (data.code === 'TOKEN_EXPIRED' || data.code === 'INVALID_TOKEN') return true;
      const msg = String(data.message || '');
      if (/invalid or expired token|token expired|access token required/i.test(msg)) return true;
    }
    return false;
  },

  handleAuthExpired(reason = 'Token expired') {
    this.clearSessionStorage();
    if (!this._authExpiredFired && typeof window !== 'undefined') {
      this._authExpiredFired = true;
      window.dispatchEvent(new CustomEvent('recon-auth-expired', { detail: { reason } }));
    }
  },

  async _request(endpoint, method = 'GET', body = null) {
    const url = `${API_BASE_URL}${endpoint}`;
    const headers = {
      'Content-Type': 'application/json'
    };

    const isPublicAuthEndpoint = /^\/auth\/(login|reset-pin|confirm-reset-pin)/.test(endpoint);
    const token = this.getToken();
    if (token) {
      if (!isPublicAuthEndpoint && this.isTokenExpired(token)) {
        this.handleAuthExpired('Token expired');
        throw new Error('Token expired');
      }
      headers['Authorization'] = `Bearer ${token}`;
    }

    const options = {
      method,
      headers
    };

    if (body && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
      options.body = JSON.stringify(body);
    }

    try {
      const response = await fetch(url, options);
      const data = await response.json();

      if (!response.ok) {
        if (!isPublicAuthEndpoint && this._isAuthError(response.status, data)) {
          this.handleAuthExpired(data && data.message ? data.message : 'Token expired');
        }
        throw new Error(data.message || `API error: ${response.status}`);
      }

      return data;
    } catch (err) {
      if (err instanceof TypeError && err.message.includes('fetch')) {
        throw new Error('Network error - unable to reach API server');
      }
      throw err;
    }
  },

  // ============================================
  // Auth
  // ============================================
  async login(userId, pin) {
    const data = await this._request('/auth/login', 'POST', { userId, pin });
    if (data.status === 'success' && data.data && data.data.token) {
      this.setToken(data.data.token);
    }
    return data;
  },

  async resetPin(email) {
    return this._request('/auth/reset-pin', 'POST', { email });
  },

  async confirmResetPin(token, newPin) {
    return this._request('/auth/confirm-reset-pin', 'POST', { token, newPin });
  },

  async getMe() {
    return this._request('/auth/me', 'GET');
  },

  async changePin(oldPin, newPin) {
    return this._request('/auth/change-pin', 'POST', { oldPin, newPin });
  },

  async logout() {
    const data = await this._request('/auth/logout', 'POST');
    this.clearToken();
    return data;
  },

  // ============================================
  // Reference Data (Validation)
  // ============================================
  async getSites() {
    return this._request('/reference/sites', 'GET');
  },

  async getCategories() {
    return this._request('/reference/categories', 'GET');
  },

  async getBrands() {
    return this._request('/reference/brands', 'GET');
  },

  async getSuppliers() {
    return this._request('/reference/suppliers', 'GET');
  },

  async getCurrencies(includeInactive = false) {
    const qs = includeInactive ? '?includeInactive=1' : '';
    return this._request(`/reference/currencies${qs}`, 'GET');
  },

  async createCurrency(data) {
    return this._request('/reference/currencies', 'POST', data);
  },

  async updateCurrency(id, data) {
    return this._request(`/reference/currencies/${encodeURIComponent(id)}`, 'PUT', data);
  },

  async deleteCurrency(id) {
    return this._request(`/reference/currencies/${encodeURIComponent(id)}`, 'DELETE');
  },

  async getValidationData() {
    return this._request('/reference/validation', 'GET');
  },

  // ============================================
  // Movement Validation (for Control Combustible asset dropdowns)
  // ============================================
  async getMovementValidation() {
    return this._request('/legacy/getMovementValidation', 'POST', {});
  },

  async getPeople() {
    return this._request('/legacy/getPeople', 'POST', {});
  },

  async getFuelTanks(site) {
    const qs = site ? `?site=${encodeURIComponent(site)}` : '';
    return this._request(`/fuel/tanks${qs}`);
  },

  async createFuelTank(data) {
    return this._request('/fuel/tanks', 'POST', data);
  },

  async updateFuelTank(id, data) {
    return this._request(`/fuel/tanks/${id}`, 'PUT', data);
  },

  async getLastFuelEntry(assetId) {
    try {
      const res = await this._request(`/fuel/last-odometer?asset_id=${encodeURIComponent(assetId)}`);
      return res;
    } catch (e) {
      return this._request('/legacy/getLastFuelEntry', 'POST', { args: [assetId] });
    }
  },

  async saveFuelEntry(data) {
    try {
      return await this._request('/fuel/entry', 'POST', data);
    } catch (e) {
      return this._request('/legacy/saveFuelEntry', 'POST', { args: [data] });
    }
  },

  async getFuelHistory(tankId) {
    try {
      const qs = tankId ? `?tank_id=${encodeURIComponent(tankId)}` : '';
      const res = await this._request(`/fuel/history${qs}`);
      return (res && res.data) ? res.data : res;
    } catch (e) {
      return this._request('/legacy/getFuelHistory', 'POST', { args: [{ tank_id: tankId }] });
    }
  },

  async getFuelBalance(tankId) {
    try {
      const qs = tankId ? `?tank_id=${encodeURIComponent(tankId)}` : '';
      const res = await this._request(`/fuel/balance${qs}`);
      return (res && res.data) ? res.data : res;
    } catch (e) {
      return this._request('/legacy/getFuelBalance', 'POST', { args: [{ tank_id: tankId }] });
    }
  },

  async getFuelPurchaseHistory(tankId) {
    try {
      const qs = tankId ? `?tank_id=${encodeURIComponent(tankId)}` : '';
      const res = await this._request(`/fuel/purchases${qs}`);
      return (res && res.data) ? res.data : res;
    } catch (e) {
      return this._request('/legacy/getFuelPurchaseHistory', 'POST', { args: [{ tank_id: tankId }] });
    }
  },

  async saveFuelPurchase(data) {
    try {
      return await this._request('/fuel/purchase', 'POST', data);
    } catch (e) {
      return this._request('/legacy/saveFuelPurchase', 'POST', { args: [data] });
    }
  },

  // ============================================
  // Vehicle Tracking
  // ============================================
  async getVehicles() {
    return this._request('/vehicles', 'GET');
  },

  async getVehicle(id) {
    return this._request('/vehicles/' + id, 'GET');
  },

  async createVehicle(data) {
    return this._request('/vehicles', 'POST', data);
  },

  async updateVehicle(id, data) {
    return this._request('/vehicles/' + id, 'PUT', data);
  },

  async getVoyages(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/voyages${query ? '?' + query : ''}`, 'GET');
  },

  async getVoyage(id) {
    return this._request('/voyages/' + id, 'GET');
  },

  async createVoyage(data) {
    return this._request('/voyages', 'POST', data);
  },

  async updateVoyage(id, data) {
    return this._request('/voyages/' + id, 'PUT', data);
  },

  async sendGpsPoint(voyageId, data) {
    return this._request('/voyages/' + voyageId + '/gps', 'POST', data);
  },

  async getVoyageGpsPoints(voyageId) {
    return this._request('/voyages/' + voyageId + '/gps', 'GET');
  },

  async addVoyageExpense(voyageId, data) {
    return this._request('/voyages/' + voyageId + '/expenses', 'POST', data);
  },

  async getVoyageExpenses(voyageId) {
    return this._request('/voyages/' + voyageId + '/expenses', 'GET');
  },

  // ============================================
  // Products
  // ============================================
  async getProducts(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/products${query ? '?' + query : ''}`, 'GET');
  },

  async getProductByGeo(geo) {
    return this._request(`/products/${encodeURIComponent(geo)}`, 'GET');
  },

  // ============================================
  // Stock
  // ============================================
  async getStock(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/stock${query ? '?' + query : ''}`, 'GET');
  },

  async getAvailableStock(itemId) {
    return this._request(`/stock/available/${encodeURIComponent(itemId)}`, 'GET');
  },

  // ============================================
  // Requisitions
  // ============================================
  async getRequisitions(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/requisitions${query ? '?' + query : ''}`, 'GET');
  },

  async getRequirementsHistory() {
    return this._request('/legacy/getRequirementsHistory', 'POST', { args: [] });
  },

  async getFullStockData() {
    return this._request('/legacy/getFullStockData', 'POST', { args: [] });
  },

  async getRequisition(id) {
    return this._request(`/requisitions/${id}`, 'GET');
  },

  async createRequisition(data) {
    return this._request('/requisitions', 'POST', data);
  },

  async updateRequisition(id, data) {
    return this._request(`/requisitions/${id}`, 'PUT', data);
  },

  async deleteRequisition(id) {
    return this._request(`/requisitions/${id}`, 'DELETE');
  },

  // ============================================
  // Movements
  // ============================================
  async getMovements(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/movements${query ? '?' + query : ''}`, 'GET');
  },

  async bulkIssueItems(data) {
    return this._request('/movements/bulk-issue', 'POST', data);
  },

  async getMovement(movementId) {
    return this._request(`/movements/${encodeURIComponent(movementId)}`, 'GET');
  },

  // ============================================
  // Site Transfers
  // ============================================
  async getSiteTransfers(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/site-transfers${query ? '?' + query : ''}`, 'GET');
  },

  async getSiteTransfer(id) {
    return this._request(`/site-transfers/${encodeURIComponent(id)}`, 'GET');
  },

  async createSiteTransfer(data) {
    return this._request('/site-transfers', 'POST', data);
  },

  async updateSiteTransfer(id, data) {
    return this._request(`/site-transfers/${encodeURIComponent(id)}`, 'PUT', data);
  },

  async deleteSiteTransfer(id) {
    return this._request(`/site-transfers/${encodeURIComponent(id)}`, 'DELETE');
  },

  async despatchSiteTransfer(id, data) {
    return this._request(`/site-transfers/${encodeURIComponent(id)}/despatch`, 'POST', data);
  },

  async receiveSiteTransfer(id, data) {
    return this._request(`/site-transfers/${encodeURIComponent(id)}/receive`, 'POST', data);
  },

  async cancelSiteTransfer(id) {
    return this._request(`/site-transfers/${encodeURIComponent(id)}/cancel`, 'POST');
  },

  // ============================================
  // Guia de Despacho (InputDTE Bridge)
  // ============================================
  async getGuiaRequisitions(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/guia-despacho/requisitions${query ? '?' + query : ''}`, 'GET');
  },

  async getGuiaRequisitionItems(id) {
    return this._request(`/guia-despacho/requisitions/${encodeURIComponent(id)}/items`, 'GET');
  },

  async getGuiaDespachoLogs(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/guia-despacho/logs${query ? '?' + query : ''}`, 'GET');
  },

  async getGuiaDespachoLog(id) {
    return this._request(`/guia-despacho/logs/${encodeURIComponent(id)}`, 'GET');
  },

  async createGuiaDespachoLogs(data) {
    return this._request('/guia-despacho/logs', 'POST', data);
  },

  async saveGuiaDespachoFolio(id, data) {
    return this._request(`/guia-despacho/logs/${encodeURIComponent(id)}/folio`, 'PATCH', data);
  },

  async deleteGuiaDespachoLog(id) {
    return this._request(`/guia-despacho/logs/${encodeURIComponent(id)}`, 'DELETE');
  },

  async getIncomingGuias(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/guia-despacho/incoming${query ? '?' + query : ''}`, 'GET');
  },

  async getIncomingGuiaItems(guiaLogIds = []) {
    return this._request('/guia-despacho/incoming/items', 'POST', { guia_log_ids: guiaLogIds });
  },

  async receiveGuiaDespachoItems(data) {
    return this._request('/guia-despacho/receive', 'POST', data);
  },

  // ============================================
  // Quotes
  // ============================================
  async getQuotes(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/quotes${query ? '?' + query : ''}`, 'GET');
  },

  async getHistoryData() {
    // Mirrors gas-shim.js getHistoryData: fetch all quotes and flatten items into rows
    const res = await this._request('/quotes', 'GET', { limit: 1000 });
    const quotes = (res && res.data) || [];
    const rows = [];
    quotes.forEach(function (q) {
      var items = [];
      try { items = JSON.parse(q.items_json || '[]'); } catch (e) { items = []; }
      var supplier = q.supplier_name || '';
      var faena = q.req_site || q.site || '';
      var orderId = q.requisition_no || '';
      var quoteId = q.quote_no || '';
      var refCotiz = q.ref_cotiz || '';
      var quoteLink = q.pdf_url || '';
      var currency = q.currency || 'CLP';
      var exchangeRate = Number(q.exchange_rate) || 1;
      var quotedDocUrl = q.quoted_doc_url || '';
      items.forEach(function (it) {
        var status = it.status || q.status || 'Pending';
        var geo = it.geo || '';
        var pn = it.pn || '';
        var desc = it.description_es || it.description_en || '';
        var qty = Number(it.quantity || it.approved_qty || it.received_qty || 0);
        var price = Number(it.unit_price || 0);
        var total = Number(it.total_price || 0);
        var category = it.category || '';
        var subCategory = it.sub_category || '';
        var supplierQuoteNo = it.supplier_quote_no || refCotiz || '';
        rows.push({
          orderId: orderId,
          timestamp: q.updated_at || q.created_at || '',
          timestampIso: q.updated_at || q.created_at || '',
          supplier: supplier,
          faena: faena,
          geo: geo,
          pn: pn,
          desc: desc,
          cant: qty,
          estado: status,
          quoteId: quoteId,
          refCotiz: refCotiz,
          quoteLink: quoteLink,
          supplierQuoteNo: supplierQuoteNo,
          quotedDocUrl: quotedDocUrl,
          currency: currency,
          exchangeRate: exchangeRate,
          price: price,
          total: total,
          category: category,
          subCategory: subCategory,
          emails: q.emails || ''
        });
      });
    });
    return rows;
  },

  async getQuote(id) {
    return this._request(`/quotes/${id}`, 'GET');
  },

  async createQuote(data) {
    return this._request('/quotes', 'POST', data);
  },

  async updateQuoteStatus(id, status) {
    return this._request(`/quotes/${id}/status`, 'PUT', { status });
  },

  /**
   * receiveQuote — Site users mark a Despatched quote as Received (full or partial)
   * @param {string} id  Quote ID
   * @param {Array}  items  [{ quote_item_id, received_qty }]
   * @param {string} receive_type 'full' | 'partial'
   */
  async receiveQuote(id, items, receive_type = 'full') {
    return this._request(`/quotes/${id}/receive`, 'PUT', { items, receive_type });
  },

  // ============================================
  // Background Jobs
  // ============================================
  async getJob(jobId) {
    return this._request(`/jobs/${jobId}`, 'GET');
  },

  async getJobs(jobIds) {
    return this._request('/jobs', 'POST', { jobIds });
  },

  // ============================================
  // Files
  // ============================================
  async uploadFile(file, category = 'general') {
    const token = this.getToken();
    if (token && this.isTokenExpired(token)) {
      this.handleAuthExpired('Token expired');
      throw new Error('Token expired');
    }

    const formData = new FormData();
    formData.append('file', file);
    if (category) {
      formData.append('category', category);
    }

    const headers = {};
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(`${API_BASE_URL}/files/upload`, {
      method: 'POST',
      headers,
      body: formData
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      if (this._isAuthError(response.status, data)) {
        this.handleAuthExpired(data && data.message ? data.message : 'Token expired');
      }
      throw new Error(data.message || `Upload failed: ${response.status}`);
    }

    return response.json();
  },

  getFileDownloadUrl(fileId) {
    return `${API_BASE_URL}/files/${encodeURIComponent(fileId)}/download`;
  },

  resolveFileUrl(url) {
    const value = String(url || '').trim();
    if (!value) return '';

    try {
      const parsed = new URL(value, window.location.origin);
      const apiOrigin = new URL(API_BASE_URL).origin;
      if (
        parsed.origin === window.location.origin &&
        parsed.pathname.startsWith('/api/v1/files/')
      ) {
        return `${API_BASE_URL}${parsed.pathname.slice('/api/v1'.length)}${parsed.search}${parsed.hash}`;
      }
      if (
        parsed.origin === apiOrigin &&
        parsed.pathname.startsWith(new URL(API_BASE_URL).pathname + '/files/')
      ) {
        return parsed.href;
      }
    } catch (err) {
      console.warn('Could not resolve file URL:', err);
    }

    return value;
  },

  async downloadFileFromUrl(url) {
    const headers = {};
    const token = this.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;

    const response = await fetch(this.resolveFileUrl(url), { headers });
    if (!response.ok) {
      let message = `Download failed: ${response.status}`;
      let data = null;
      try {
        data = await response.json();
        if (data && data.message) message = data.message;
      } catch (err) {
        // Keep the HTTP status message when the server response is not JSON.
      }
      if (this._isAuthError(response.status, data)) {
        this.handleAuthExpired(message);
      }
      throw new Error(message);
    }

    return response.blob();
  },

  openFileInNewTab(url) {
    const resolvedUrl = this.resolveFileUrl(url);
    const parsedUrl = new URL(resolvedUrl, window.location.origin);
    const apiBase = new URL(API_BASE_URL);
    const isManagedFile = parsedUrl.origin === apiBase.origin &&
      parsedUrl.pathname.startsWith(apiBase.pathname + '/files/');
    if (!isManagedFile) return true;

    const tab = window.open('about:blank', '_blank');
    if (!tab) {
      window.alert('Allow pop-ups to open this attachment.');
      return false;
    }

    this.downloadFileFromUrl(resolvedUrl)
      .then((blob) => {
        const objectUrl = URL.createObjectURL(blob);
        tab.location.href = objectUrl;
        setTimeout(() => URL.revokeObjectURL(objectUrl), 5 * 60 * 1000);
      })
      .catch((err) => {
        console.error('Could not open quote attachment:', err);
        tab.document.title = 'Unable to open attachment';
        tab.document.body.textContent = `Unable to open attachment: ${err.message}`;
      });

    return false;
  },

  async downloadFile(fileId) {
    return this.downloadFileFromUrl(this.getFileDownloadUrl(fileId));
  },

  // ============================================
  // Google Sheets Sync (preview-before-import + connection)
  // ============================================
  async getSheetsStatus() {
    return this._request('/sheets/status', 'GET');
  },

  async getSheetsConnection() {
    return this._request('/sheets/connection', 'GET');
  },

  async saveSheetsConnection(data) {
    return this._request('/sheets/connection', 'PUT', data);
  },

  async testSheetsConnection(sheetId) {
    return this._request('/sheets/test', 'POST', sheetId ? { sheetId } : {});
  },

  async previewSheets(sheet) {
    return this._request('/sheets/preview', 'POST', sheet ? { sheet } : {});
  },

  async importSheets(sheet) {
    return this._request('/sheets/import', 'POST', sheet ? { sheet } : {});
  },

  async previewPasted(sheet, text) {
    return this._request('/sheets/paste-preview', 'POST', { sheet, text });
  },

  async importPasted(sheet, text, columnMap, hasHeaderRow) {
    return this._request('/sheets/paste-import', 'POST', { sheet, text, columnMap, hasHeaderRow });
  },

  async previewPastedWithMap(sheet, text, columnMap, hasHeaderRow) {
    return this._request('/sheets/paste-preview', 'POST', { sheet, text, columnMap, hasHeaderRow });
  },

  async getColumnMapping(sheetKey) {
    return this._request('/sheets/mapping/' + sheetKey, 'GET');
  },

  async saveColumnMapping(sheetKey, mapping) {
    return this._request('/sheets/mapping/' + sheetKey, 'PUT', { mapping });
  },
  async getSchemaDefinitions() {
    return this._request('/sheets/schema-definitions', 'GET');
  },

  async fetchRemoteSheet(sheetId, sheetName) {
    return this._request('/sheets/fetch-remote-sheet', 'POST', { sheetId, sheetName });
  },

  async previewTransformed(sheetKey, headers, sampleRows, mapping) {
    return this._request('/sheets/preview-transformed', 'POST', { sheetKey, headers, sampleRows, mapping });
  },

  async syncRemoteTab(sheetId, sheetKey, mapping, targetTankId, extra) {
    const payload = Object.assign({ sheetId, sheetKey, mapping, targetTankId }, extra || {});
    return this._request('/sheets/sync-remote-tab', 'POST', payload);
  },


  // ============================================
  // System & Permissions
  // ============================================
  async getConfig() {
    return this._request('/system/config', 'GET');
  },

  _parseConfigFlag(v, def = false) {
    if (v === undefined || v === null || v === '') return def;
    const s = String(v).trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes') return true;
    if (s === 'false' || s === '0' || s === 'no') return false;
    return def;
  },

  _buildGlobalConfigArray(cfg = {}) {
    const f = (k, def) => this._parseConfigFlag(cfg[k], def);
    return [
      { feature: 'reqEmailEnabled', status: f('reqEmailEnabled', false) },
      { feature: 'reqPdfEnabled', status: f('reqPdfEnabled', false) },
      { feature: 'quoEmailEnabled', status: f('quoEmailEnabled', false) },
      { feature: 'quoPdfEnabled', status: f('quoPdfEnabled', false) },
      { feature: 'quoteEmailPending', status: f('quoteEmailPending', true) },
      { feature: 'quoteEmailQuoted', status: f('quoteEmailQuoted', true) },
      { feature: 'quoteEmailApproved', status: f('quoteEmailApproved', true) },
      { feature: 'quoteEmailSent', status: f('quoteEmailSent', false) },
      { feature: 'quoteEmailReceived', status: f('quoteEmailReceived', false) },
      { feature: 'quoteEmailDespatched', status: f('quoteEmailDespatched', false) },
      { feature: 'quoteEmailFinalReceived', status: f('quoteEmailFinalReceived', false) }
    ];
  },

  setGlobalConfigFlag(feature, enabled) {
    if (!feature || typeof window === 'undefined') return;
    const arr = Array.isArray(window.globalConfig) ? window.globalConfig : [];
    const val = Boolean(enabled);
    const existing = arr.find((item) => item && item.feature === feature);
    if (existing) {
      existing.status = val;
    } else {
      arr.push({ feature, status: val });
    }
    window.globalConfig = arr;
  },

  async syncGlobalConfig() {
    if (this._configSyncPromise) return this._configSyncPromise;
    this._configSyncPromise = (async () => {
      try {
        const res = await this.getConfig();
        const cfg = (res && res.data) || {};
        const arr = this._buildGlobalConfigArray(cfg);
        if (typeof window !== 'undefined') {
          window.globalConfig = arr;
        }
        return arr;
      } finally {
        this._configSyncPromise = null;
      }
    })();
    return this._configSyncPromise;
  },

  async healthCheck() {
    return this._request('/health', 'GET');
  },

  async getPermissionsMatrix() {
    return this._request('/permissions/matrix', 'GET');
  },

  async getMyPermissions() {
    return this._request('/permissions/my', 'GET');
  },

  async updateRolePermissions(roleId, permissions, name, description) {
    return this._request('/permissions/roles/' + encodeURIComponent(roleId), 'PUT', { permissions, name, description });
  },

  async createRole(id, name, description, cloneFrom) {
    return this._request('/permissions/roles', 'POST', { id, name, description, cloneFrom });
  },

  async resetPermissions() {
    return this._request('/permissions/reset', 'POST');
  },
  async getAdminData() {
    // Mirrors gas-shim.js getAdminData: combines validation, config, users, people, currencies
    const [validationRes, configRes, usersRes, peopleRes, currenciesRes] = await Promise.all([
      this._request('/reference/validation', 'GET'),
      this._request('/system/config', 'GET'),
      this._request('/users', 'GET'),
      this._request('/legacy/getPeople', 'POST', { args: [] }).catch(() => []),
      this._request('/reference/currencies?includeInactive=1', 'GET').catch(() => null)
    ]);
    const d = validationRes && validationRes.data ? validationRes.data : {};
    const cfg = configRes && configRes.data ? configRes.data : {};
    const users = Array.isArray(usersRes) ? usersRes : (usersRes && usersRes.data ? usersRes.data : []);
    const people = Array.isArray(peopleRes) ? peopleRes : (peopleRes && peopleRes.data ? peopleRes.data : []);
    const rawCurrencies = (currenciesRes && Array.isArray(currenciesRes.data)) ? currenciesRes.data : (d.currencies || []);
    const catMap = {};
    (d.categories || []).forEach(function (c) { catMap[c.id] = c.name; });
    const flag = (v, def) => this._parseConfigFlag(v, def);
    return {
      sites: (d.sites || []).map(function (s) {
        return {
          name: s.name || '',
          code: s.code || '',
          suffix: s.suffix || s.code || s.site_id || '',
          email: s.email || '',
          address: s.address || '',
          latitude: s.latitude != null ? s.latitude : '',
          longitude: s.longitude != null ? s.longitude : '',
          active: s.active != null ? s.active : 1
        };
      }),
      categories: (d.categories || []).map(function (c) { return { name: c.name, email: c.email || '' }; }),
      subCats: (d.subCategories || []).map(function (s) { return { parent: catMap[s.category_id] || '', name: s.name }; }),
      brands: (d.brands || []).map(function (b) { return { name: b.name }; }),
      suppliers: (d.suppliers || []).map(function (s) { return { name: s.name, email: s.email || '' }; }),
      subAreas: (d.subAreas || []).map(function (s) { return { name: s.name, email: s.email || '', site: s.site || 'Workshop', suffix: s.suffix || '', active: s.active != null ? s.active : 1 }; }),
      currencies: rawCurrencies.map(function (c) {
        return {
          id: c.id,
          name: c.name || '',
          code: c.code || '',
          symbol: c.symbol || '',
          active: c.active != null ? c.active : 1
        };
      }),
      users: users,
      people: people,
      quoPdfEnabled: flag(cfg.quoPdfEnabled, false),
      quoEmailEnabled: flag(cfg.quoEmailEnabled, false),
      reqPdfEnabled: flag(cfg.reqPdfEnabled, false),
      reqEmailEnabled: flag(cfg.reqEmailEnabled, false),
      quoteEmailPending: flag(cfg.quoteEmailPending, true),
      quoteEmailQuoted: flag(cfg.quoteEmailQuoted, true),
      quoteEmailApproved: flag(cfg.quoteEmailApproved, true),
      quoteEmailSent: flag(cfg.quoteEmailSent, false),
      quoteEmailReceived: flag(cfg.quoteEmailReceived, false),
      quoteEmailDespatched: flag(cfg.quoteEmailDespatched, false),
      quoteEmailFinalReceived: flag(cfg.quoteEmailFinalReceived, false)
    };
  },
  // ============================================
  // Notifications (Feature 1)
  // ============================================
  async getNotifications(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/notifications${query ? '?' + query : ''}`, 'GET');
  },
  async getNotificationUnreadCount() {
    return this._request('/notifications/unread-count', 'GET');
  },
  async createNotification(data) {
    return this._request('/notifications', 'POST', data);
  },
  async markNotificationRead(id) {
    return this._request(`/notifications/${encodeURIComponent(id)}/read`, 'PUT');
  },
  async markAllNotificationsRead() {
    return this._request('/notifications/read-all', 'PUT');
  },
  async deleteNotification(id) {
    return this._request(`/notifications/${encodeURIComponent(id)}`, 'DELETE');
  },
  async getNotificationPreferences() {
    return this._request('/notifications/preferences', 'GET');
  },
  async updateNotificationPreferences(prefs) {
    return this._request('/notifications/preferences', 'PUT', prefs);
  },
  async getNotificationSubscriptions(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/notifications/subscriptions${query ? '?' + query : ''}`, 'GET');
  },
  async upsertNotificationSubscription(relatedType, relatedId, subscribed) {
    return this._request('/notifications/subscriptions', 'POST', { related_type: relatedType, related_id: relatedId, subscribed });
  },
  async deleteNotificationSubscription(relatedType, relatedId) {
    return this._request(`/notifications/subscriptions/${encodeURIComponent(relatedType)}/${encodeURIComponent(relatedId)}`, 'DELETE');
  },

  // ============================================
  // Chat (Feature 2)
  // ============================================
  async getConversations() {
    return this._request('/chat/conversations', 'GET');
  },
  async createConversation(data) {
    return this._request('/chat/conversations', 'POST', data);
  },
  async getMessages(conversationId, params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/chat/${encodeURIComponent(conversationId)}/messages${query ? '?' + query : ''}`, 'GET');
  },
  async sendMessage(conversationId, data) {
    return this._request(`/chat/${encodeURIComponent(conversationId)}/messages`, 'POST', data);
  },
  async getChatUsers() {
    return this._request('/chat/users', 'GET');
  },

  // Upload a chat file attachment (multipart/form-data)
  async uploadChatFile(formData) {
    const url = `${API_BASE_URL}/chat/upload`;
    const token = this.getToken();
    const headers = {};
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: formData
    });
    const data = await response.json();
    if (!response.ok) {
      if (this._isAuthError(response.status, data)) {
        this.handleAuthExpired(data && data.message ? data.message : 'Token expired');
      }
      throw new Error(data.message || `API error: ${response.status}`);
    }
    return data;
  },

  // Create a group chat
  async createGroup(data) {
    return this._request('/chat/groups', 'POST', data);
  },

  // List user's groups
  async getGroups() {
    return this._request('/chat/groups', 'GET');
  },

  // Mark a message as read (read receipt)
  async markMessageRead(messageId) {
    return this._request(`/chat/messages/${encodeURIComponent(messageId)}/read`, 'POST');
  },

  // Get read receipts for a message
  async getMessageReceipts(messageId) {
    return this._request(`/chat/messages/${encodeURIComponent(messageId)}/receipts`, 'GET');
  },

  // Get a user's online/last seen status
  async getUserStatus(userId) {
    return this._request(`/chat/users/${encodeURIComponent(userId)}/status`, 'GET');
  },

  // Update current user's online status
  async setUserStatus(isOnline) {
    return this._request('/chat/users/status', 'PUT', { is_online: isOnline });
  },

  // Pin or unpin a conversation
  async pinConversation(conversationId, isPinned) {
    return this._request(`/chat/conversations/${encodeURIComponent(conversationId)}/pin`, 'PUT', { is_pinned: isPinned });
  },

  // Broadcast typing indicator
  async sendTyping(conversationId, isTyping) {
    return this._request(`/chat/conversations/${encodeURIComponent(conversationId)}/typing`, 'POST', { is_typing: isTyping });
  },

  // Leave a conversation (keeps message history visible)
  async leaveConversation(conversationId) {
    return this._request(`/chat/conversations/${encodeURIComponent(conversationId)}/leave`, 'POST');
  },

  // ============================================
  // Purchase Orders (Feature 3)
  // ============================================
  async getPurchaseOrders(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this._request(`/purchase-orders${query ? '?' + query : ''}`, 'GET');
  },
  async getPurchaseOrder(id) {
    return this._request(`/purchase-orders/${encodeURIComponent(id)}`, 'GET');
  },
  async createPurchaseOrder(data) {
    return this._request('/purchase-orders', 'POST', data);
  },
  async updatePurchaseOrder(id, data) {
    return this._request(`/purchase-orders/${encodeURIComponent(id)}`, 'PUT', data);
  },
  async deletePurchaseOrder(id) {
    return this._request(`/purchase-orders/${encodeURIComponent(id)}`, 'DELETE');
  },
  async getPurchaseOrderPdf(id) {
    return this._request(`/purchase-orders/${encodeURIComponent(id)}/pdf`, 'GET');
  },

  // ============================================
  // Purchase Limits (Feature 4)
  // ============================================
  async getPurchaseLimits() {
    return this._request('/limits/purchase', 'GET');
  },
  async createPurchaseLimit(data) {
    return this._request('/limits/purchase', 'POST', data);
  },
  async updatePurchaseLimit(id, data) {
    return this._request(`/limits/purchase/${encodeURIComponent(id)}`, 'PUT', data);
  },
  async deletePurchaseLimit(id) {
    return this._request(`/limits/purchase/${encodeURIComponent(id)}`, 'DELETE');
  },
  async getPurchaseLimitUsage() {
    return this._request('/limits/purchase/usage', 'GET');
  },
  async checkPurchaseLimit(data) {
    return this._request("/limits/purchase/check", "POST", data);
  },

  // ============================================
  // Legacy Invoice Import endpoints
  // ============================================
  async extractInvoicePDFText(data) {
    return this._request("/legacy/extractInvoicePDFText", "POST", { args: [data] });
  },
  async saveImportedInvoice(data) {
    return this._request("/legacy/saveImportedInvoice", "POST", { args: [data] });
  },

  // ============================================
  // Legacy Graph API diagnostic endpoints
  // ============================================
  async testSendEmailViaGraph(data) {
    return this._request("/legacy/testSendEmailViaGraph", "POST", { args: [data] });
  },
  async getUiLastReceivedEmail(email) {
    return this._request("/legacy/getUiLastReceivedEmail", "POST", { args: [email] });
  },
  async testMailReadWriteCapability(mailbox) {
    return this._request("/legacy/testMailReadWriteCapability", "POST", { args: [mailbox] });
  },
  async testSendThreadSeed(data) {
    return this._request("/legacy/testSendThreadSeed", "POST", { args: [data] });
  },
  async testSendThreadReply(data) {
    return this._request("/legacy/testSendThreadReply", "POST", { args: [data] });
  },

  // ============================================
  // Legacy Scanner endpoints
  // ============================================
  async getScannerData(startDate, endDate) {
    return this._request("/legacy/getScannerData", "POST", { args: [startDate, endDate] });
  },
  async saveStockCount(data) {
    return this._request("/legacy/saveStockCount", "POST", { args: [data] });
  },
  async getItemsByCountId(countId) {
    return this._request("/legacy/getItemsByCountId", "POST", { args: [countId] });
  },

  // ============================================
  // Legacy Label Template endpoints
  // ============================================
  async saveLabelTemplate(data) {
    return this._request("/legacy/saveLabelTemplate", "POST", { args: [data] });
  },
  async getLabelTemplates(templateId = null) {
    return this._request("/legacy/getLabelTemplates", "POST", { args: [templateId] });
  },
  async deleteLabelTemplate(templateId) {
    return this._request("/legacy/deleteLabelTemplate", "POST", { args: [templateId] });
  },

  // ============================================
  // Legacy OpSphere endpoints
  // ============================================
  async opSphere_getHierarchy() {
    return this._request("/legacy/opSphere_getHierarchy", "POST", { args: [] });
  },
  async getCesiumToken() {
    return this._request("/legacy/getCesiumToken", "POST", { args: [] });
  },
  async opSphere_getRigDetails(country, site, rigId) {
    return this._request("/legacy/opSphere_getRigDetails", "POST", { args: [country, site, rigId] });
  }
};

// Initialize on load
RECON_API.init();

// Export for use in HTML
window.RECON_API = RECON_API;
