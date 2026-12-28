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
      const res = await chrome.storage.sync.get({ stepDelayMs: 650 });
      return Math.max(300, parseInt(res.stepDelayMs, 10) || 650);
    } catch (e) {
      return 650;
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

      // Reconcile if a full-page reload happened right after clicking Save on the previous item
      if (state.inFlightItem && typeof state.inFlightItem.index === 'number') {
        const currentRows = getDetailRowCount();
        if (currentRows !== null && state.inFlightItem.rowCountBefore !== null) {
          if (currentRows > state.inFlightItem.rowCountBefore) {
            idx = state.inFlightItem.index + 1;
            state.currentItemIndex = idx;
          } else {
            idx = state.inFlightItem.index;
            state.currentItemIndex = idx;
          }
        }
        state.inFlightItem = null;
        await saveState(state);
      }

      const startingRowCount = getDetailRowCount();

      while (idx < totalInBatch) {
        if (abortRequested) throw new Error('Paused/Cancelled by user');

        const item = batch.items[idx];
        const expectedDesc = String(item.descripcion || '').trim().slice(0, MAX_DESC_LENGTH);
        const pct = Math.round((idx / totalInBatch) * 100);

        let saved = false;
        let lastErrMsg = '';

        for (let attempt = 1; attempt <= MAX_ITEM_RETRIES + 1 && !saved; attempt++) {
          if (abortRequested) throw new Error('Paused/Cancelled by user');

          renderHud({
            title: `RECON Bridge — Guía ${batchIdx + 1} of ${state.totalBatches}`,
            subtitle: `Adding item ${idx + 1} of ${totalInBatch}${attempt > 1 ? ` (retry ${attempt - 1}/${MAX_ITEM_RETRIES})` : ''}: ${expectedDesc.slice(0, 42)}...`,
            progressPct: pct,
            badgeColor: attempt > 1 ? '#d97706' : '#0d6efd',
            warnings: state.warnings,
            buttons: [
              {
                label: 'Abort',
                bg: '#dc3545',
                onClick: async () => {
                  abortRequested = true;
                  state.status = 'cancelled';
                  state.inFlightItem = null;
                  await saveState(state);
                  removeHud();
                }
              }
            ]
          });

          // Wait for any in-flight ASP.NET async postback to settle before touching the UI
          await waitForPageIdle(15000);
          const rowCountBefore = getDetailRowCount();

          // 1. Click "+ Nueva Linea de Detalle" if modal isn't already open
          const descCheck = document.querySelector(SELECTORS.descInput);
          if (!isVisible(descCheck)) {
            const triggerBtn = await waitForCondition(() => {
              if (isAspNetBusy()) return null;
              const b = document.querySelector(SELECTORS.openModalBtn);
              return (isVisible(b) && !b.disabled) ? b : null;
            }, 12000);
            triggerBtn.click();
          }

          // 2. Wait for Detalle Item modal input to become visible and settle
          const descEl = await waitForCondition(() => {
            if (isAspNetBusy()) return null;
            const el = document.querySelector(SELECTORS.descInput);
            return isVisible(el) ? el : null;
          }, 12000);
          await sleep(180);

          // 3. Populate modal inputs (enforcing 70-char Description limit)
          setInputValue(descEl, expectedDesc);

          const lineIdEl = document.querySelector(SELECTORS.lineIdInput);
          if (lineIdEl) {
            const numericId = String(item.idInternoLinea || (idx + 1)).replace(/\D+/g, '') || String(idx + 1);
            setInputValue(lineIdEl, numericId);
          }

          const priceEl = document.querySelector(SELECTORS.priceInput);
          if (priceEl) setInputValue(priceEl, item.precio != null ? String(item.precio) : '0');

          const qtyEl = document.querySelector(SELECTORS.qtyInput);
          if (qtyEl) setInputValue(qtyEl, item.cantidad != null ? String(item.cantidad) : '1');

          const unitEl = document.querySelector(SELECTORS.unitSelect);
          if (unitEl) {
            const ok = setSelectValue(unitEl, item.unidad || '1', item.unidadLabel || 'UNIDAD');
            if (!ok) {
              state.warnings = state.warnings || [];
              const warnMsg = `Line ${idx + 1}: Unit "${item.unidadLabel || item.unidad}" defaulted`;
              if (!state.warnings.includes(warnMsg)) state.warnings.push(warnMsg);
            }
          }

          const obsEl = document.querySelector(SELECTORS.obsTextarea);
          if (obsEl) setInputValue(obsEl, item.observacion || '');

          // Re-verify description wasn't cleared by a late modal-open handler
          await sleep(150);
          const descNow = document.querySelector(SELECTORS.descInput);
          if (descNow && String(descNow.value || '').trim() !== expectedDesc) {
            setInputValue(descNow, expectedDesc);
            await sleep(100);
          }

          // 4. Record in-flight item (DO NOT advance currentItemIndex until save is verified!)
          state.inFlightItem = { index: idx, rowCountBefore, startedAt: Date.now() };
          await saveState(state);

          const saveBtn = await waitForCondition(() => {
            if (isAspNetBusy()) return null;
            const b = document.querySelector(SELECTORS.saveItemBtn);
            return (isVisible(b) && !b.disabled) ? b : null;
          }, 8000);
          saveBtn.click();

          // 5. Wait for modal to close, page idle, AND table row count to increment
          try {
            await waitForCondition(() => {
              if (isAspNetBusy()) return false;
              const modalOpen = isVisible(document.querySelector(SELECTORS.descInput));
              if (modalOpen) return false;
              const afterCount = getDetailRowCount();
              if (rowCountBefore !== null && afterCount !== null) {
                return afterCount > rowCountBefore;
              }
              // Fallback only if Detalle table could not be detected in DOM
              return true;
            }, 15000, 150);

            saved = true;
            state.inFlightItem = null;
            idx += 1;
            state.currentItemIndex = idx;
            await saveState(state);
            await sleep(delayMs);
          } catch (waitErr) {
            await waitForPageIdle(5000);
            const afterCount = getDetailRowCount();
            if (rowCountBefore !== null && afterCount !== null && afterCount > rowCountBefore) {
              // Row actually landed right at the boundary — treat as saved, do not retry!
              saved = true;
              state.inFlightItem = null;
              idx += 1;
              state.currentItemIndex = idx;
              await saveState(state);
              await sleep(delayMs);
            } else {
              const uiErr = findVisibleErrorText();
              lastErrMsg = uiErr || waitErr.message || 'Row was not added to Detalle table';
              state.inFlightItem = null;
              await saveState(state);
              if (attempt <= MAX_ITEM_RETRIES) {
                await sleep(Math.max(delayMs, 800));
              }
            }
          }
        }

        if (!saved) {
          throw new Error(`Item ${idx + 1} failed to save after ${MAX_ITEM_RETRIES + 1} attempt(s): ${lastErrMsg}`);
        }
      }

      // All items in this batch (<= 60) are added — apply Referencias
      await waitForPageIdle(8000);
      await applyReferenciasIfNeeded(state, delayMs);

      const finalRowCount = getDetailRowCount();
      const addedCount = (startingRowCount !== null && finalRowCount !== null)
        ? (finalRowCount - startingRowCount)
        : null;

      // Check whether more batches (>60 lines total) remain
      if (batchIdx + 1 < state.totalBatches) {
        state.currentBatchIndex = batchIdx + 1;
        state.currentItemIndex = 0;
        state.inFlightItem = null;
        state.headerApplied = false;
        state.refsApplied = false;
        state.status = 'paused_between_guias';
        await saveState(state);
        showPausedBetweenGuiasHud(state);
      } else {
        state.status = 'completed';
        state.inFlightItem = null;
        await saveState(state);
        const countMismatch = (finalRowCount !== null && finalRowCount < totalInBatch);
        const summaryMsg = finalRowCount !== null
          ? `Verified ${finalRowCount} row(s) in table (sent ${totalInBatch}${addedCount !== null ? `, +${addedCount} this run` : ''}) for Guía ${batchIdx + 1} of ${state.totalBatches}. Review totals, emit manually to S.I.I., and save the Guía No in RECON ERP.`
          : `Populated ${totalInBatch} line(s) for Guía ${batchIdx + 1} of ${state.totalBatches}. Review totals, emit manually to S.I.I., and save the Guía No in RECON ERP.`;
        renderHud({
          title: countMismatch ? 'RECON Bridge — Check Row Count!' : 'RECON Bridge — Completed!',
          subtitle: summaryMsg,
          progressPct: 100,
          badgeColor: countMismatch ? '#d97706' : '#198754',
          warnings: state.warnings,
          buttons: [
            { label: 'Done (Close)', bg: countMismatch ? '#d97706' : '#198754', onClick: removeHud }
          ]
        });
      }
    } catch (err) {
      if (!abortRequested) {
        renderHud({
          title: 'RECON Bridge — Paused / Error',
          subtitle: `Stopped at item ${(state.currentItemIndex || 0) + 1}: ${err.message}`,
          badgeColor: '#dc3545',
          warnings: state.warnings,
          buttons: [
            { label: 'Retry', bg: '#0d6efd', onClick: () => { isRunningInThisFrame = false; runBatchFill(); } },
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
