# Create Guía de Despacho Module & InputDTE Bridge — Implementation Plan

## 1. Overview & Business Context

RECON ERP cannot directly emit official Chilean SII electronic *Guías de Despacho* (DTE 52), because tax document signing and SII submission are handled externally in **InputSoft / InputDTE** (`(77634636-5) RECON DRILLING CHILE SPA`).

This plan introduces:
1. **A new RECON ERP module (`GuiaDespacho`)** where users build a Guía de Despacho item list by:
   - **Primary source:** Selecting items from existing **Requisitions (`REQ`)** (with remaining/requested quantities and REQ reference tracking).
   - **Secondary source:** Selecting items directly from the **Product Catalog (`products`)**.
   - **Header & Reference metadata:** Receiver RUT (`RUT Receptor`), transfer type (`Tipo de Traslado`), and document references (`Tipo`, `Documento`, `Fecha`, `Glosa`).
   - **Automatic 60-line batching:** Enforces the SII/InputSoft limit of **60 lines max per Guía de Despacho**, automatically splitting lists >60 items into sequential batches (Guía 1: 1–60, Guía 2: 61–120, etc.).
   - **Guía No (Folio) Persistence:** After creating each Guía in InputSoft, the user records the returned **Guía No** in RECON ERP for future reference, search, and auditability.
2. **A lightweight Manifest V3 Chrome/Edge Browser Extension (`inputdte-bridge`)** that bridges RECON ERP and the user's already-authenticated InputSoft/InputDTE session:
   - `erp-bridge.js` listens for a `window.postMessage` event from RECON ERP when the user clicks **"Enviar a InputDTE"**.
   - `background.js` saves the payload (including batch state) in `chrome.storage.local` and opens or focuses the InputSoft/InputDTE tab.
   - `inputdte-filler.js` populates the form inputs, dispatches synthetic `input`/`change`/`blur` events, and automates the line-item modal loop (**`+ Nueva Linea de Detalle`** -> fill **`Detalle Item`** -> **`Guardar`**) for up to **60 items**, then **pauses** until the user finishes emitting that Guía, opens a new Guía in InputSoft, and clicks **"Resume Next Guía"** for the next batch.

---

## 2. Current Codebase Analysis (Verified)

| Layer | Existing Files | Relevance to This Feature |
|-------|----------------|-------------------------|
| Frontend Shell | `frontend/index.html` | Sidebar navigation, `loadModule(name)` loader, `applyRolePermissions()`, script includes |
| API Client | `frontend/api.js` | `RECON_API` REST wrapper (`getRequisitions`, `getRequisition`, `getProducts`, `getSites`, etc.) |
| Translations | `frontend/js/i18n.js` | `en` / `es` translation dictionary (`updateUI()`) |
| Service Worker | `frontend/sw.js` | Network-first caching for `.html` and `.js` assets |
| Similar Modules | `frontend/modules/SiteTransfer.html`, `frontend/js/SiteTransferJS.js`, `frontend/modules/CreatePO.html`, `frontend/js/CreatePOJS.js` | Reference UI/JS patterns for search-and-cart workflows and `despatch_no` (SII Guía number) |
| Backend App | `api/src/index.js` | Express route mounting (`/api/v1/*`), compatible with both Node local dev and Cloudflare Workers |
| Requisitions API | `api/src/routes/requisitions.js` | `GET /api/v1/requisitions` (headers) & `GET /api/v1/requisitions/:id` (items; currently omits `p.cost`, `p.pn`, `p.description_es`) |
| Products API | `api/src/routes/products.js` | `GET /api/v1/products` supports `search`, `category`, `brand`, `supplier`, `geo`, `page`, `limit` and returns `p.*` (`cost`, `unit`, `geo`, `pn`, `description`, `description_es`) |
| Reference API | `api/src/routes/reference.js` | `GET /api/v1/reference/sites` and `/validation` |
| Permissions | `api/src/utils/permissions-seed.js` | `MODULE_DEFINITIONS` & `ROLE_PERMISSIONS_DEFAULTS` for role-based module access |
| Database Schema | `api/schema.sql` | SQLite/D1 schema (`requisitions`, `requisition_items`, `products`, `sites`, `suppliers`, `site_transfers`) |

---

## 3. InputSoft / InputDTE UI Mapping (From Reference Screenshots)

### 3.1 Verified InputSoft Architecture (Captured from Live DOM)
- **Outer Shell URL:** `https://apps.inputsoft.cl/AppWeb/Appdtebo/w_master-pages` (ASP.NET WebForms master shell with `#dp_empresa` / `#bt_cargar_msg`).
- **Inner Iframe URL:** `https://apps.inputsoft.cl/AppWeb/Appdtebo/d_dte/DocumentoDetalle` (all Guía de Despacho header, line-item, reference, and transport/Guía modal controls live inside this same-origin `<iframe>`).
- **Framework & Controls:** ASP.NET WebForms (`__VIEWSTATE`, `__doPostBack`, `<input type="submit">` buttons) + Bootstrap + **Select2** (`select2-hidden-accessible`) on some dropdowns.
  - Because `Detalle Item` save (`#btnEditaDetalle`) is `type="submit"`, it may trigger either an AJAX partial postback or a full iframe reload. Therefore `inputdte-filler.js` persists `currentItemIndex` in `chrome.storage.local` so it resumes seamlessly across both AJAX modal closes and iframe reloads!

### 3.2 `DocumentoDetalle` Header, Referencias & `Editar Guia` Modal (Exact IDs)
- **Document Header (top of `DocumentoDetalle`):**
  - Document Type: `#dp_tipo_documento` (`"52"` = `52: Guía de Despacho Electrónica`)
  - Client / Receptor: `#dp_clientes` (`value` = RUT e.g. `"77634636-5"` for RECON DRILLING CHILE SPA, `"76028345-2"` Kinross, etc.; note `disabled-dropdown` when editing an existing `Orden`)
  - Dates & Payment: `#txt_fecha_emision`, `#txt_fecha_vencimiento`, `#dp_forma_pago` (`"8506"` Contado, `"8507"` Credito, `"8508"` Gratis), `#tb_observaciones`
- **Line Item Trigger:** `#botonNuevoDocumento2` (`+ Nueva Linea de Detalle`)
- **Referencias Block:**
  - `Tipo`: `#ddlTipoReferencia` (`"0"` Seleccione, `"52"` Guia de Despacho Electrónica, `"801"` Orden de Compra, `"802"` Nota de Pedido, `"14"` OC, etc.)
  - `Documento`: `#txt_doc_ref`
  - `Fecha`: `#txt_fecha_ref` (`type="date"`, `YYYY-MM-DD`)
  - `Glosa`: `#txt_glosa_ref`
  - Save Reference button: `#button_btn_guardar_referencia` (`+ Add Tipo Referencia` is `#botonNuevaREF`)
- **`Editar Guia` Modal (triggered via `#btn_editar_guia`, saved via `#btn_modal_save_guia`):**
  - `Tipo de Traslado` radio group (`name="Radio_referencia"`):
    - `#Radio_referencia_0` (`"1"` Operacion constituye venta) ... `#Radio_referencia_4` (`"5"` Traslados internos) ... `#Radio_referencia_8` (`"9"` Venta para exportacion)
  - Transport & Route (optional/when applicable): `#txt_transportista`, `#txt_rut_transportista`, `#txt_nombre_conductor`, `#txt_rut_conductor`, `#txt_patente_vehiculo`, `#txt_dirorigen`, `#txt_comorigen`, `#txt_ciuorigen`, `#txt_dirdestino`, `#txt_comdestino`, `#txt_ciudestino`, `#txt_fchesalida`, `#txt_horasalida`, `#txt_fchllegada`, `#txt_motivo_sin_precio`
