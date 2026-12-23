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
