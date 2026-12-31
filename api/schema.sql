-- RECON ERP D1 Schema (SQLite-compatible)
-- Aligned with API routes in src/routes/
-- Run on Cloudflare: wrangler d1 execute recon-erp --file=./schema.sql
-- Run locally: automatically applied via scripts/seed.js
-- System configuration (replaces Config sheet)
CREATE TABLE IF NOT EXISTS config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE NOT NULL,
  value TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS requisition_sequences (
  sequence_key TEXT PRIMARY KEY,
  last_number INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Roles
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  is_system INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Role Permissions
CREATE TABLE IF NOT EXISTS role_permissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role_id TEXT NOT NULL,
  module_key TEXT NOT NULL,
  can_view INTEGER DEFAULT 1,
  can_edit INTEGER DEFAULT 0,
  can_approve INTEGER DEFAULT 0,
  site_scope TEXT DEFAULT 'all',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(role_id, module_key)
);
CREATE INDEX IF NOT EXISTS idx_role_permissions_role ON role_permissions(role_id);
-- Users (4-digit user_id + bcrypt-hashed 4-digit PIN)
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  pin_hash TEXT NOT NULL,
  name TEXT,
  phone TEXT,
  position TEXT,
  site TEXT,
  role TEXT DEFAULT 'operator',
  account_type TEXT DEFAULT 'employee',
  sign_link TEXT,
  is_active INTEGER DEFAULT 1,
  last_seen TEXT,
  is_online INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Password reset tokens (email link flow)
CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  token TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_password_resets_token ON password_resets(token);
CREATE INDEX IF NOT EXISTS idx_password_resets_email ON password_resets(email);
-- ============================================================
-- INTRA SITE TRANSFER MODULE
-- ============================================================
-- Site transfer header (one row per guia/despatch)
CREATE TABLE IF NOT EXISTS site_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_no TEXT UNIQUE NOT NULL,
  from_site_id INTEGER NOT NULL REFERENCES sites(id),
  to_site_id INTEGER NOT NULL REFERENCES sites(id),
  start_date TEXT,              -- set when despatched (goods leave source)
  finish_date TEXT,             -- set when received at destination (not at start)
  driver_id TEXT REFERENCES people(id),
  vehicle_id INTEGER REFERENCES vehicles(id),
  despatch_no TEXT UNIQUE,      -- No guia, unique, user-provided via SII tax system
  status TEXT DEFAULT 'draft',  -- draft, despatched, in_transit, received, cancelled
  created_by TEXT NOT NULL REFERENCES users(user_id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  received_at TEXT,             -- timestamp when received at destination
  received_by TEXT REFERENCES users(user_id),
  notes TEXT
);
CREATE INDEX IF NOT EXISTS idx_site_transfers_no ON site_transfers(transfer_no);
CREATE INDEX IF NOT EXISTS idx_site_transfers_from ON site_transfers(from_site_id);
CREATE INDEX IF NOT EXISTS idx_site_transfers_to ON site_transfers(to_site_id);
CREATE INDEX IF NOT EXISTS idx_site_transfers_status ON site_transfers(status);
CREATE INDEX IF NOT EXISTS idx_site_transfers_despatch ON site_transfers(despatch_no);
-- Site transfer line items
CREATE TABLE IF NOT EXISTS site_transfer_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_id INTEGER NOT NULL REFERENCES site_transfers(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES products(id),
  stock_id INTEGER REFERENCES stock(id),       -- source stock record at from_site
  quantity_sent INTEGER NOT NULL DEFAULT 0,    -- qty despatched from source
  quantity_received INTEGER DEFAULT 0,         -- qty received at destination
  quantity_discrepancy INTEGER DEFAULT 0,      -- sent - received (recorded at receive)
  unit_cost REAL DEFAULT 0,
  notes TEXT,  
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_site_transfer_items_transfer ON site_transfer_items(transfer_id);
CREATE INDEX IF NOT EXISTS idx_site_transfer_items_item ON site_transfer_items(item_id);
-- Sites
CREATE TABLE IF NOT EXISTS sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id TEXT UNIQUE,
  name TEXT NOT NULL,
  code TEXT,
  email TEXT,
  suffix TEXT,
  address TEXT,
  latitude REAL,
  longitude REAL,
  active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Categories
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Brands (marcas)
CREATE TABLE IF NOT EXISTS brands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Suppliers (proveedores)
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  contact_person TEXT,
  email TEXT,
  phone TEXT,
  active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Sub categories
CREATE TABLE IF NOT EXISTS sub_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER REFERENCES categories(id),
  name TEXT NOT NULL,
  active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Currencies
CREATE TABLE IF NOT EXISTS currencies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  code TEXT,
  symbol TEXT,
  active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Sub areas (groups of emails used for notifications)
CREATE TABLE IF NOT EXISTS sub_areas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT,
  site TEXT DEFAULT 'Workshop',
  suffix TEXT,
  active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- People (replaces the "People" sheet: RD-xxx id, name, department, active,
-- sector, notes, rut, biometric template, email). This is a DIFFERENT entity
-- from `users` (which holds login credentials).
CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY,
  name TEXT,
  department TEXT,
  active INTEGER DEFAULT 1,
  sector TEXT,
  notes TEXT,  
  rut TEXT,
  biometric_template TEXT,
  email TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_people_rut ON people(rut);
CREATE INDEX IF NOT EXISTS idx_people_email ON people(email);
-- Movement_Val (replaces the "Movement_Val" sheet): the master list of
-- sectors / machinery / generators / vehicles used to validate movements.
CREATE TABLE IF NOT EXISTS movement_val (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sector TEXT,
  maquinaria TEXT,
  generadores TEXT,
  vehiculos TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Fuel Tanks / Mochilas (Multi-container per site)
CREATE TABLE IF NOT EXISTS fuel_tanks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  tank_code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  capacity_liters REAL DEFAULT 0,
  fuel_type TEXT DEFAULT 'Diesel',
  is_active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_fuel_tanks_site ON fuel_tanks(site);
-- Fuel purchases (replaces the "CompraCombustible" sheet). Kept separate
-- from `fuel_entries` (the "ControlCombustible" consumption sheet) so the
-- balance calculation stays faithful to the GAS original.
CREATE TABLE IF NOT EXISTS fuel_purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tank_id INTEGER REFERENCES fuel_tanks(id),
  site TEXT DEFAULT 'Store',
  purchase_date TEXT DEFAULT CURRENT_TIMESTAMP,
  proveedor TEXT,
  litros REAL DEFAULT 0,
  factura TEXT,
  user_name TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Macro history log (replaces the "MacroHistoryLog" sheet): audit trail of
-- bulk-PO compilations.
CREATE TABLE IF NOT EXISTS macro_history_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
  user_email TEXT,
  po_count INTEGER DEFAULT 0,
  export_type TEXT,
  file_id TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Products / Master inventory
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  geo TEXT UNIQUE NOT NULL,
  pn TEXT,
  name TEXT,
  description TEXT,
  description_es TEXT,
  category_id INTEGER REFERENCES categories(id),
  sub_category_id INTEGER REFERENCES sub_categories(id),
  brand_id INTEGER REFERENCES brands(id),
  supplier_id INTEGER REFERENCES suppliers(id),
  unit TEXT,
  cost REAL DEFAULT 0,
  min_qty INTEGER DEFAULT 0,
  max_qty INTEGER DEFAULT 0,
  eta TEXT,
  is_active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_products_geo ON products(geo);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
CREATE INDEX IF NOT EXISTS idx_products_brand ON products(brand_id);
CREATE INDEX IF NOT EXISTS idx_products_supplier ON products(supplier_id);

-- Stock levels per site (replaces Stock sheet)
CREATE TABLE IF NOT EXISTS stock (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES products(id),
  site_id INTEGER REFERENCES sites(id),
  product_name TEXT,
  location_type TEXT DEFAULT 'Sector',
  location_id TEXT,
  quantity INTEGER DEFAULT 0,
  min_level INTEGER DEFAULT 0,
  max_level INTEGER DEFAULT 0,
  reserved_qty INTEGER DEFAULT 0,
  available_qty INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  last_updated TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_by TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_stock_item_site ON stock(item_id, site_id);
-- Inventory movements (replaces Inv_Movement sheet)
CREATE TABLE IF NOT EXISTS inventory_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  movement_id TEXT NOT NULL,
  type TEXT,
  movement_timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
  item_id INTEGER REFERENCES products(id),
  stock_id INTEGER REFERENCES stock(id),
  geo TEXT,
  quantity INTEGER DEFAULT 0,
  qty INTEGER,
  site_id INTEGER,
  requisition_id TEXT,
  performed_by TEXT,
  person TEXT,
  sector TEXT,
  maquina TEXT,
  generador TEXT,
  vehiculo TEXT,
  condition TEXT,
  comments TEXT,
  notes TEXT,  
  site TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_movements_movement_id ON inventory_movements(movement_id);
CREATE INDEX IF NOT EXISTS idx_inventory_movements_type ON inventory_movements(type);
CREATE INDEX IF NOT EXISTS idx_inventory_movements_requisition ON inventory_movements(requisition_id);
-- Stock ledger (append-only audit of stock changes)
CREATE TABLE IF NOT EXISTS stock_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER REFERENCES products(id),
  location_type TEXT,
  location_id TEXT,
  qty_change INTEGER NOT NULL,
  transaction_type TEXT,
  reference_id TEXT,
  reference_type TEXT,
  comments TEXT,
  user_name TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_stock_ledger_item ON stock_ledger(item_id);
CREATE INDEX IF NOT EXISTS idx_stock_ledger_ref ON stock_ledger(reference_id, reference_type);
-- Item status (replaces ItemStatus sheet)
CREATE TABLE IF NOT EXISTS item_status (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  geo TEXT NOT NULL,
  status TEXT NOT NULL,
  person TEXT,
  sector TEXT,
  status_timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
  condition TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_item_status_geo ON item_status(geo);
-- Requisitions (replaces Ordenes)
CREATE TABLE IF NOT EXISTS requisitions (
  id TEXT PRIMARY KEY,
  requisition_no TEXT UNIQUE NOT NULL,
  site_id INTEGER REFERENCES sites(id),
  requested_by TEXT,
  priority TEXT DEFAULT 'normal',
  notes TEXT,  
  emails TEXT,           -- comma-separated related emails (recipients for notifications)
  status TEXT DEFAULT 'pending',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_requisitions_no ON requisitions(requisition_no);
CREATE INDEX IF NOT EXISTS idx_requisitions_status ON requisitions(status);
-- Requisition line items
CREATE TABLE IF NOT EXISTS requisition_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requisition_id TEXT REFERENCES requisitions(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  quantity_requested INTEGER DEFAULT 0,
  original_quantity INTEGER DEFAULT 0,
  quantity_issued INTEGER DEFAULT 0,
  notes TEXT,  
  status TEXT DEFAULT 'pending',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Quotes (replaces Quote sheet)
CREATE TABLE IF NOT EXISTS quotes (
  id TEXT PRIMARY KEY,
  quote_no TEXT UNIQUE NOT NULL,
  requisition_id TEXT REFERENCES requisitions(id),
  supplier_id INTEGER REFERENCES suppliers(id),
  created_by TEXT,
  notes TEXT,  
  quote_note TEXT,
  emails TEXT,           -- comma-separated related emails (recipients for notifications)
  status TEXT DEFAULT 'pending',
  currency TEXT DEFAULT 'CLP',
  subtotal REAL DEFAULT 0,
  discount REAL DEFAULT 0,
  freight REAL DEFAULT 0,
  iva REAL DEFAULT 0,
  total REAL DEFAULT 0,
  pdf_url TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_quotes_no ON quotes(quote_no);
CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes(status);
-- Quote items
CREATE TABLE IF NOT EXISTS quote_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quote_id TEXT REFERENCES quotes(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  quantity INTEGER DEFAULT 0,
  unit_price REAL DEFAULT 0,
  total_price REAL DEFAULT 0,
  geo TEXT,
  pn TEXT,
  description_es TEXT,
  description_en TEXT,
  supplier TEXT,
  category TEXT,
  despatched_qty INTEGER DEFAULT 0,
  status TEXT DEFAULT 'Pending',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_quote_items_quote ON quote_items(quote_id);
CREATE INDEX IF NOT EXISTS idx_requisition_items_req_geo ON requisition_items(requisition_id, geo);
-- Bundles (group of GEOs issued together)
CREATE TABLE IF NOT EXISTS bundles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bundle_id TEXT UNIQUE NOT NULL,
  name TEXT,
  is_active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS bundle_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bundle_id INTEGER REFERENCES bundles(id) ON DELETE CASCADE,
  geo_code TEXT,
  qty INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Min/Max stock levels
CREATE TABLE IF NOT EXISTS min_max (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT,
  geo_code TEXT,
  min_qty INTEGER,
  max_qty INTEGER,
  last_updated TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_by TEXT
);
-- HSE Signatures
CREATE TABLE IF NOT EXISTS hse_signatures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  movement_id TEXT,
  worker_id TEXT,
  worker_name TEXT,
  fingerprint_base64 TEXT,
  match_score INTEGER DEFAULT 0,
  pdf_url TEXT,
  status TEXT DEFAULT 'PENDING',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Stock counts
CREATE TABLE IF NOT EXISTS stock_counts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  count_id TEXT,
  count_date TEXT,
  user_name TEXT,
  status TEXT,
  location TEXT,
  stock_mode TEXT DEFAULT 'add',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS stock_count_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  count_id TEXT,
  barcode TEXT,
  geo TEXT,
  product_number TEXT,
  desc_en TEXT,
  desc_es TEXT,
  quantity INTEGER,
  count_date TEXT
);
CREATE INDEX IF NOT EXISTS idx_stock_count_items_count ON stock_count_items(count_id);
-- Item location map
CREATE TABLE IF NOT EXISTS item_location_map (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  location_id TEXT,
  rack_id TEXT,
  has_sides INTEGER DEFAULT 0,
  no_of_shelves INTEGER,
  item_id TEXT,
  side_code TEXT,
  shelf_level TEXT
);
-- Control Combustible / Fuel
-- Column order mirrors the GAS "ControlCombustible" sheet:
--   Date, Proyecto, TipoActivo, ID/Patente, Litros, KM, Nombre, User
CREATE TABLE IF NOT EXISTS fuel_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tank_id INTEGER REFERENCES fuel_tanks(id),
  site TEXT DEFAULT 'Store',
  entry_date TEXT DEFAULT CURRENT_TIMESTAMP,
  proyecto TEXT,
  tipo_activo TEXT,
  asset_id TEXT,
  liters REAL DEFAULT 0,
  odometer_km INTEGER,
  driver TEXT,
  user_email TEXT,
  vehicle TEXT,
  cost REAL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Labels (replaces the "Labels" sheet)
--   TemplateID, TemplateName, ElementsJSON, UpdatedAt, CanvasWidth, CanvasHeight
CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY,
  name TEXT,
  template_data TEXT,
  canvas_width INTEGER,
  canvas_height INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Background jobs (replaces CacheService)
CREATE TABLE IF NOT EXISTS background_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT UNIQUE NOT NULL,
  job_type TEXT,
  ref_id TEXT,
  title TEXT,
  status TEXT DEFAULT 'RUNNING',
  progress INTEGER DEFAULT 0,
  step TEXT,
  pdf_url TEXT,
  email_sent INTEGER DEFAULT 0,
  error_message TEXT,
  created_by TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_background_jobs_job_id ON background_jobs(job_id);
-- Files metadata (R2 stores the actual bytes)
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  original_name TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  content_type TEXT,
  size INTEGER DEFAULT 0,
  category TEXT DEFAULT 'general',
  uploaded_by TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Audit log
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name TEXT,
  record_id TEXT,
  action TEXT,
  old_values TEXT,
  new_values TEXT,
  user_id INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_requisition_items_req ON requisition_items(requisition_id);

-- Rack Config (replaces RackConfig sheet)
CREATE TABLE IF NOT EXISTS rack_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  location_id TEXT NOT NULL,
  rack_id TEXT NOT NULL,
  has_sides INTEGER DEFAULT 0,
  no_of_shelves INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(location_id, rack_id)
);
-- Quote change logs (replaces QuoteLog sheet)
CREATE TABLE IF NOT EXISTS quote_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
  quote_id TEXT,
  order_id TEXT,
  editor_email TEXT,
  change_details_json TEXT,
  mod_count INTEGER DEFAULT 0,
  pdf_regenerated INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Invoice Import logs (replaces Invoice_Import_Log sheet)
CREATE TABLE IF NOT EXISTS invoice_import_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id TEXT,
  supplier TEXT,
  invoice_no TEXT,
  line_no INTEGER,
  raw_description TEXT,
  suggested_match TEXT,
  final_match TEXT,
  user_changed INTEGER DEFAULT 0,
  imported_by TEXT,
  timestamp TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Supplier Item Aliases (replaces Supplier_Item_Alias sheet)
CREATE TABLE IF NOT EXISTS supplier_item_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier TEXT,
  supplier_text TEXT,
  manufacturer_pn TEXT,
  matched_geo TEXT,
  confidence REAL,
  usage_count INTEGER DEFAULT 1,
  last_used TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Compras historical purchasing records (replaces Compras sheet)
CREATE TABLE IF NOT EXISTS compras (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_date TEXT,
  po_number TEXT,
  rct TEXT,
  ep TEXT,
  invoice TEXT,
  item_description TEXT,
  barcode TEXT,
  supplier TEXT,
  qty INTEGER,
  unit_cost_usd REAL,
  unit_cost_clp REAL,
  extended_cost_usd REAL,
  extended_cost_clp REAL,
  qty_deliver INTEGER,
  back_order INTEGER,
  eta TEXT,
  document_status TEXT,
  approved_by TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Operational Sphere Drilling Rigs & Personnel (replaces Op_* sheets)
CREATE TABLE IF NOT EXISTS op_rigs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  country TEXT,
  site TEXT,
  rig_id TEXT UNIQUE,
  status TEXT,
  lat REAL,
  lng REAL,
  last_report TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS op_personnel (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rig_id TEXT,
  name TEXT,
  role TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS op_operations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rig_id TEXT,
  date TEXT,
  description TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS op_safety_cameras (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rig_id TEXT,
  safety_score INTEGER,
  incidents INTEGER,
  last_incident TEXT,
  cam1_status TEXT,
  cam2_status TEXT,
  cam3_status TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- ============================================================
-- VEHICLE TRACKING MODULE
-- ============================================================
-- Vehicle master catalog
CREATE TABLE IF NOT EXISTS vehicles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vehicle_number TEXT UNIQUE NOT NULL,
  vehicle_type TEXT,
  license_plate TEXT,
  capacity_kg REAL,
  is_active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_vehicles_number ON vehicles(vehicle_number);
CREATE INDEX IF NOT EXISTS idx_vehicles_active ON vehicles(is_active);
-- Voyage header (one row per trip)
CREATE TABLE IF NOT EXISTS voyages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  voyage_number TEXT UNIQUE NOT NULL,
  from_site TEXT,
  to_site TEXT,
  vehicle_id INTEGER REFERENCES vehicles(id),
  driver_id TEXT,
  start_km INTEGER,
  end_km INTEGER,
  reason TEXT,
  start_time TEXT,
  end_time TEXT,
  total_expenses REAL DEFAULT 0,
  status TEXT DEFAULT 'IN_PROGRESS',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_voyages_number ON voyages(voyage_number);
CREATE INDEX IF NOT EXISTS idx_voyages_driver ON voyages(driver_id);
CREATE INDEX IF NOT EXISTS idx_voyages_status ON voyages(status);
CREATE INDEX IF NOT EXISTS idx_voyages_created ON voyages(created_at);
-- Voyage expenses (fuel, food, tag/toll, other)
CREATE TABLE IF NOT EXISTS voyage_expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  voyage_id INTEGER REFERENCES voyages(id) ON DELETE CASCADE,
  expense_type TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  description TEXT,
  receipt_url TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_voyage_expenses_voyage ON voyage_expenses(voyage_id);
-- GPS breadcrumb points captured during voyage
CREATE TABLE IF NOT EXISTS voyage_gps_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  voyage_id INTEGER REFERENCES voyages(id) ON DELETE CASCADE,
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  accuracy REAL,
  speed REAL,
  timestamp TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_voyage_gps_voyage ON voyage_gps_points(voyage_id, timestamp);
-- Wake lock / session log (audit when tracking was active)
CREATE TABLE IF NOT EXISTS voyage_tracking_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  voyage_id INTEGER REFERENCES voyages(id) ON DELETE CASCADE,
  wake_lock_active INTEGER DEFAULT 0,
  pip_requested INTEGER DEFAULT 0,
  browser_visibility_state TEXT,
  started_at TEXT,
  ended_at TEXT
);
-- ============================================================
-- FEATURE 1: IN-APP NOTIFICATIONS
-- ============================================================
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  title TEXT NOT NULL,
  body TEXT,
  type TEXT DEFAULT 'info',
  category TEXT DEFAULT 'general',
  related_type TEXT,
  related_id TEXT,
  is_read INTEGER DEFAULT 0,
  read_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT
);
-- ============================================================
-- FEATURE 2: CHAT SYSTEM (1-to-1 + Groups, polling-based)
-- ============================================================
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_type TEXT NOT NULL DEFAULT 'direct',
  name TEXT,
  group_id INTEGER REFERENCES chat_groups(id),
  is_group INTEGER DEFAULT 0,
  created_by TEXT NOT NULL REFERENCES users(user_id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at);
CREATE INDEX IF NOT EXISTS idx_conversations_group ON conversations(group_id);
CREATE TABLE IF NOT EXISTS chat_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT,
  photo_url TEXT,
  created_by TEXT NOT NULL REFERENCES users(user_id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_chat_groups_created_by ON chat_groups(created_by);
CREATE TABLE IF NOT EXISTS chat_group_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  role TEXT DEFAULT 'member',  -- admin, member
  joined_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_group_members_group ON chat_group_members(group_id);
CREATE INDEX IF NOT EXISTS idx_chat_group_members_user ON chat_group_members(user_id);
CREATE TABLE IF NOT EXISTS conversation_participants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  joined_at TEXT DEFAULT CURRENT_TIMESTAMP,
  last_read_at TEXT,
  is_muted INTEGER DEFAULT 0,
  is_pinned INTEGER DEFAULT 0,
  left_at TEXT,
  UNIQUE(conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_conv_participants_pinned ON conversation_participants(user_id, is_pinned);
CREATE INDEX IF NOT EXISTS idx_conv_participants_left ON conversation_participants(left_at);
-- ============================================================
-- FEATURE 3: PURCHASE ORDER MODULE
-- ============================================================
CREATE TABLE IF NOT EXISTS purchase_orders (
  id TEXT PRIMARY KEY,
  po_no TEXT UNIQUE NOT NULL,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  site_id INTEGER REFERENCES sites(id),
  created_by TEXT NOT NULL REFERENCES users(user_id),
  status TEXT DEFAULT 'draft',
  subtotal REAL DEFAULT 0,
  iva REAL DEFAULT 0,
  total REAL DEFAULT 0,
  currency TEXT DEFAULT 'CLP',
  pdf_url TEXT,
  notes TEXT,  
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_po_no ON purchase_orders(po_no);
CREATE INDEX IF NOT EXISTS idx_po_supplier ON purchase_orders(supplier_id);
CREATE INDEX IF NOT EXISTS idx_po_status ON purchase_orders(status);
CREATE TABLE IF NOT EXISTS po_quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  quote_id TEXT NOT NULL REFERENCES quotes(id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_po_quotes_po ON po_quotes(po_id);
CREATE INDEX IF NOT EXISTS idx_po_quotes_quote ON po_quotes(quote_id);
-- ============================================================
-- FEATURE 4: PURCHASE LIMITS + GM ROLE
-- ============================================================
CREATE TABLE IF NOT EXISTS purchase_limits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  limit_type TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT DEFAULT 'CLP',
  notify_role TEXT DEFAULT 'gm',
  active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_purchase_limits_scope ON purchase_limits(scope_type, scope_id);
CREATE TABLE IF NOT EXISTS purchase_limit_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  limit_id INTEGER NOT NULL REFERENCES purchase_limits(id) ON DELETE CASCADE,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  spent_amount REAL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_limit_usage_period ON purchase_limit_usage(limit_id, period_start);
CREATE TABLE IF NOT EXISTS po_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  quote_item_id INTEGER REFERENCES quote_items(id),
  product_id INTEGER REFERENCES products(id),
  geo TEXT,
  pn TEXT,
  description_es TEXT,
  quantity INTEGER DEFAULT 0,
  unit_price REAL DEFAULT 0,
  total_price REAL DEFAULT 0,
  received_qty INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_po_items_po ON po_items(po_id);
CREATE INDEX IF NOT EXISTS idx_conv_participants_user ON conversation_participants(user_id);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(user_id),
  body TEXT,
  message_type TEXT DEFAULT 'text',
  file_url TEXT,
  media_type TEXT,
  file_size INTEGER,
  replied_to INTEGER REFERENCES messages(id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  edited_at TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);
CREATE INDEX IF NOT EXISTS idx_messages_replied_to ON messages(replied_to);
-- Message read receipts (per-user read status for blue ticks)
CREATE TABLE IF NOT EXISTS message_read_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  read_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_read_receipts_message ON message_read_receipts(message_id);
CREATE INDEX IF NOT EXISTS idx_read_receipts_user ON message_read_receipts(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read);
CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at);
CREATE TABLE IF NOT EXISTS notification_preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  category TEXT NOT NULL,
  in_app INTEGER DEFAULT 1,
  email INTEGER DEFAULT 0,
  UNIQUE(user_id, category)
);
-- Notification subscriptions per record (req / quote): user can subscribe/unsubscribe
-- to individual requisitions/quotes to control which notifications they receive.
CREATE TABLE IF NOT EXISTS notification_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  related_type TEXT NOT NULL,   -- 'requisition' | 'quote'
  related_id TEXT NOT NULL,
  subscribed INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, related_type, related_id)
);
CREATE INDEX IF NOT EXISTS idx_notif_subscriptions_user ON notification_subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_notif_subscriptions_record ON notification_subscriptions(related_type, related_id);
CREATE INDEX IF NOT EXISTS idx_voyage_tracking_voyage ON voyage_tracking_sessions(voyage_id);

-- ============================================================
-- GUIA DE DESPACHO LOGS & ITEMS (InputDTE Bridge + Receiving)
-- ============================================================
CREATE TABLE IF NOT EXISTS guia_despacho_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dispatch_group_id TEXT NOT NULL,
  batch_index INTEGER NOT NULL DEFAULT 1,
  total_batches INTEGER NOT NULL DEFAULT 1,
  requisition_nos TEXT,
  source_site_id INTEGER REFERENCES sites(id),
  source_site TEXT,
  target_site_id INTEGER REFERENCES sites(id),
  target_site TEXT,
  site_transfer_id INTEGER REFERENCES site_transfers(id),
  rut_receptor TEXT,
  razon_social TEXT,
  tipo_traslado TEXT DEFAULT '5',
  referencias_json TEXT,
  item_count INTEGER NOT NULL DEFAULT 0,
  guia_folio TEXT UNIQUE,
  emitted_at TEXT,
  status TEXT DEFAULT 'pending_folio',       -- draft | pending_folio | emitted
  receive_status TEXT DEFAULT 'pending',     -- pending | partial | received
  received_by TEXT,
  received_at TEXT,
  receive_notes TEXT,
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_gd_logs_group ON guia_despacho_logs(dispatch_group_id);
CREATE INDEX IF NOT EXISTS idx_gd_logs_folio ON guia_despacho_logs(guia_folio);
CREATE INDEX IF NOT EXISTS idx_gd_logs_target_site ON guia_despacho_logs(target_site, status, receive_status);

CREATE TABLE IF NOT EXISTS guia_despacho_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guia_log_id INTEGER NOT NULL REFERENCES guia_despacho_logs(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL DEFAULT 1,
  source_type TEXT DEFAULT 'product',        -- requisition | product
  source_ref TEXT,
  product_id INTEGER,
  geo TEXT,
  pn TEXT,
  descripcion TEXT NOT NULL,
  cantidad REAL NOT NULL DEFAULT 1,
  unidad TEXT DEFAULT '1',
  precio REAL NOT NULL DEFAULT 1,            -- Forced to 1 on Guia Despacho / InputSoft
  observacion TEXT,
  received_qty REAL DEFAULT 0,
  receive_status TEXT DEFAULT 'pending',     -- pending | partial | received
  received_by TEXT,
  received_at TEXT,
  receive_notes TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_gd_items_log ON guia_despacho_items(guia_log_id);
CREATE INDEX IF NOT EXISTS idx_gd_items_source_ref_geo ON guia_despacho_items(source_ref, geo);