- **Human-Only Actions (NEVER clicked by extension):** `#btn_grabar_documento`, `#btn_grabar_documento_2`, `#btn_borrador_det`, `#btn_enviosii_dte` (`Enviar Documento a S.I.I.`).

### 3.3 `Detalle Item` Modal (Exact IDs & Constraints)
Triggered by clicking `#botonNuevoDocumento2`. Verified fields and buttons:

| InputSoft Field | Verified Selector & Type | RECON ERP Source Mapping |
|-----------------|--------------------------|--------------------------|
| `Descripcion` | `#txt_nombre_producto` (`input[type="text"]`, placeholder `"Ingrese Nombre"`) | `product.description_es \|\| product.description \|\| product.name` (capped at 80 chars for SII `NmbItem`; overflow appended to `Observacion`) |
| `Id Interno Linea` | `#txt_id_interno_linea` (**`input[type="number"]`**, placeholder `"Ingrese Linea"`) | **Numeric only!** Maps to numeric ID/digits of GEO or line index (e.g., `412` or `lineNo`); full alphanumeric `GEO` + `P/N` placed in `Observacion` |
| `Precio` | `#txt_precio_producto` (`input[type="text"]`, placeholder `"Ingrese Precio"`) | `product.cost` (editable in ERP cart; numeric) |
| `Cantidad` | `#txt_cantidad_producto` (`input[type="text"]`, placeholder `"Ingrese Cantidad"`) | User-selected quantity (defaults to remaining REQ qty or `1` from catalog) |
| `Unidad` | `#ddlUnidad` (`select.form-select`) | Exact numeric values: `""` (Seleccione), `"1"` (`UNIDAD`), `"2"` (`BULTO`), `"3"` (`CAJA`), `"6"` (`CM`), `"7"` (`KG`), `"12"` (`LITRO`), `"13"` (`METRO`), `"15"` (`PACK`), `"16"` (`PIEZA`), `"19"` (`TONELADA`), `"20"` (`BOLSA`), `"23"` (`JUEGO`), `"24"` (`SET`), `"27"` (`MM`), `"32"` (`M3`), `"33"` (`GALON`), `"34"` (`PAR`), `"37"` (`ROLLO`), `"42"` (`BIDON`), `"43"` (`TAMBOR`), `"44"` (`SACO`), etc. |
| `Impuesto Adicional` | `#dp_impuesto1`, `#txt_tasa1` | Optional (default empty) |
| `Observacion` | `#txt_observacion_producto` (`textarea`, placeholder `"Ingrese Observacion"`) | Full `GEO`, `P/N`, `REQ-#` origin, line notes + description overflow |
| `Impuesto Adicional II` | `#dp_impuesto2`, `#txt_tasa2` | Optional (default empty) |
| Save / Close Buttons | `#btnEditaDetalle` (`input[type="submit"]`, `"Guardar"`), `button.inps-btn-cancelar` (`"Cancelar"`), `#btn_modal_tabla_productos` | Filler populates fields and clicks `#btnEditaDetalle` |

*(Note: `Indicador de exencion` had no visible form input in the captured DOM; likely a section label or conditional/admin-controlled field. Phase 0 DOM capture is now **complete** for `DocumentoDetalle`.)*

---

## 4. End-to-End Architecture & Data Flow

```mermaid
sequenceDiagram
    actor User
    participant ERP as RECON ERP (GuiaDespacho Module)
    participant Bridge as erp-bridge.js (Content Script)
    participant BG as background.js (MV3 Service Worker)
    participant Store as chrome.storage.local
    participant Filler as inputdte-filler.js (Content Script)
    participant InputSoft as InputSoft / InputDTE Tab

    User->>ERP: Select items from REQ (primary) & Products (secondary)
    User->>ERP: Set Receiver RUT, Tipo de Traslado, Referencias
    User->>ERP: Click "Enviar a InputDTE" (auto-chunked into batches of <= 60 lines)
    ERP->>ERP: Persist batch log(s) in ERP DB (status="pending_folio")
    ERP->>Bridge: window.postMessage({ type: "RECON_SEND_GUIA_TO_INPUTDTE", payload })
    Bridge->>BG: chrome.runtime.sendMessage({ action: "QUEUE_GUIA", payload })
    BG->>Store: Save batches + currentBatchIndex=0 + status="pending"
    BG-->>Bridge: ACK (queued)
    Bridge-->>ERP: window.postMessage({ type: "RECON_GUIA_ACK", ok: true })
    BG->>InputSoft: Focus existing InputSoft tab OR open configured URL
    BG->>Filler: chrome.tabs.sendMessage({ action: "START_FILL" })

    loop For each Batch (max 60 items per Guía)
        Filler->>Store: Claim currentBatchIndex & set status="in_progress"
        opt On Header Form (if applicable)
            Filler->>InputSoft: Fill RUT Receptor & Tipo de Traslado
        end
        loop For each line item in batch (up to 60 lines)
            Filler->>InputSoft: Click "+ Nueva Linea de Detalle"
            Filler->>InputSoft: Wait for "Detalle Item" modal
            Filler->>InputSoft: Fill Descripcion, Id Interno Linea, Precio, Cantidad, Unidad, Observacion
            Filler->>InputSoft: Dispatch input/change/blur events
            Filler->>InputSoft: Click "Guardar" & wait for modal close
        end
        opt If payload.referencias.length > 0
            Filler->>InputSoft: Fill Tipo, Documento, Fecha, Glosa & save reference
        end
        alt More batches remaining (total items > 60)
            Filler->>Store: Set status="paused_between_guias", increment currentBatchIndex
            Filler->>User: Show Paused HUD ("60 items filled. Emit Guía, open new Guía, click Resume")
            User->>InputSoft: Review & emit current Guía -> receives Guía No from InputSoft
            User->>ERP: Save Guía No (Folio) for Batch k
            User->>InputSoft: Open new blank Guía de Despacho in InputSoft
            User->>Filler: Click "Resume Next Guía" (in InputSoft HUD or Extension Popup)
        else Final batch completed
            Filler->>Store: Set status="completed"
            User->>InputSoft: Review & emit final Guía -> receives Guía No from InputSoft
            User->>ERP: Save Guía No (Folio) in RECON ERP for future reference
        end
    end
```

---

## 5. ERP <-> Extension Message & Payload Contract

### 5.1 Readiness Handshake
- On page load, `erp-bridge.js` sets `document.documentElement.dataset.reconInputdteBridge = "1.0.0"` and dispatches `window.postMessage({ type: "RECON_GUIA_BRIDGE_READY", version: "1.0.0" }, window.location.origin)`.
- `GuiaDespachoJS.js` also supports a ping (`RECON_GUIA_BRIDGE_PING` -> `RECON_GUIA_BRIDGE_PONG`) so the UI accurately displays extension connection status (`Connected` vs `Not Installed`).

### 5.2 Dispatch Payload (`RECON_SEND_GUIA_TO_INPUTDTE`)
Items are automatically split into batches of at most **60 lines** (`MAX_LINES_PER_GUIA = 60`). Each batch corresponds to one InputSoft Guía de Despacho document and one ERP log record (`erpBatchLogId`).

