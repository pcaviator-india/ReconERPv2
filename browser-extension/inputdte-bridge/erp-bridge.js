// ================================================================
// erp-bridge.js — Content Script running on RECON ERP pages
// Relays Guia Despacho payloads from RECON ERP to background.js
// ================================================================
(function () {
  'use strict';

  const BRIDGE_VERSION = '1.0.0';

  function announceReady() {
    try {
      document.documentElement.dataset.reconInputdteBridge = BRIDGE_VERSION;
      window.postMessage(
        { type: 'RECON_GUIA_BRIDGE_READY', version: BRIDGE_VERSION },
        window.location.origin
      );
    } catch (e) {
      // Ignore cross-origin edge cases
    }
  }

  announceReady();

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) {
      return;
    }

    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'RECON_GUIA_BRIDGE_PING') {
      document.documentElement.dataset.reconInputdteBridge = BRIDGE_VERSION;
      window.postMessage(
        { type: 'RECON_GUIA_BRIDGE_PONG', version: BRIDGE_VERSION },
        window.location.origin
      );
      return;
    }

    if (msg.type === 'RECON_SEND_GUIA_TO_INPUTDTE') {
      const requestId = msg.requestId || ('req-' + Date.now());
      const payload = msg.payload;

      if (!payload || !Array.isArray(payload.batches) || payload.batches.length === 0) {
        window.postMessage(
          { type: 'RECON_GUIA_ACK', requestId, ok: false, error: 'Invalid or empty batches payload' },
          window.location.origin
        );
        return;
      }

      chrome.runtime.sendMessage(
        { action: 'QUEUE_GUIA_PAYLOAD', requestId, payload },
        (response) => {
          const lastErr = chrome.runtime.lastError;
          if (lastErr) {
            window.postMessage(
              { type: 'RECON_GUIA_ACK', requestId, ok: false, error: lastErr.message },
              window.location.origin
            );
            return;
          }
          window.postMessage(
            {
              type: 'RECON_GUIA_ACK',
              requestId,
              ok: !!(response && response.ok),
              error: response && response.error ? response.error : null
            },
            window.location.origin
          );
        }
      );
    }
  });
})();
