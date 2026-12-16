// Provide minimal document.baseURI during Worker module evaluation so pdfkit.browser.js
// can construct its in-memory ICC_PROFILE_PATH URL without touching Node's url/fs modules.
if (typeof globalThis.document === 'undefined') {
  globalThis.document = { baseURI: 'https://worker.local/' };
  globalThis.__PDFKIT_TEMP_DOCUMENT__ = true;
}
