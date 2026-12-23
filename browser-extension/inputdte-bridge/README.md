# RECON ERP — InputDTE Guía Bridge Extension (Manifest V3)

Bridges RECON ERP's **Create Guía de Despacho** module to **InputSoft / InputDTE** (`https://apps.inputsoft.cl/...`) using your active authenticated InputSoft browser session.

## Features
- **One-click transfer** from RECON ERP (`Enviar a InputDTE`) into InputSoft's `DocumentoDetalle` iframe.
- **60-line SII batching & Pause/Resume**: Automatically populates up to **60 items** per Guía and pauses so you can emit that Guía, record its **Guía No**, open a new blank Guía in InputSoft, and click **Resume Next Guía**.
- **ASP.NET WebForms postback resilient**: Tracks line progress in `chrome.storage.local` across both AJAX modal closes and page reloads.
- **Human review preserved**: Never clicks `Enviar Documento a S.I.I.` or `Guardar Documento`.

## Installation (Chrome / Microsoft Edge)
1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this folder: `browser-extension/inputdte-bridge`.
4. Pin **RECON InputDTE Bridge** to the browser toolbar and reload your RECON ERP tab.