```json
{
  "type": "RECON_SEND_GUIA_TO_INPUTDTE",
  "version": 1,
  "requestId": "uuid-v4",
  "createdAt": "2026-12-17T12:00:00.000Z",
  "payload": {
    "dispatchGroupId": "uuid-v4",
    "maxLinesPerGuia": 60,
    "totalItems": 125,
    "totalBatches": 3,
    "targetUrl": "https://<inputsoft-domain>/<guia-path>",
    "header": {
      "rutReceptor": "77634636-5",
      "razonSocialReceptor": "RECON DRILLING CHILE SPA",
      "tipoTraslado": "5",
      "tipoTrasladoLabel": "Traslados internos",
      "giro": "",
      "direccion": "",
      "comuna": "",
      "ciudad": ""
    },
    "referencias": [
      {
        "tipo": "802",
        "documento": "REQ-1392",
        "fecha": "2026-12-17",
        "glosa": "Requerimiento Faena KMC"
      }
    ],
    "batches": [
      {
        "batchIndex": 1,
        "totalBatches": 3,
        "erpBatchLogId": 101,
        "itemRange": "1-60",
        "items": [
          {
            "lineNo": 1,
            "sourceType": "requisition",
            "sourceRef": "REQ-1392",
            "productId": 412,
            "geo": "GEO-00412",
            "pn": "PN-9981",
            "descripcion": "BROCA DIAMANTADA HQ",
            "idInternoLinea": "GEO-00412",
            "precio": 125000,
            "cantidad": 2,
            "unidad": "UN",
            "observacion": "P/N: PN-9981 | Ref: REQ-1392",
            "indicadorExencion": false
          }
        ]
      }
    ]
  }
}
```

---

## 6. RECON ERP Module Design (`GuiaDespacho`)

### 6.1 Files to Create / Modify in ERP

| Area | File | Purpose |
|------|------|---------|
| Module HTML | `frontend/modules/GuiaDespacho.html` | UI for header/receptor, dual item picker (REQ + Products), editable Guía cart, extension status & actions |
| Module JS | `frontend/js/GuiaDespachoJS.js` | `window.initGuiaDespachoModule` + `window.GuiaDespachoModule` state, REQ/product loading, validation, `postMessage` bridge |
| App Shell | `frontend/index.html` | Add sidebar link `#nav-GuiaDespacho` (under Inventory), add `loadModule("GuiaDespacho")` init branch, update `applyRolePermissions()`, include `js/GuiaDespachoJS.js` |
| API Client | `frontend/api.js` | Add helper methods for requisition item lookup and optional Guía draft/log endpoints |
| Translations | `frontend/js/i18n.js` | Add `en` and `es` keys for all labels, statuses, and extension prompts |
| Backend Route | `api/src/routes/guia-despacho.js` | New route mounted at `/api/v1/guia-despacho` |
| API Entry | `api/src/index.js` | Mount `app.use('/api/v1/guia-despacho', guiaDespachoRoutes)` |
| Requisitions API | `api/src/routes/requisitions.js` | Ensure item queries include `p.cost`, `p.pn`, `p.description_es`, `p.unit`, and site info (or expose via `/api/v1/guia-despacho/requisitions`) |
| Schema | `api/schema.sql` | Add required `guia_despacho_logs` & `guia_despacho_items` tables to persist batches and save InputSoft Guía Nos (Folios) |
| Permissions | `api/src/utils/permissions-seed.js` | Register `guia_despacho` in `MODULE_DEFINITIONS` and `ROLE_PERMISSIONS_DEFAULTS` |

### 6.2 ERP UI Layout (`GuiaDespacho.html`)

1. **Top Bar & Navigation Tabs (`Create Guía` | `Guía History & Folios`)**
   - Title: *Create Guía de Despacho* (`m_guia_despacho`).
   - Live status pill: **Extension Connected** (green) or **Extension Not Detected** (amber, with expandable 3-step install instructions & "Copy JSON Payload" fallback).
   - Badge showing any Guías awaiting a **Guía No (Folio)** from InputSoft.

2. **Card 1 — Receptor, Transfer Type & Reference**
   - **Quick Preset Buttons:**
     - *Internal Transfer (RECON 77634636-5)* -> pre-fills RECON RUT, Razón Social, and `Tipo de Traslado = 5 (Traslados internos)`, with destination site selector populating address/reference glosa.
     - *External / Custom* -> clears receptor fields for manual entry.
   - **Fields:**
     - `RUT Receptor` (with Chilean RUT format + Mod-11 check-digit validation)
     - `Razón Social`
     - `Tipo de Traslado` (SII options 1–9; default `5 - Traslados internos`)
     - `Referencia` (collapsible/inline): `Tipo` (e.g., `801 - Orden de Compra`, `802 - Nota de Pedido / REQ`), `Documento` (auto-suggested from added REQs), `Fecha`, `Glosa`.

3. **Card 2 — Item Selection (Dual Source)**
   - **Tab A (Primary, active by default): Select from Requisitions (`REQ`)**
     - Filter bar: search by `REQ-#`, Site/Faena dropdown, Status filter (`Approved`, `Pending`, `All`), Date range.
     - Left/Top list: matching Requisitions showing `REQ-#`, Site, Date, Status, Requested By, Item count.
     - Right/Bottom detail panel: line items of the selected REQ (`GEO`, `P/N`, `Description`, `Requested Qty`, `Issued/Despatched Qty`, `Remaining Qty`, `Unit`, `Catalog Cost`) with per-row checkboxes, editable qty-to-add, **"Add Selected Items"**, and **"Add All Remaining"**.
   - **Tab B (Secondary): Select from Product Catalog**
     - Live search input (debounced) across `GEO`, `P/N`, `Description (EN/ES)`, plus optional Category filter (`GET /api/v1/products`).
     - Results table with quick-add quantity input and **"+ Add"** button.

4. **Card 3 — Guía Line Items (`Detalle`) with 60-Line Batching**
   - Mirrors Screenshot 2 (`Detalle Item`) so the user sees and can adjust the exact values before sending:
     - `#`, `Source` badge (`REQ-xxxx` or `Catalog`), `Descripcion` (live `0/80` char indicator), `Id Interno Linea` (`GEO`), `Cantidad`, `Unidad` (dropdown aligned with InputSoft units), `Precio`, `Observacion` (editable; pre-filled with `P/N` / `REQ-#` if checked), `Line Total`, Remove button.
   - **60-Line Limit & Batch Preview:**
     - Live counter badge: e.g., `42 / 60 lines (1 Guía)` or `125 lines -> 3 Guías (60 / 60 / 5)`.
     - When >60 items are present, renders clear visual batch dividers (`Guía Batch 1: Lines 1–60`, `Guía Batch 2: Lines 61–120`, `Guía Batch 3: Lines 121–125`) and warns the user that InputSoft will populate 60 lines at a time and pause between Guías.
   - Helper toggles:
     - *"Merge duplicate GEO items"* vs *"Keep separate lines"*
     - *"Include REQ-# & P/N in Observacion"*
     - *"Include Referencia for selected REQ(s)"*
   - Footer totals (Neto / IVA 19% / Total preview) + Primary CTA: **"Enviar a InputDTE"** (creates batch log record(s) in ERP DB and dispatches to extension) + Secondary CTA: **"Copy JSON"** / **"Save Draft"**.
   - Immediately after sending, displays a **"Save Guía No (Folio)"** panel/prompt listing the sent batch(es) so the user can enter the **Guía No** returned by InputSoft as soon as each Guía is created.

