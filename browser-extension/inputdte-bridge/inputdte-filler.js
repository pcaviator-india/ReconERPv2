// ================================================================
// inputdte-filler.js — Content Script running on InputSoft
// Executes inside DocumentoDetalle iframe (all_frames: true).
// Enforces <=60 items per Guia, survives ASP.NET WebForms postbacks,
// pauses between Guias when >60 items, and NEVER auto-emits to SII.
// ================================================================
(function () {
  'use strict';

  const STORAGE_KEY = 'reconPendingGuia';
  const HUD_ID = 'reconInputDteHud';
  const MAX_DESC_LENGTH = 70;
  const MAX_ITEM_RETRIES = 2;

  // Verified selectors from https://apps.inputsoft.cl/AppWeb/Appdtebo/d_dte/DocumentoDetalle
  const SELECTORS = {
    openModalBtn: '#botonNuevoDocumento2',
    descInput: '#txt_nombre_producto',
    lineIdInput: '#txt_id_interno_linea',
    priceInput: '#txt_precio_producto',
    qtyInput: '#txt_cantidad_producto',
    unitSelect: '#ddlUnidad',
    obsTextarea: '#txt_observacion_producto',
    saveItemBtn: '#btnEditaDetalle',

    // Referencias block
    refTipo: '#ddlTipoReferencia',
    refDoc: '#txt_doc_ref',
    refFecha: '#txt_fecha_ref',
    refGlosa: '#txt_glosa_ref',
    refSaveBtn: '#button_btn_guardar_referencia',

    // Document header & Editar Guia modal
    tipoDocSelect: '#dp_tipo_documento',
    clienteSelect: '#dp_clientes',
    formaPagoSelect: '#dp_forma_pago',
    editGuiaBtn: '#btn_editar_guia',
    saveGuiaModalBtn: '#btn_modal_save_guia'
  };

  let isRunningInThisFrame = false;
  let abortRequested = false;
  let isUnloading = false;

  window.addEventListener('beforeunload', () => {
    isUnloading = true;
  });

  // Only activate inside the DocumentoDetalle frame (not w_master-pages shell)
  function isDocumentoDetalleFrame() {
    return !!(
      document.querySelector(SELECTORS.openModalBtn) ||
      document.querySelector(SELECTORS.descInput) ||
      location.href.includes('DocumentoDetalle')
    );
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isVisible(el) {
    if (!el) return false;
    return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  }

  function waitForCondition(fn, timeoutMs = 10000, pollMs = 120) {
    return new Promise((resolve, reject) => {
      const immediate = fn();
      if (immediate) return resolve(immediate);

      const start = Date.now();
      const timer = setInterval(() => {
        if (abortRequested) {
          clearInterval(timer);
          return reject(new Error('Aborted by user'));
        }
        const res = fn();
        if (res) {
          clearInterval(timer);
          resolve(res);
          return;
        }
        if (Date.now() - start >= timeoutMs) {
          clearInterval(timer);
          reject(new Error('Timed out waiting for InputSoft UI element'));
        }
      }, pollMs);
    });
  }

  function setInputValue(el, value) {
    if (!el) return;
    const strVal = value == null ? '' : String(value);
    const proto = el.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, strVal);
    } else {
      el.value = strVal;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function setSelectValue(el, targetValue, fallbackText) {
    if (!el || el.tagName !== 'SELECT') return false;
    const options = Array.from(el.options || []);
    const targetStr = String(targetValue || '').trim();
    const fallbackStr = String(fallbackText || '').trim().toUpperCase();

    let match = options.find((o) => o.value === targetStr);
    if (!match && fallbackStr) {
      match = options.find((o) => o.textContent.trim().toUpperCase() === fallbackStr);
    }
    if (!match && fallbackStr) {
      match = options.find((o) => o.textContent.trim().toUpperCase().includes(fallbackStr));
    }

    if (!match) return false;

    el.value = match.value;
    el.dispatchEvent(new Event('change', { bubbles: true }));

    // Trigger jQuery / Select2 if present on the page
    try {
      if (window.jQuery) {
        window.jQuery(el).val(match.value).trigger('change');
      }
    } catch (e) {}

    return true;
  }

  async function getState() {
    const res = await chrome.storage.local.get(STORAGE_KEY);
    return res[STORAGE_KEY] || null;
  }

  async function saveState(state) {
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
    chrome.runtime.sendMessage({ action: 'STATE_UPDATED', state }).catch(() => {});
  }

  async function getStepDelayMs() {
    try {
      const res = await chrome.storage.sync.get({ stepDelayMs: 900 });
      return Math.max(400, parseInt(res.stepDelayMs, 10) || 900);
    } catch (e) {
      return 900;
    }
  }

  // ==================== POSTBACK & TABLE ROW VERIFICATION ====================
  function isAspNetBusy() {
    try {
      const prm = window.Sys && window.Sys.WebForms && window.Sys.WebForms.PageRequestManager;
      if (prm && typeof prm.getInstance === 'function') {
        const inst = prm.getInstance();
        if (inst && typeof inst.get_isInAsyncPostBack === 'function') {
          return !!inst.get_isInAsyncPostBack();
        }
      }
    } catch (e) {}
    return false;
  }

  async function waitForPageIdle(timeoutMs = 15000) {
    try {
      await waitForCondition(() => !isAspNetBusy(), timeoutMs, 100);
    } catch (e) {
      // Ignore if page does not use ASP.NET PageRequestManager
    }
  }

  function findDetailTable() {
    const tables = Array.from(document.querySelectorAll('table'));
    for (const table of tables) {
      const headerRow = table.querySelector('thead tr') || table.querySelector('tr');
      if (!headerRow) continue;
      const headerText = (headerRow.textContent || '')
        .toUpperCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
      if (
        headerText.includes('DESCRIPCION') &&
        headerText.includes('CANTIDAD') &&
        (headerText.includes('PRECIO') || headerText.includes('TOTAL') || headerText.includes('ITEM'))
      ) {
        return table;
      }
    }
    return null;
  }

  function getDetailRowCount() {
    const table = findDetailTable();
    if (!table) return null;
    const rows = Array.from(table.querySelectorAll('tr'));
    let count = 0;
    for (const tr of rows) {
      if (tr.closest('thead')) continue;
      const cells = Array.from(tr.querySelectorAll('td'));
      if (cells.length < 4) continue;
      const firstText = (cells[0].textContent || '').trim();
      if (/^\d+$/.test(firstText)) {
        count += 1;
      }
    }
    return count;
  }

  function isItemTextInDetailTable(expectedDesc) {
    const table = findDetailTable();
    if (!table) return false;
    const needle = String(expectedDesc || '').trim().toUpperCase().slice(0, 24);
    if (!needle) return false;
    const tableText = String(table.textContent || '').toUpperCase();
    return tableText.includes(needle);
  }

  function isSaveVerified(rowCountBefore, expectedDesc) {
    const afterCount = getDetailRowCount();
    // If table is detected before AND after, require row count to increase
    if (rowCountBefore !== null && afterCount !== null) {
      return afterCount > rowCountBefore;
    }
    // If table appeared for the first time after saving item 1
    if (rowCountBefore === null && afterCount !== null && afterCount > 0) {
      return isItemTextInDetailTable(expectedDesc);
    }
    // Cannot detect Detalle table in DOM — return null (unknown), do NOT block forever
    return null;
  }

  function findVisibleErrorText() {
    const candidates = Array.from(document.querySelectorAll('.alert-danger, .swal2-html-container, .toast-error, .validation-summary-errors, [role="alert"]'));
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = String(el.textContent || '').trim().replace(/\s+/g, ' ');
      if (text) return text.slice(0, 140);
    }
    return '';
  }

  // ==================== FLOATING HUD ====================
  function ensureHud() {
    let hud = document.getElementById(HUD_ID);
    if (hud) return hud;
    hud = document.createElement('div');
    hud.id = HUD_ID;
    hud.style.cssText = [
      'position:fixed',
      'top:14px',
      'right:14px',
      'z-index:2147483647',
      'width:340px',
      'background:#ffffff',
      'border:2px solid #0d6efd',
      'border-radius:10px',
      'box-shadow:0 8px 24px rgba(0,0,0,0.22)',
      'font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif',
      'font-size:13px',
      'color:#212529',
      'padding:12px 14px'
    ].join(';');
    document.body.appendChild(hud);
    return hud;
  }

  function removeHud() {
    const hud = document.getElementById(HUD_ID);
    if (hud) hud.remove();
  }

  function renderHud({ title, subtitle, progressPct, badgeColor = '#0d6efd', buttons = [], warnings = [] }) {
    const hud = ensureHud();
    hud.style.borderColor = badgeColor;
    hud.innerHTML = '';

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;';
    const strong = document.createElement('strong');
    strong.textContent = title;
    strong.style.color = badgeColor;
    header.appendChild(strong);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.style.cssText = 'border:none;background:transparent;font-size:18px;line-height:1;cursor:pointer;color:#6c757d;';
    closeBtn.onclick = removeHud;
    header.appendChild(closeBtn);
    hud.appendChild(header);

    const sub = document.createElement('div');
    sub.textContent = subtitle;
    sub.style.cssText = 'font-size:12px;color:#495057;margin-bottom:8px;line-height:1.4;';
    hud.appendChild(sub);

    if (typeof progressPct === 'number') {
      const barWrap = document.createElement('div');
      barWrap.style.cssText = 'width:100%;height:7px;background:#e9ecef;border-radius:4px;overflow:hidden;margin-bottom:8px;';
      const bar = document.createElement('div');
      bar.style.cssText = `height:100%;width:${Math.min(100, Math.max(0, progressPct))}%;background:${badgeColor};transition:width 0.2s;`;
      barWrap.appendChild(bar);
      hud.appendChild(barWrap);
    }

    if (warnings && warnings.length > 0) {
      const warnBox = document.createElement('div');
      warnBox.style.cssText = 'background:#fff3cd;color:#664d03;padding:6px 8px;border-radius:6px;font-size:11px;margin-bottom:8px;max-height:72px;overflow-y:auto;';
      warnBox.textContent = warnings.slice(0, 4).join(' | ');
      hud.appendChild(warnBox);
    }

    if (buttons.length > 0) {
      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';
      buttons.forEach((b) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = b.label;
        btn.style.cssText = `flex:1;padding:6px 10px;border:none;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;background:${b.bg || '#0d6efd'};color:${b.color || '#fff'};`;
        btn.onclick = b.onClick;
        btnRow.appendChild(btn);
      });
      hud.appendChild(btnRow);
    }
  }

  // ==================== HEADER & REFERENCIAS HELPERS ====================
  async function applyHeaderIfEditable(state) {
    if (state.headerApplied) return;
    const h = (state.payload && state.payload.header) || {};

    // Select Tipo Documento 52 if dropdown is enabled
    const tipoDocEl = document.querySelector(SELECTORS.tipoDocSelect);
    if (tipoDocEl && !tipoDocEl.disabled && !tipoDocEl.classList.contains('disabled-dropdown')) {
      setSelectValue(tipoDocEl, '52', 'Guía de Despacho');
    }

    // Select Client RUT if dropdown is enabled
    const clienteEl = document.querySelector(SELECTORS.clienteSelect);
    if (clienteEl && h.rutReceptor && !clienteEl.disabled && !clienteEl.classList.contains('disabled-dropdown')) {
      setSelectValue(clienteEl, h.rutReceptor, h.rutReceptor);
    }

    // Select Forma de Pago if enabled
    const pagoEl = document.querySelector(SELECTORS.formaPagoSelect);
    if (pagoEl && h.formaPago && !pagoEl.disabled) {
      setSelectValue(pagoEl, h.formaPago);
    }

    state.headerApplied = true;
    await saveState(state);
  }

  async function applyReferenciasIfNeeded(state, delayMs) {
    if (state.refsApplied) return;
    const refs = (state.payload && state.payload.referencias) || [];
    if (refs.length === 0) {
      state.refsApplied = true;
      await saveState(state);
      return;
    }

    const tipoEl = document.querySelector(SELECTORS.refTipo);
    const docEl = document.querySelector(SELECTORS.refDoc);
    const fechaEl = document.querySelector(SELECTORS.refFecha);
    const glosaEl = document.querySelector(SELECTORS.refGlosa);
    const saveRefBtn = document.querySelector(SELECTORS.refSaveBtn);

    if (tipoEl && docEl && saveRefBtn && isVisible(docEl)) {
      const ref = refs[0];
      setSelectValue(tipoEl, ref.tipo || '802', 'Nota de Pedido');
      setInputValue(docEl, ref.documento || '');
      if (fechaEl && ref.fecha) setInputValue(fechaEl, ref.fecha);
      if (glosaEl) setInputValue(glosaEl, ref.glosa || '');

      state.refsApplied = true;
      await saveState(state);

      await sleep(150);
      saveRefBtn.click();
      await sleep(delayMs);
    } else {
      state.refsApplied = true;
      await saveState(state);
    }
  }

  // ==================== MAIN FILL ENGINE ====================
  async function runBatchFill() {
    if (isRunningInThisFrame) return;
    if (!isDocumentoDetalleFrame()) return;

    const state = await getState();
    if (!state || !state.payload || !Array.isArray(state.payload.batches)) return;

    if (state.status === 'paused_between_guias') {
      showPausedBetweenGuiasHud(state);
      return;
    }

    if (state.status !== 'pending' && state.status !== 'in_progress') {
      return;
    }

    const batchIdx = state.currentBatchIndex || 0;
    const batch = state.payload.batches[batchIdx];
    if (!batch || !Array.isArray(batch.items)) return;

    isRunningInThisFrame = true;
    abortRequested = false;

    try {
      const openBtn = document.querySelector(SELECTORS.openModalBtn);
      if (!openBtn) {
        renderHud({
          title: 'RECON InputDTE Bridge',
          subtitle: 'Waiting for DocumentoDetalle ("+ Nueva Linea de Detalle") to be ready...',
          badgeColor: '#f59e0b',
          buttons: [{ label: 'Retry Now', onClick: () => { isRunningInThisFrame = false; runBatchFill(); } }]
        });
        isRunningInThisFrame = false;
        return;
      }

      if (state.status === 'pending') {
        state.status = 'in_progress';
        await saveState(state);
      }

      await applyHeaderIfEditable(state);
      const delayMs = await getStepDelayMs();

      const totalInBatch = batch.items.length;
      let idx = state.currentItemIndex || 0;

      // Give InputSoft's on-load startup script (e.g. CargarModalNewDetalle()) time to finish before we click anything
      await sleep(700);
      await waitForPageIdle(10000);

      while (idx < totalInBatch) {
        if (abortRequested || isUnloading) return;

        const item = batch.items[idx];
        const expectedDesc = String(item.descripcion || '').trim().slice(0, MAX_DESC_LENGTH);
        const expectedPrice = '1'; // Always use 1 for price on Guia Despacho / InputSoft
        const expectedQty = item.cantidad != null ? String(item.cantidad) : '1';
        const expectedLineId = String(item.idInternoLinea || (idx + 1)).replace(/\D+/g, '') || String(idx + 1);
        const pct = Math.round((idx / totalInBatch) * 100);

        renderHud({
          title: `RECON Bridge v1.3 — Guía ${batchIdx + 1} of ${state.totalBatches}`,
          subtitle: `Adding item ${idx + 1} of ${totalInBatch}: ${expectedDesc.slice(0, 42)}...`,
          progressPct: pct,
          badgeColor: '#0d6efd',
          warnings: state.warnings,
          buttons: [
            {
              label: 'Abort',
              bg: '#dc3545',
              onClick: async () => {
                abortRequested = true;
                state.status = 'cancelled';
                await saveState(state);
                removeHud();
              }
            }
          ]
        });

        // Wait for any in-flight ASP.NET async postback (MicrosoftAjax.js) to finish
        await waitForPageIdle(15000);

        // 1. Wait briefly to see if InputSoft's CargarModalNewDetalle() is already opening the modal;
        //    only click "+ Nueva Linea de Detalle" if it is still closed.
        let descCheck = document.querySelector(SELECTORS.descInput);
        if (!isVisible(descCheck)) {
          try {
            descCheck = await waitForCondition(() => {
              const el = document.querySelector(SELECTORS.descInput);
              return isVisible(el) ? el : null;
            }, 900, 120);
          } catch (e) {
            descCheck = null;
          }
        }

        if (!isVisible(descCheck)) {
          const triggerBtn = await waitForCondition(() => {
            if (isAspNetBusy()) return null;
            const b = document.querySelector(SELECTORS.openModalBtn);
            return (isVisible(b) && !b.disabled) ? b : null;
          }, 12000);
          console.log('[RECON Bridge v1.3] Clicking + Nueva Linea de Detalle for item', idx + 1);
          triggerBtn.click();
        } else {
          console.log('[RECON Bridge v1.3] Modal already open for item', idx + 1);
        }

        // 2. Wait for Detalle Item modal input to become visible and settle
        const descEl = await waitForCondition(() => {
          if (isUnloading) return null;
          if (isAspNetBusy()) return null;
          const el = document.querySelector(SELECTORS.descInput);
          return isVisible(el) ? el : null;
        }, 15000);
        await sleep(350);
        if (isUnloading) return;

        // 3. Helper to fill all modal inputs (enforcing 70-char Description limit)
        const fillModalFields = () => {
          const dEl = document.querySelector(SELECTORS.descInput);
          if (dEl) setInputValue(dEl, expectedDesc);

          const lEl = document.querySelector(SELECTORS.lineIdInput);
          if (lEl) setInputValue(lEl, expectedLineId);

          const pEl = document.querySelector(SELECTORS.priceInput);
          if (pEl) setInputValue(pEl, expectedPrice);

          const qEl = document.querySelector(SELECTORS.qtyInput);
          if (qEl) setInputValue(qEl, expectedQty);

          const uEl = document.querySelector(SELECTORS.unitSelect);
          if (uEl) {
            const ok = setSelectValue(uEl, item.unidad || '1', item.unidadLabel || 'UNIDAD');
            if (!ok) {
              state.warnings = state.warnings || [];
              const warnMsg = `Line ${idx + 1}: Unit "${item.unidadLabel || item.unidad}" defaulted`;
              if (!state.warnings.includes(warnMsg)) state.warnings.push(warnMsg);
            }
          }

          const oEl = document.querySelector(SELECTORS.obsTextarea);
          if (oEl) setInputValue(oEl, item.observacion || '');
        };

        fillModalFields();
        await sleep(250);

        // Re-verify fields weren't cleared by a late modal-open handler
        const dVerify = document.querySelector(SELECTORS.descInput);
        const qVerify = document.querySelector(SELECTORS.qtyInput);
        if ((dVerify && !String(dVerify.value || '').trim()) || (qVerify && !String(qVerify.value || '').trim())) {
          console.log('[RECON Bridge v1.3] Modal cleared after fill; refilling item', idx + 1);
          fillModalFields();
          await sleep(250);
        }

        const dFinal = document.querySelector(SELECTORS.descInput);
        const qFinal = document.querySelector(SELECTORS.qtyInput);
        const pFinal = document.querySelector(SELECTORS.priceInput);
        const uFinal = document.querySelector(SELECTORS.unitSelect);
        console.log('[RECON Bridge v1.3] Ready to save item', idx + 1, {
          desc: dFinal && dFinal.value,
          qty: qFinal && qFinal.value,
          price: pFinal && pFinal.value,
          unit: uFinal && uFinal.value
        });

        if (!dFinal || !String(dFinal.value || '').trim()) {
          throw new Error(`Modal Descripción stayed empty for item ${idx + 1} (wiped by page script).`);
        }

        // 4. Advance index BEFORE clicking Guardar so full-page postback reloads resume at next item
        idx += 1;
        state.currentItemIndex = idx;
        state.inFlightItem = null;
        state.itemAttempts = {};
        state.lastError = null;
        await saveState(state);

        const saveBtn = await waitForCondition(() => {
          if (isAspNetBusy()) return null;
          const b = document.querySelector(SELECTORS.saveItemBtn);
          return (isVisible(b) && !b.disabled) ? b : null;
        }, 8000);
        saveBtn.click();

        // 5. Wait for modal to close AND ASP.NET AJAX postback to finish, then settle
        await waitForCondition(() => {
          if (isUnloading) return false;
          if (isAspNetBusy()) return false;
          return !isVisible(document.querySelector(SELECTORS.descInput));
        }, 15000, 150);

        await waitForPageIdle(10000);
        await sleep(delayMs);
      }

      // All items in this batch (<= 60) are added — apply Referencias
      await waitForPageIdle(8000);
      await applyReferenciasIfNeeded(state, delayMs);

      // Check whether more batches (>60 lines total) remain
      if (batchIdx + 1 < state.totalBatches) {
        state.currentBatchIndex = batchIdx + 1;
        state.currentItemIndex = 0;
        state.inFlightItem = null;
        state.itemAttempts = {};
        state.headerApplied = false;
        state.refsApplied = false;
        state.status = 'paused_between_guias';
        await saveState(state);
        showPausedBetweenGuiasHud(state);
      } else {
        state.status = 'completed';
        state.inFlightItem = null;
        state.itemAttempts = {};
        await saveState(state);
        const summaryMsg = `Populated ${totalInBatch} line(s) for Guía ${batchIdx + 1} of ${state.totalBatches}. Review totals, emit manually to S.I.I., and save the Guía No in RECON ERP.`;
        renderHud({
          title: 'RECON Bridge v1.3 — Completed!',
          subtitle: summaryMsg,
          progressPct: 100,
          badgeColor: '#198754',
          warnings: state.warnings,
          buttons: [
            { label: 'Done (Close)', bg: '#198754', onClick: removeHud }
          ]
        });
      }
    } catch (err) {
      console.warn('[RECON Bridge] Error:', err);
      if (!abortRequested) {
        state.status = 'error';
        state.lastError = err.message;
        state.inFlightItem = null;
        await saveState(state).catch(() => {});

        renderHud({
          title: 'RECON Bridge v1.3 — Paused / Error',
          subtitle: `Stopped at item ${(state.currentItemIndex || 0) + 1}: ${err.message}`,
          badgeColor: '#dc3545',
          warnings: state.warnings,
          buttons: [
            {
              label: 'Retry',
              bg: '#0d6efd',
              onClick: async () => {
                const retryIdx = state.currentItemIndex || 0;
                state.itemAttempts = state.itemAttempts || {};
                delete state.itemAttempts[retryIdx];
                state.inFlightItem = null;
                state.lastError = null;
                state.status = 'in_progress';
                await saveState(state);
                isRunningInThisFrame = false;
                runBatchFill();
              }
            },
            { label: 'Clear Queue', bg: '#6c757d', onClick: () => chrome.runtime.sendMessage({ action: 'CLEAR_QUEUE' }, removeHud) }
          ]
        });
      }
    } finally {
      isRunningInThisFrame = false;
    }
  }

  function showPausedBetweenGuiasHud(state) {
    const nextBatchNum = (state.currentBatchIndex || 0) + 1;
    const nextBatch = state.payload.batches[state.currentBatchIndex];
    const rangeTxt = nextBatch && nextBatch.itemRange ? `Lines ${nextBatch.itemRange}` : `${nextBatch ? nextBatch.items.length : 0} lines`;

    renderHud({
      title: `Paused — 60-Line Limit Reached`,
      subtitle: `Guía ${nextBatchNum - 1} of ${state.totalBatches} is populated (60 lines). Review & emit it in InputSoft, save its Guía No in RECON ERP, open a NEW blank Guía in InputSoft, then click Resume:`,
      progressPct: Math.round(((nextBatchNum - 1) / state.totalBatches) * 100),
      badgeColor: '#d97706',
      warnings: state.warnings,
      buttons: [
        {
          label: `Resume Guía ${nextBatchNum}/${state.totalBatches} (${rangeTxt})`,
          bg: '#0d6efd',
          onClick: () => {
            chrome.runtime.sendMessage({ action: 'RESUME_NEXT_GUIA' });
          }
        },
        {
          label: 'Cancel Remaining',
          bg: '#6c757d',
          onClick: () => {
            chrome.runtime.sendMessage({ action: 'CLEAR_QUEUE' }, removeHud);
          }
        }
      ]
    });
  }

  // Listen for direct trigger from background.js / popup.js
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message && message.action === 'TRIGGER_INPUTDTE_FILL') {
      if (isDocumentoDetalleFrame()) {
        runBatchFill();
        sendResponse({ ok: true, frame: 'DocumentoDetalle' });
      }
      return false;
    }
    return false;
  });

  // Auto-resume on iframe load / ASP.NET WebForms postback reload
  if (isDocumentoDetalleFrame()) {
    runBatchFill();
  }
})();