5. **Tab 2 — Guía History & Folios (Future Reference)**
   - Searchable & filterable table of all prepared/sent Guías (filter by `Guía No`, `REQ-#`, `GEO`, `Receiver RUT`, `Status`: `Pending Folio` / `Saved`).
   - Columns: `Date`, `Batch (e.g. 1/2)`, `Guía No (Folio)`, `Linked REQ(s)`, `Receiver`, `Tipo de Traslado`, `Lines`, `Created By`, `Actions`.
   - Inline **"Enter / Edit Guía No"** action (saves official InputSoft Guía No + optional emission date & notes).
   - Expandable row / detail modal showing the exact items (`GEO`, `P/N`, `Description`, `Qty`, `Precio`, `Unidad`) sent in that Guía batch, plus **"Resend Batch to InputDTE"** if needed.

### 6.3 Backend Endpoints (`/api/v1/guia-despacho`)
- `GET /api/v1/guia-despacho/requisitions`
  - Returns requisitions (respecting `site_scope` permissions) with search/status/site filters and pre-joined item counts.
- `GET /api/v1/guia-despacho/requisitions/:id/items`
  - Returns requisition items enriched with `products` (`geo`, `pn`, `name`, `description`, `description_es`, `unit`, `cost`) and `issued_qty` / `remaining_qty` so the frontend gets complete InputDTE-ready data in one call.
- `GET /api/v1/guia-despacho/logs`
  - Lists saved Guía records & batches with search (`guia_folio`, `requisition_nos`, `rut_receptor`, `geo`), status filter (`draft` | `pending_folio` | `emitted`), and pagination.
- `GET /api/v1/guia-despacho/logs/:id`
  - Returns a single Guía batch record with all its line items (`guia_despacho_items`).
- `POST /api/v1/guia-despacho/logs`
  - Creates one or more batch records (auto-validating max 60 items per batch; grouped by `dispatch_group_id` when >60 items are split across multiple Guías) and persists line items.
- `PATCH /api/v1/guia-despacho/logs/:id/folio`
  - Saves/updates the official InputSoft **Guía No (`guia_folio`)**, `emitted_at`, `notes`, and transitions status to `emitted` (validating non-empty unique folio per document).

### 6.4 Database Tables (`api/schema.sql`)
- `guia_despacho_logs`: `id`, `dispatch_group_id` (UUID grouping multi-Guía >60-line splits), `batch_index` (1..N), `total_batches`, `requisition_nos` (JSON/text), `rut_receptor`, `razon_social`, `tipo_traslado`, `referencias_json`, `item_count` (<= 60), `guia_folio` (unique nullable text, saved by user after InputSoft emission), `emitted_at`, `status` (`draft` | `pending_folio` | `emitted`), `notes`, `created_by`, `created_at`, `updated_at`.
- `guia_despacho_items`: `id`, `guia_log_id` (FK -> `guia_despacho_logs.id` ON DELETE CASCADE), `line_no` (1..60), `source_type` (`requisition` | `product`), `source_ref` (`REQ-xxxx` or null), `product_id`, `geo`, `pn`, `descripcion`, `cantidad`, `unidad`, `precio`, `observacion`, `created_at`.

---

## 7. Custom Chrome/Edge Extension Design (`browser-extension/inputdte-bridge/`)

### 7.1 Directory Structure
```text
browser-extension/inputdte-bridge/
├── manifest.json         # Manifest V3 config
├── background.js         # Service worker: storage + tab management + message routing
├── erp-bridge.js         # Content script on RECON ERP origin
├── inputdte-filler.js    # Content script on InputSoft/InputDTE origin
├── popup.html            # Quick status, manual "Fill Current Tab" & clear queue controls
├── popup.js
├── options.html          # Configure InputSoft URL & timing/retry preferences
├── options.js
└── icons/                # 16x16, 48x48, 128x128 extension icons
```

### 7.2 Component Responsibilities

1. **`manifest.json` (Manifest V3)**
   - `manifest_version: 3`
   - `permissions`: `["storage", "tabs", "activeTab"]`
   - `host_permissions`: RECON ERP origin(s) (`http://localhost:3000/*`, production ERP URL) + InputSoft origin (`https://apps.inputsoft.cl/*`).
   - `background`: `{ "service_worker": "background.js" }`.
   - `content_scripts`:
     - Entry 1 (`erp-bridge.js`): matches RECON ERP URLs, `run_at: "document_idle"`.
     - Entry 2 (`inputdte-filler.js`): matches `["https://apps.inputsoft.cl/*"]`, **`"all_frames": true`**, `run_at: "document_idle"` (required so the filler executes inside the `DocumentoDetalle` `<iframe>`!).
   - `action`: `default_popup: "popup.html"`.
   - `options_page`: `options.html`.

2. **`erp-bridge.js` (RECON ERP Content Script)**
   - Injects readiness flag/event so ERP knows the extension is installed.
   - Listens to `window.addEventListener("message", ...)`:
     - Rejects messages where `event.source !== window` or `event.origin !== window.location.origin`.
     - Handles `RECON_GUIA_BRIDGE_PING` -> responds with `RECON_GUIA_BRIDGE_PONG`.
     - Handles `RECON_SEND_GUIA_TO_INPUTDTE` -> forwards payload via `chrome.runtime.sendMessage({ action: "QUEUE_GUIA_PAYLOAD", ... })` and posts `RECON_GUIA_ACK` back to ERP with success/error.

3. **`background.js` (Service Worker)**
   - Reads configured InputSoft Guía URL from `chrome.storage.sync` (with default fallback).
   - On `QUEUE_GUIA_PAYLOAD`:
     - Saves `{ requestId, payload, currentBatchIndex: 0, totalBatches: payload.batches.length, status: "pending", createdAt }` to `chrome.storage.local` under `reconPendingGuia`.
     - Updates extension badge text (e.g., `"1/3"` for multi-Guía or `"60"` for item count).
     - Queries open tabs matching the InputSoft host (`chrome.tabs.query`).
     - **If an InputSoft tab is already open** (common workflow when user already opened `Documento General / Orden #5450`): focuses that window & tab and sends `{ action: "TRIGGER_INPUTDTE_FILL", requestId }` to `inputdte-filler.js`.
     - **If no InputSoft tab is open**: opens a new tab to the configured InputSoft URL; `inputdte-filler.js` detects the `pending` payload on load (or via `chrome.tabs.onUpdated` `status === "complete"`).
   - On `RESUME_NEXT_GUIA` (triggered from HUD or Popup after the user emits the current Guía and opens the next blank Guía):
     - Validates `status === "paused_between_guias"` and `currentBatchIndex < totalBatches`.
     - Triggers `inputdte-filler.js` on the active InputSoft tab for `batches[currentBatchIndex]`.

4. **`inputdte-filler.js` (InputSoft Content Script — runs in `DocumentoDetalle` iframe)**
   - **Frame Guard:** Only initializes its filler & HUD inside the frame containing `#botonNuevoDocumento2` / `DocumentoDetalle` (ignores the outer `w_master-pages` shell).
   - **Centralized `SELECTORS` map** using the verified Section 3 IDs (`#botonNuevoDocumento2`, `#txt_nombre_producto`, `#txt_id_interno_linea`, `#txt_precio_producto`, `#txt_cantidad_producto`, `#ddlUnidad`, `#txt_observacion_producto`, `#btnEditaDetalle`, `#ddlTipoReferencia`, `#txt_doc_ref`, `#txt_fecha_ref`, `#txt_glosa_ref`, `#button_btn_guardar_referencia`, `#btn_editar_guia`, `input[name="Radio_referencia"]`, `#btn_modal_save_guia`).
   - **Framework-safe value setters (including Select2 & ASP.NET WebForms):**
     - `setInputValue(el, value)`: invokes native `HTMLInputElement.prototype` / `HTMLTextAreaElement.prototype` value setter and dispatches `input`, `change`, and `blur` events. For `#txt_id_interno_linea` (`type="number"`), extracts digits only (or `lineNo`) so the browser never rejects alphanumeric GEO codes.
     - `setSelectValue(el, target)`: maps ERP units via verified `#ddlUnidad` IDs (`UN`/`EA`/`UNIT` -> `"1"`, `KG` -> `"7"`, `LT`/`L` -> `"12"`, `MT`/`M` -> `"13"`, `CAJA`/`BOX` -> `"3"`, `PIEZA`/`PZ` -> `"16"`, `PAR` -> `"34"`, `ROLLO` -> `"37"`, etc.) and dispatches `change` (plus jQuery Select2 trigger if `.select2-hidden-accessible` is present).
   - **Postback-Resilient 60-Line Batch Execution Flow:**
     - Stores `{ currentBatchIndex, currentItemIndex, status }` in `chrome.storage.local` so progress survives both Bootstrap AJAX modal closes AND full ASP.NET WebForms iframe postbacks after clicking `#btnEditaDetalle`.
     - **Idempotency guard:** Claims `status: "in_progress"` before starting item 0 of the active batch.
     - **Sequential modal loop for each item in `batches[currentBatchIndex]` (max 60):**
       1. Click `#botonNuevoDocumento2` (`+ Nueva Linea de Detalle`).
       2. Wait via `MutationObserver` + timeout for `#txt_nombre_producto` to become visible inside the `Detalle Item` modal.
       3. Populate `#txt_nombre_producto`, `#txt_id_interno_linea` (numeric), `#txt_precio_producto`, `#txt_cantidad_producto`, `#ddlUnidad`, `#txt_observacion_producto`.
       4. Increment `currentItemIndex` in `chrome.storage.local` right before clicking `#btnEditaDetalle` (`Guardar`).
       5. If the iframe stays mounted (AJAX), wait for the modal to hide and loop to the next item; if `#btnEditaDetalle` triggers an ASP.NET postback reload, `inputdte-filler.js` detects `status === "in_progress"` on reload and immediately continues at `currentItemIndex`.
     - **Referencias & `Editar Guia` step (optional):** Once `currentItemIndex === batch.items.length`, fills `#ddlTipoReferencia`, `#txt_doc_ref`, `#txt_fecha_ref`, `#txt_glosa_ref` and clicks `#button_btn_guardar_referencia`; if header/Guía modal fields (`#btn_editar_guia` -> `Radio_referencia` for `Tipo de Traslado`, e.g., `#Radio_referencia_4` = `5: Traslados internos`) are enabled and editable, applies them and clicks `#btn_modal_save_guia`.
     - **Post-Batch Pause vs Completion:**
       - If `currentBatchIndex + 1 < totalBatches`: sets `currentBatchIndex++`, resets `currentItemIndex = 0`, and sets `status: "paused_between_guias"` in `chrome.storage.local`. **Auto-filling stops immediately at line 60.** When the user opens a new blank Guía in InputSoft, `inputdte-filler.js` detects `paused_between_guias` on load and renders the **Resume Next Guía** HUD automatically (never auto-filling without explicit user click).
       - If `currentBatchIndex + 1 === totalBatches`: sets `status: "completed"` and clears the badge.
   - **Floating On-Page HUD:**
     - During filling: *"RECON Bridge (Guía 1 of 3): Filling item 18 of 60..."* with **Pause / Abort** button.
     - When paused after 60 lines (`paused_between_guias`): persistent banner showing *"Guía 1 of 3 populated (60 lines). Review & emit this Guía in InputSoft, save its Guía No in RECON ERP, open a new Guía in InputSoft, then click below:"* + **"Resume Guía 2 of 3 (Lines 61–120)"** button + **"Cancel Remaining"** button.
     - On final completion: summary banner listing any warnings (e.g., unmapped `Unidad` values) and reminding the user to emit manually and **save the Guía No in RECON ERP**.

5. **`popup.html` / `popup.js` & `options.html` / `options.js`**
   - **Popup:** Displays active/pending batch progress (`Guía 1/3`, `60/125 items`, status `pending` / `paused_between_guias` / `completed`), **"Fill Active InputSoft Tab Now"** / **"Resume Next Guía (Batch k of N)"** button (critical when user opens a new InputSoft tab/Orden for the next Guía), and **"Clear Queue"** button.
   - **Options:** Lets IT/warehouse set the exact InputSoft base URL, Guía URL, and inter-step delay (ms) without editing code.

---

## 8. Edge Cases, Security & Safeguards

1. **Active Session / Login Redirect:** If InputSoft redirects to a login screen when opened, `inputdte-filler.js` detects the login page, leaves the payload as `pending`, shows a banner (*"Please log in to InputSoft, navigate to Guía de Despacho, and click Fill Now in the extension popup"*), and does not discard the payload.
2. **SII Character & Number Rules:**
   - `Descripcion` (`NmbItem`) capped at 80 characters; excess text is automatically moved to the start of `Observacion` (`DscItem`) so InputSoft/SII does not reject the line.
   - Numeric sanitization for `Precio` and `Cantidad` (locale-safe decimal handling, rejecting negative/zero quantity).
3. **Partial Failures During Loop:** If modal `Guardar` fails validation or times out on item *k*, the HUD halts cleanly, reports which item failed (1..*k*-1 already saved in InputSoft), and lets the user fix or resume from item *k*.
4. **No Unattended SII Emission:** The extension **never** clicks `#btn_enviosii_dte` (*Enviar Documento a S.I.I.*), `#btn_grabar_documento`, or any signing button. Final review and legal emission remain strictly human-triggered.
5. **Strict Message Origin Validation:** `erp-bridge.js` only accepts `window.postMessage` from `window` on allowlisted RECON ERP origins (`http://localhost:3000` and production ERP domain).
6. **60-Line Limit & Cross-Page Pause/Resume:**
   - ERP automatically splits any selection >60 lines into explicit batches (`<= 60` lines each); the extension never attempts to insert line 61 into the same InputSoft document.
   - While `status === "paused_between_guias"`, navigating/reloading in InputSoft never auto-fills Batch 2 until the user explicitly clicks **Resume Next Guía** (preventing accidental insertion onto the already-emitted Guía 1 page).
7. **Duplicate Guía No Prevention:** `guia_despacho_logs.guia_folio` validates uniqueness (with clear error feedback) when saving folios in RECON ERP so users do not accidentally assign the same InputSoft Guía No to two different batches.

---

## 9. Phased Execution & Verification Plan

- **Phase 0 — InputSoft DOM Inspection (Completed):** Captured live DOM from `https://apps.inputsoft.cl/AppWeb/Appdtebo/w_master-pages` and inner iframe `.../d_dte/DocumentoDetalle`, locking down all exact element IDs, option values, `type="number"` constraint on `#txt_id_interno_linea`, and ASP.NET WebForms postback / Select2 behavior.
- **Phase 1 — Backend & Permissions:** Add `api/src/routes/guia-despacho.js`, mount in `api/src/index.js`, add `guia_despacho_logs` and `guia_despacho_items` tables to `api/schema.sql`, and register `guia_despacho` in `api/src/utils/permissions-seed.js`.
- **Phase 2 — RECON ERP Frontend Module:** Build `frontend/modules/GuiaDespacho.html` and `frontend/js/GuiaDespachoJS.js`, wire into `frontend/index.html`, `frontend/api.js`, and `frontend/js/i18n.js`. Verify REQ item selection, secondary Product Catalog selection, cart editing, and `postMessage` dispatch.
- **Phase 3 — Manifest V3 Extension:** Build `browser-extension/inputdte-bridge/` (`manifest.json`, `erp-bridge.js`, `background.js`, `inputdte-filler.js`, `popup`, `options`) using the Phase 0 selectors.
- **Phase 4 — End-to-End Testing (Non-Emitting):**
  - Load unpacked extension in Chrome/Edge (`chrome://extensions` / `edge://extensions`).
  - **Test A (<= 60 items):** Select items from an approved REQ + 1–2 items from Product Catalog in RECON ERP, click **Enviar a InputDTE**, verify InputSoft populates all lines via `+ Nueva Linea de Detalle` -> `Detalle Item` -> `Guardar` and `Referencias`, verify refresh does not duplicate lines, then save a mock Guía No in ERP History & verify lookup.
  - **Test B (> 60 items, e.g. 65 or 125 items):** Verify ERP splits into Batch 1 (60) and Batch 2 (5), extension fills 60 lines in InputSoft and **pauses** (`paused_between_guias`), user opens a new blank Guía in InputSoft and clicks **Resume Next Guía**, extension fills the remaining 5 lines, and user can save separate Guía Nos for Batch 1 and Batch 2 in RECON ERP.
  - Cancel/discard test drafts in InputSoft without emitting to SII.
- **Phase 5 — Rollout:** Package extension folder + short warehouse/logistics installation guide (loading unpacked or deploying via internal Edge/Chrome policy).

---

# Phase 6 — Enhancement Plan: Price = 1, Guía No in ViewEditReq, Receive Guía Tab & QuoteMgmt Sync

> **Status:** DRAFT PLAN — awaiting user approval before any code changes.

## 10. Goals & Requirements

1. **Force Price = `1` everywhere in Guía de Despacho** (never empty, never real product cost).
2. **Display Guía Despacho No (`guia_folio`) in `ViewEditReq`** (`frontend/modules/ViewReq.html` + `frontend/js/ViewEditReqJS.js`) for every item sent via a Guía de Despacho.
3. **New Tab / Module: `ReceiveGuiaDespacho` (Receive Guía de Despacho)**:
   - User selects **1 or more emitted Guías de Despacho** intended for **their assigned site only** (site selector **locked** to user's site for site users).
   - **(a)** Shows **Requisitions (REQ) and each REQ's items with quantities** (sent qty, previously received qty, remaining qty).
   - **(b)** User **confirms quantities** and can **edit qty** per item if needed (e.g., partial receipt / shortage / damage).
   - **(c)** **"Approve / Receive All"** button to receive all selected items across the selected Guía(s) in one action.
   - **(d)** Updates **`ViewEditReq`** item & requisition statuses to **`Final Received`** (with partial handling if received qty < sent qty).
4. **Sync `QuoteMgmt` statuses automatically**:
   - When items are **sent via Guía de Despacho** (on folio save / dispatch) → update matching `quote_items` (and parent `quotes` header) to **`Despatched`**.
   - When items are **received in `ReceiveGuiaDespacho`** → update matching `quote_items` (and parent `quotes` header) to **`Final Received`** (or `Received` / `Partial Received` when partial).

---

## 11. Codebase Gaps Discovered (Why Specific Changes Are Needed)

| Finding | Location | Impact |
|---------|----------|--------|
| `guia_despacho_logs` has no `target_site` / `target_site_id` column | `api/src/routes/guia-despacho.js` | Cannot filter incoming Guías for a destination site. |
| `GET /api/v1/guia-despacho/logs` filters by `g.created_by = ?` when `req.siteFilter` is set | `api/src/routes/guia-despacho.js:216-219` | Site users would **not** see Guías created by Office/Admin for their site! |
| `guia_despacho_items` has no receipt tracking columns | `api/src/routes/guia-despacho.js` | Need `received_qty`, `receive_status`, `received_by`, `received_at`, `receive_notes`. |
| `guia_despacho_logs` / `guia_despacho_items` definitions are missing from `api/schema.sql` | `api/schema.sql` | Add canonical `CREATE TABLE IF NOT EXISTS` definitions + migration SQL. |
| `ViewEditReq` loads data from `getRequirementsHistory` in `legacy.js` (NOT `routes/requisitions.js`) | `api/src/routes/legacy.js:1151-1290` | Must enrich `getRequirementsHistory` with `guia_folios` from `guia_despacho_items` + `guia_despacho_logs` so `ViewEditReqJS.js` receives them automatically. |
| Existing REQ↔Quote join pattern is already proven in `legacy.js` | `api/src/routes/legacy.js:1185-1215` | Reuse exact join: `quotes.requisition_id` (`r.id` / `r.requisition_no`) or `quotes.ref_id` (exact or CSV) + `UPPER(TRIM(geo))`. |
| `guia_despacho_items` tracks `precio` from `product.cost` | `GuiaDespachoJS.js`, `guia-despacho.js`, `inputdte-filler.js` | Must replace default/sent `precio` with `1` across all layers. |

---

## 12. Database Schema & Migration Plan

Add to `api/schema.sql` (and run matching `ALTER TABLE` statements on D1 remote/local for existing databases):

### 12.1 `guia_despacho_logs` (new columns)
- `target_site_id INTEGER REFERENCES sites(id)`
- `target_site TEXT` — canonical destination site name (e.g., `COIPA 1 Y COIPA 2`, derived from selected REQ(s) or chosen in UI for catalog-only Guías).
- `receive_status TEXT DEFAULT 'pending'` — `'pending' | 'partial' | 'received'`.
- `received_by TEXT`
- `received_at TEXT`
- `receive_notes TEXT`

### 12.2 `guia_despacho_items` (new columns)
- `received_qty REAL DEFAULT 0`
- `receive_status TEXT DEFAULT 'pending'` — `'pending' | 'partial' | 'received'`.
- `received_by TEXT`
- `received_at TEXT`
- `receive_notes TEXT`

### 12.3 Indexes
- `CREATE INDEX IF NOT EXISTS idx_gd_logs_target_site ON guia_despacho_logs(target_site, status, receive_status);`
- `CREATE INDEX IF NOT EXISTS idx_gd_items_source_ref_geo ON guia_despacho_items(source_ref, geo);`

### 12.4 Backfill for Existing Emitted Guías
- One-time SQL update to populate `target_site` / `target_site_id` on existing `guia_despacho_logs` rows from the first matching `requisitions.site` / `requisitions.site_id` referenced in `requisition_nos`.

---

## 13. Detailed Feature Breakdown

### 13.1 Requirement 1 — Price = `1` Everywhere in Guía Despacho
- **`frontend/js/GuiaDespachoJS.js`**:
  - In `addCartItem()`, set `precio: 1` (ignore `input.precio` / `item.cost` / `p.cost`).
  - In `renderCart()`, lock the `Precio` input to `value="1" readonly` (or visually muted `1` so users cannot accidentally blank it or override it with real cost).
  - In `buildPayloadData()` and `resendLogToInputDTE()`, always send `precio: 1`.
  - Update footer totals note (or keep simple `Total Lines` / `Total Qty` alongside `Ref. Value ($1/unit)`) so it's clear price is intentionally `1`.
- **`api/src/routes/guia-despacho.js`**:
  - In `POST /logs`, force `precio = 1` when inserting into `guia_despacho_items`.
- **`browser-extension/inputdte-bridge/inputdte-filler.js`**:
  - Force `expectedPrice = '1'` when filling `#txt_precio_producto` so InputSoft never receives empty, `0`, or real cost even when resending old logs.
- **Note:** Real catalog/quote prices in `products`, `quotes`, `quote_items`, and `purchase_orders` remain **untouched**.

### 13.2 Requirement 2 — Show Guía Despacho No in `ViewEditReq`
- **Backend (`api/src/routes/legacy.js` → `getRequirementsHistory`)**:
  - Add a `LEFT JOIN` subquery aggregating distinct non-empty `g.guia_folio` values per `(source_ref, UPPER(TRIM(geo)))` from `guia_despacho_items gi JOIN guia_despacho_logs g ON g.id = gi.guia_log_id WHERE gi.source_type = 'requisition' AND COALESCE(g.guia_folio, '') != ''` (plus `MAX(gi.received_qty)` if useful).
  - Return new field `guiaFolios: string[]` (and `guiaFoliosStr: string`) on each history row.
  - Also fallback-include `guia_despacho_items` received quantities into `finalReceivedQty` / `despatchedQty` so `ViewEditReq` shows accurate Despatched / Final Received numbers even when no quote exists!
- **Frontend (`frontend/js/ViewEditReqJS.js` + `frontend/modules/ViewReq.html`)**:
  - **Recommended placement: inside the existing `Status` column** (below the stage badge, right next to quote refs), so the table does **not** become wider horizontally:
    - Example: `<span class="badge bg-info-subtle text-info-emphasis border">GD #5450</span>` (shows first folio + `+N` if multiple; hover tooltip lists all; clicking shows full details via `showReqCellFull`).
  - Also show `GD #5450` inside the **requisition header summary** line when items in that REQ share a Guía No.
  - No breaking changes to existing columns or CSV/print layouts.

### 13.3 Requirement 3 — New Tab / Module: `ReceiveGuiaDespacho`

#### Navigation & Permissions
- **New Permission Key:** `guia_receive` (`category: 'Inventory'`, `name: 'Receive Guia Despacho'`, `moduleFile: 'ReceiveGuiaDespacho.html'`, `navId: 'nav-ReceiveGuiaDespacho'`).
- **Defaults in `api/src/utils/permissions-seed.js`**:
  - `admin`, `gm`, `manager`: `view=1, edit=1, approve=1, site_scope='all'`
  - `office`: `view=1, edit=1, approve=0, site_scope='all'`
  - `user` (site user): `view=1, edit=1, approve=1, site_scope='assigned'`
  - `driver`: `view=0, edit=0, approve=0, site_scope='assigned'`
- **Sidebar entry (`frontend/index.html`)**: add `#nav-ReceiveGuiaDespacho` right under `#nav-GuiaDespacho` in the **Inventory** group.
- **Files to create**:
  - `frontend/modules/ReceiveGuiaDespacho.html`
  - `frontend/js/ReceiveGuiaDespachoJS.js`
- **Shell wiring**: `frontend/index.html` (`loadModule`, `applyRolePermissions`, `<script>` include), `frontend/api.js` (new `RECON_API` methods), `frontend/js/i18n.js` (`en`/`es` keys).

#### UI Design (`ReceiveGuiaDespacho.html`)
1. **Top Filter Bar**:
   - **Site Selector (`#rgdSiteFilter`)**:
     - **Site-scoped users (`site_scope === 'assigned'` / `user` role)**: **locked (`disabled`)** to `user.site` with a lock icon badge (and enforced server-side — cannot be bypassed via API params).
     - **Management roles (`admin` / `gm` / `manager` / `office` with `site_scope === 'all'`)**: can view all sites or filter to a specific destination site.
   - Search box (`Guía No`, `REQ #`, `GEO`, `P/N`, `Description`).
   - Status filter: `Pending / Partial Receipt` (default) | `All Emitted` | `Fully Received`.
2. **Card 1 — Incoming Guías de Despacho (Multi-select list)**:
   - Displays emitted Guías (`status = 'emitted'` and matching `target_site`).
   - Checkbox per row + **"Select All Pending"** button.
   - Columns: Checkbox, `Guía No (Folio)`, `Emitted Date`, `Destination Site`, `REQ(s)`, `Items`, `Receive Status` (`Pending` / `Partial` / `Received`).
3. **Card 2 — Items to Receive (Grouped by REQ)**:
   - Automatically loads and groups line items across all **checked** Guía(s):
     - **Group header:** `REQ-1392` • Site • `GD #5450` (with REQ-level select-all toggle).
     - **Item rows:** Checkbox, `Guía No`, `GEO`, `P/N`, `Description`, `Sent Qty`, `Already Received`, **`Confirm / Receive Qty` (editable number input, defaults to remaining qty)**, `Unit`, `Row Notes` (optional shortage/damage reason), `Item Receive Status`.
   - Catalog-only items (where `source_type = 'product'` / no REQ) appear cleanly in a `"Direct / Catalog Items"` group so they can still be marked received.
4. **Sticky Action Bar**:
   - Live summary: `X Guía(s) selected • Y item(s) selected • Total qty: Z`.
   - Optional global `Receive Notes` input.
   - Primary button: **"Approve / Receive All Selected"** (with confirmation dialog summarizing Guía Nos, item count, and noting any partial quantities where `receive_qty < remaining_qty`).
   - After confirm: refreshes list, shows toast with count of updated Guía items, REQ items, and Quote items.

#### Backend Endpoints (added to `api/src/routes/guia-despacho.js`)
1. `GET /api/v1/guia-despacho/incoming`
   - Auth: `requirePermission('guia_receive', 'view')`.
   - Lists emitted Guías (`g.status = 'emitted'`), filtered strictly by `req.siteFilter` (destination `g.target_site`, **NOT** `g.created_by`) when user is site-scoped.
   - Supports `site`, `receive_status`, `search`, `page`, `limit`.
2. `POST /api/v1/guia-despacho/incoming/items` (or `GET /incoming/items?ids=1,2,3`)
   - Returns all `guia_despacho_items` for the selected `guia_log_ids`, strictly validating site access for every requested log ID.
   - Enriches with `requisition_id`, `requisition_no`, `unit_label`, `remaining_qty = max(0, cantidad - received_qty)`.
3. `POST /api/v1/guia-despacho/receive`
   - Auth: `requirePermission('guia_receive', 'edit')`.
   - Payload:
     ```json
     {
       "guia_log_ids": [12, 13],
       "receive_notes": "Received in good condition",
       "items": [
         { "guia_item_id": 101, "receive_qty": 9, "notes": "" },
         { "guia_item_id": 102, "receive_qty": 20, "notes": "4 damaged" }
       ]
     }
     ```
   - Validations:
     - Every item belongs to one of the emitted Guías in `target_site` matching user's site scope.
     - `receive_qty >= 0` (reject negative; skip 0 or treat as untouched unless flagged).
   - Updates inside a safe sequence:
     1. **`guia_despacho_items`**: adds to `received_qty`, sets `receive_status` (`received` if `received_qty >= cantidad`, else `partial`), `received_by`, `received_at`, `receive_notes`.
     2. **`guia_despacho_logs`**: recalculates header `receive_status` (`received` when all items are `received`, `partial` if any received, else `pending`), `received_by`, `received_at`.
     3. **`requisition_items` & `requisitions`** (`ViewEditReq`): for each linked REQ item (`source_type = 'requisition'`, matched by `requisition_no` + `UPPER(TRIM(geo))`), updates `quantity_issued` / `status`:
        - If total received >= sent qty (or full confirm) → `'Final Received'`.
        - If partial (`0 < received < sent`) → keep `'Despatched'` (or `'Partial Received'` — **to confirm with user**; note `ViewEditReqJS.js` `reqStageMeta` has `'final'` and `'despatched'`).
        - Parent `requisitions.status`: updates to `'Final Received'` when **all** non-deleted items on that REQ are `'Final Received'`.
     4. **`quote_items` & `quotes`** (`QuoteMgmt`): updates matching rows (see Section 13.4).
     5. Writes an `audit_log` entry + sends in-app notification to the Guía creator / REQ requester (best-effort, non-blocking).

### 13.4 Requirement 4 — `QuoteMgmt` Status Sync Rules

Reuses the exact REQ↔Quote matching logic already used in `api/src/routes/legacy.js`:
```sql
JOIN quotes q ON q.id = qi.quote_id
JOIN requisitions target_req
  ON q.requisition_id = target_req.id
  OR q.requisition_id = target_req.requisition_no
  OR TRIM(COALESCE(q.ref_id, '')) = target_req.requisition_no
  OR (q.ref_id LIKE '%,%' AND ',' || REPLACE(q.ref_id, ' ', '') || ',' LIKE '%,' || target_req.requisition_no || ',%')
WHERE UPPER(TRIM(COALESCE(qi.geo, ''))) = UPPER(TRIM(?))
  AND LOWER(TRIM(COALESCE(q.status, ''))) != 'deleted'
  AND LOWER(TRIM(COALESCE(qi.status, ''))) != 'deleted'
```

1. **Trigger A — Items Sent via Guía de Despacho (`PATCH /api/v1/guia-despacho/logs/:id/folio`)**
   - Fires when the official **Guía No (`guia_folio`)** is saved (so draft/abandoned/unsent payloads never falsely mark a quote as `Despatched`).
   - For each `guia_despacho_items` row with `source_type = 'requisition'`:
     - Find matching non-deleted `quote_items` whose current status is **before** `'Final Received'` (i.e., `'Approved'`, `'Sent'`, `'Received'`, `'Quoted'`, `'Pending'`).
     - Update `quote_items.status = 'Despatched'`, `despatched_qty = MAX(COALESCE(despatched_qty, 0), sent_qty)` (accumulating safely across multiple Guías if split!).
     - Recalculate parent `quotes.status`: if all non-deleted items on the quote are `'Despatched'` or `'Final Received'` (and none are still earlier), set `quotes.status = 'Despatched'` (only advancing, never downgrading `'Final Received'`).

2. **Trigger B — Items Received via `ReceiveGuiaDespacho` (`POST /api/v1/guia-despacho/receive`)**
   - For each received `guia_despacho_items` row with `source_type = 'requisition'`:
     - Find matching non-deleted `quote_items` (same join above).
     - Accumulate `quote_items.received_qty` (never exceeding without user intent; based on total confirmed received qty from Guía items).
     - If item is fully received (`received_qty >= sent_qty`) → set `quote_items.status = 'Final Received'`.
     - If item is partially received → set `quote_items.status = 'Despatched'` (or `'Partial Received'` if desired) and keep quote in `'Despatched'` / `'Partial Received'`.
     - Recalculate parent `quotes.status`:
       - All non-deleted items `'Final Received'` → `quotes.status = 'Final Received'`.
       - Otherwise leave as `'Despatched'` / `'Partial Received'`.

3. **Safety Guard**:
   - Status transitions are **monotonic** (never downgrade a `'Final Received'` item back to `'Despatched'`).
   - Never modify `'Deleted'` or `'Not Quoted'` quote items.

---

## 14. Exact File Impact List

| Action | File | Summary |
|--------|------|---------|
| Edit | `api/schema.sql` | Add `guia_despacho_logs` & `guia_despacho_items` tables with `target_site`, `receive_*` columns and indexes |
| Edit | `api/src/utils/permissions-seed.js` | Register `guia_receive` permission & role defaults |
| Edit | `api/src/routes/guia-despacho.js` | Force `precio = 1`, store `target_site`, sync `QuoteMgmt` on folio save, add `GET /incoming`, `POST /incoming/items`, `POST /receive` |
| Edit | `api/src/routes/legacy.js` | Enrich `getRequirementsHistory` with `guiaFolios` (and include Guía receipt counts) |
| Edit | `frontend/api.js` | Add `getIncomingGuias`, `getIncomingGuiaItems`, `receiveGuiaDespachoItems` |
| Edit | `frontend/js/GuiaDespachoJS.js` | Lock `precio = 1` everywhere + send `target_site` derived from REQs |
| Edit | `frontend/modules/GuiaDespacho.html` | Add optional/auto destination `Site` field (pre-filled from REQ) |
| Edit | `browser-extension/inputdte-bridge/inputdte-filler.js` | Force `expectedPrice = '1'` when filling `#txt_precio_producto` |
| Edit | `frontend/js/ViewEditReqJS.js` | Render `GD #<folio>` badge(s) in Status column & tooltip/modal |
| Edit | `frontend/index.html` | Add `#nav-ReceiveGuiaDespacho`, `loadModule` branch, `applyRolePermissions`, `<script>` include |
| Edit | `frontend/js/i18n.js` | Add `en`/`es` strings for `ReceiveGuiaDespacho` & `GD #` badges |
| **New** | `frontend/modules/ReceiveGuiaDespacho.html` | New tab UI for site-locked multi-Guía receiving |
| **New** | `frontend/js/ReceiveGuiaDespachoJS.js` | Logic for multi-Guía selection, REQ-grouped items, qty editing, Approve/Receive All |

---

## 15. Open Questions to Confirm Before Implementing

1. **Destination Site on `Create Guía`**: For catalog-only Guías (no REQ selected), should the user pick a destination `Site` manually so it appears in the right site's `Receive Guía` tab? *(Recommended: Yes — required dropdown, auto-filled when REQs are added.)*
2. **Partial Receive Status**: If a user receives `8` out of `10` items on a Guía line, should the `ViewEditReq` & `QuoteMgmt` status stay **`Despatched`** (until remaining `2` arrive) or show **`Partial Received`**?
3. **QuoteMgmt `Despatched` Trigger**: Confirm marking `QuoteMgmt` items as **`Despatched`** when the **Guía No (Folio) is saved** (recommended — prevents aborted drafts from changing quote status) rather than when clicking *Enviar a InputDTE*.
4. **ViewEditReq Display**: Confirm showing `GD #<folio>` badges inside the existing **Status column** (recommended — keeps table compact) vs. adding a brand-new `Guía No` column.
5. **Existing Emitted Guías**: Should we backfill `target_site` on previously emitted Guías from their linked REQ(s) so they show up in the new `Receive Guía` tab?

---

## 16. Implementation Order (After Approval)
1. Schema migration (`api/schema.sql` + D1 local/remote `ALTER TABLE` + backfill).
2. Permissions (`api/src/utils/permissions-seed.js`) + Backend (`api/src/routes/guia-despacho.js`, `api/src/routes/legacy.js`).
3. Price = `1` lock (`GuiaDespachoJS.js`, `inputdte-filler.js`).
4. `ViewEditReq` Guía No badges (`ViewEditReqJS.js`).
5. New `ReceiveGuiaDespacho` module (`ReceiveGuiaDespacho.html`, `ReceiveGuiaDespachoJS.js`, `api.js`, `index.html`, `i18n.js`).
6. Verification (end-to-end test: create Guía → save folio → check `QuoteMgmt` = `Despatched` & `ViewEditReq` shows `GD #` → open `Receive Guía` as site user → confirm locked site → edit qty / receive all → verify `ViewEditReq` & `QuoteMgmt` = `Final Received`), deploy, commit & push.
