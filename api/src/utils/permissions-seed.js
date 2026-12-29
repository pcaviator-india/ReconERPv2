/**
 * Default Roles & Permissions Definition and Seeder
 */

const DEFAULT_ROLES = [
  {
    id: 'admin',
    name: 'Administrator',
    description: 'Full administrative access to all modules and configurations',
    is_system: 1
  },
  {
    id: 'gm',
    name: 'General Manager',
    description: 'ADMIN-equivalent full control over all modules. Notified on purchase limit breaches.',
    is_system: 1
  },
  {
    id: 'manager',
    name: 'Manager',
    description: 'Operations manager with full operational access and approval power',
    is_system: 1
  },
  {
    id: 'office',
    name: 'Office / Store',
    description: 'Central store and procurement team, handling inventory and preparing quotes without approval authority',
    is_system: 1
  },
  {
    id: 'user',
    name: 'Site User',
    description: 'Site / field personnel managing local stock and receiving quotes for their assigned site',
    is_system: 1
  },
  {
    id: 'driver',
    name: 'Driver',
    description: 'Driver personnel with access to own vehicle tracking voyages',
    is_system: 1
  }
];

const MODULE_DEFINITIONS = [
  { key: 'req_create', category: 'Requirements', name: 'Create Requirement', moduleFile: 'CreateReq.html', navId: 'nav-CreateReq' },
  { key: 'req_view', category: 'Requirements', name: 'View Requirements', moduleFile: 'ViewReq.html', navId: 'nav-ViewReq' },
  { key: 'req_approve', category: 'Requirements', name: 'Approve Requirements', moduleFile: 'ViewReq.html', navId: null },
  { key: 'quote_mgmt', category: 'Procurement', name: 'Quote Management & RFQ', moduleFile: 'QuoteMgmt.html', navId: 'nav-QuoteMgmt' },
  { key: 'quote_approve', category: 'Procurement', name: 'Approve Quotes', moduleFile: 'QuoteMgmt.html', navId: null },
  { key: 'quote_receive', category: 'Procurement', name: 'Receive Despatched Quotes', moduleFile: 'QuoteMgmt.html', navId: null },
  { key: 'products', category: 'Catalog', name: 'Products Catalog', moduleFile: 'Products.html', navId: 'nav-Products' },
  { key: 'stock', category: 'Inventory', name: 'Stock Management', moduleFile: 'Stock.html', navId: 'nav-Stock' },
  { key: 'stock_count', category: 'Inventory', name: 'Stock Count', moduleFile: 'Scanner.html', navId: 'nav-Scanner' },
  { key: 'movements', category: 'Inventory', name: 'Inventory Movements', moduleFile: 'InvMov.html', navId: 'nav-InvMov' },
  { key: 'fuel', category: 'Operations', name: 'Fuel Control', moduleFile: 'ControlCombustible.html', navId: 'nav-ControlCombustible' },
  { key: 'vehicle_tracking', category: 'Operations', name: 'Vehicle Tracking', moduleFile: 'VehicleTracking.html', navId: 'nav-VehicleTracking' },
  { key: 'fleet_map', category: 'Operations', name: 'Fleet Tracking Map', moduleFile: 'FleetMap.html', navId: 'nav-FleetMap' },
  { key: 'assets', category: 'Operations', name: 'Asset Management', moduleFile: 'GestionActivos.html', navId: 'nav-GestionActivos' },
  { key: 'system_integrations', category: 'System', name: 'Integrations (Azure, OpSphere, Sheets)', moduleFile: 'AzureTest.html', navId: 'nav-AzureTest' },
  { key: 'admin_sites', category: 'Administration', name: 'Faenas / Sites', moduleFile: 'AdminVal.html (ValSites)', navId: 'nav-ValSites' },
  { key: 'admin_categories', category: 'Administration', name: 'Categories', moduleFile: 'AdminVal.html (ValCategories)', navId: 'nav-ValCategories' },
  { key: 'admin_subcats', category: 'Administration', name: 'Sub Categories', moduleFile: 'AdminVal.html (ValSubCats)', navId: 'nav-ValSubCats' },
  { key: 'admin_brands', category: 'Administration', name: 'Brands', moduleFile: 'AdminVal.html (ValBrands)', navId: 'nav-ValBrands' },
  { key: 'admin_suppliers', category: 'Administration', name: 'Suppliers', moduleFile: 'AdminVal.html (ValSuppliers)', navId: 'nav-ValSuppliers' },
  { key: 'admin_subareas', category: 'Administration', name: 'Sub Areas (Workshop)', moduleFile: 'AdminVal.html (ValSubAreas)', navId: 'nav-ValSubAreas' },
  { key: 'admin_currencies', category: 'Administration', name: 'Currencies', moduleFile: 'AdminVal.html (ValCurrencies)', navId: 'nav-ValCurrencies' },
  { key: 'admin_users', category: 'Administration', name: 'User Management', moduleFile: 'AdminVal.html (ValUsers)', navId: 'nav-ValUsers' },
  { key: 'admin_system_flags', category: 'Administration', name: 'System Feature Flags', moduleFile: 'AdminVal.html (ValSystemConfig)', navId: 'nav-ValSystemConfig' },
  { key: 'admin_permissions', category: 'System', name: 'Role Permissions', moduleFile: 'Permissions.html', navId: 'nav-Permissions' },
  { key: 'site_transfer', category: 'Inventory', name: 'Intra Site Transfer', moduleFile: 'SiteTransfer.html', navId: 'nav-SiteTransfer' },
  { key: 'notifications', category: 'System', name: 'In-App Notifications', moduleFile: 'Notifications.html', navId: 'nav-Notifications' },
  { key: 'chat', category: 'System', name: 'Chat (1-to-1 & Groups)', moduleFile: 'Chat.html', navId: 'nav-Chat' },
  { key: 'purchase_orders', category: 'Procurement', name: 'Purchase Orders', moduleFile: 'CreatePO.html', navId: 'nav-CreatePO' },
  { key: 'purchase_limits', category: 'Procurement', name: 'Purchase Limits', moduleFile: 'Limits.html', navId: 'nav-Limits' },
  { key: 'guia_despacho', category: 'Inventory', name: 'Create Guia Despacho', moduleFile: 'GuiaDespacho.html', navId: 'nav-GuiaDespacho' },
  { key: 'guia_receive', category: 'Inventory', name: 'Receive Guia Despacho', moduleFile: 'ReceiveGuiaDespacho.html', navId: 'nav-ReceiveGuiaDespacho' }
];

// Matrix templates for each system role:
// [module_key, can_view, can_edit, can_approve, site_scope]
const ROLE_PERMISSIONS_DEFAULTS = {
  admin: [
    ['req_create', 1, 1, 1, 'all'],
    ['req_view', 1, 1, 1, 'all'],
    ['req_approve', 1, 1, 1, 'all'],
    ['quote_mgmt', 1, 1, 1, 'all'],
    ['quote_approve', 1, 1, 1, 'all'],
    ['quote_receive', 1, 1, 1, 'all'],
    ['products', 1, 1, 1, 'all'],
    ['stock', 1, 1, 1, 'all'],
    ['stock_count', 1, 1, 1, 'all'],
    ['movements', 1, 1, 1, 'all'],
    ['fuel', 1, 1, 1, 'all'],
    ['vehicle_tracking', 1, 1, 1, 'all'],
    ['fleet_map', 1, 1, 1, 'all'],
    ['assets', 1, 1, 1, 'all'],
    ['system_integrations', 1, 1, 1, 'all'],
    ['admin_sites', 1, 1, 1, 'all'],
    ['admin_categories', 1, 1, 1, 'all'],
    ['admin_subcats', 1, 1, 1, 'all'],
    ['admin_brands', 1, 1, 1, 'all'],
    ['admin_suppliers', 1, 1, 1, 'all'],
    ['admin_subareas', 1, 1, 1, 'all'],
    ['admin_currencies', 1, 1, 1, 'all'],
    ['admin_users', 1, 1, 1, 'all'],
    ['admin_system_flags', 1, 1, 1, 'all'],
    ['admin_permissions', 1, 1, 1, 'all'],
    ['site_transfer', 1, 1, 1, 'all'],
    ['notifications', 1, 1, 1, 'all'],
    ['chat', 1, 1, 1, 'all'],
    ['purchase_orders', 1, 1, 1, 'all'],
    ['purchase_limits', 1, 1, 1, 'all'],
    ['guia_despacho', 1, 1, 1, 'all'],
    ['guia_receive', 1, 1, 1, 'all']
  ],
  gm: [
    ['req_create', 1, 1, 1, 'all'],
    ['req_view', 1, 1, 1, 'all'],
    ['req_approve', 1, 1, 1, 'all'],
    ['quote_mgmt', 1, 1, 1, 'all'],
    ['quote_approve', 1, 1, 1, 'all'],
    ['quote_receive', 1, 1, 1, 'all'],
    ['products', 1, 1, 1, 'all'],
    ['stock', 1, 1, 1, 'all'],
    ['stock_count', 1, 1, 1, 'all'],
    ['movements', 1, 1, 1, 'all'],
    ['fuel', 1, 1, 1, 'all'],
    ['vehicle_tracking', 1, 1, 1, 'all'],
    ['fleet_map', 1, 1, 1, 'all'],
    ['assets', 1, 1, 1, 'all'],
    ['system_integrations', 1, 1, 1, 'all'],
    ['admin_sites', 1, 1, 1, 'all'],
    ['admin_categories', 1, 1, 1, 'all'],
    ['admin_subcats', 1, 1, 1, 'all'],
    ['admin_brands', 1, 1, 1, 'all'],
    ['admin_suppliers', 1, 1, 1, 'all'],
    ['admin_subareas', 1, 1, 1, 'all'],
    ['admin_currencies', 1, 1, 1, 'all'],
    ['admin_users', 1, 1, 1, 'all'],
    ['admin_system_flags', 1, 1, 1, 'all'],
    ['admin_permissions', 1, 1, 1, 'all'],
    ['site_transfer', 1, 1, 1, 'all'],
    ['notifications', 1, 1, 1, 'all'],
    ['chat', 1, 1, 1, 'all'],
    ['purchase_orders', 1, 1, 1, 'all'],
    ['purchase_limits', 1, 1, 1, 'all'],
    ['guia_despacho', 1, 1, 1, 'all'],
    ['guia_receive', 1, 1, 1, 'all']
  ],
  manager: [
    ['req_create', 1, 1, 1, 'all'],
    ['req_view', 1, 1, 1, 'all'],
    ['req_approve', 1, 1, 1, 'all'],
    ['quote_mgmt', 1, 1, 1, 'all'],
    ['quote_approve', 1, 1, 1, 'all'],
    ['quote_receive', 1, 1, 1, 'all'],
    ['products', 1, 1, 1, 'all'],
    ['stock', 1, 1, 1, 'all'],
    ['stock_count', 1, 1, 1, 'all'],
    ['movements', 1, 1, 1, 'all'],
    ['fuel', 1, 1, 1, 'all'],
    ['vehicle_tracking', 1, 1, 1, 'all'],
    ['fleet_map', 1, 1, 1, 'all'],
    ['assets', 1, 1, 1, 'all'],
    ['system_integrations', 0, 0, 0, 'all'],
    ['admin_sites', 0, 0, 0, 'all'],
    ['admin_categories', 0, 0, 0, 'all'],
    ['admin_subcats', 0, 0, 0, 'all'],
    ['admin_brands', 0, 0, 0, 'all'],
    ['admin_suppliers', 0, 0, 0, 'all'],
    ['admin_subareas', 0, 0, 0, 'all'],
    ['admin_currencies', 0, 0, 0, 'all'],
    ['admin_users', 0, 0, 0, 'all'],
    ['admin_system_flags', 0, 0, 0, 'all'],
    ['admin_permissions', 0, 0, 0, 'all'],
    ['site_transfer', 1, 1, 1, 'all'],
    ['guia_despacho', 1, 1, 1, 'all'],
    ['guia_receive', 1, 1, 1, 'all']
  ],
  office: [
    ['req_create', 1, 1, 0, 'all'],
    ['req_view', 1, 1, 0, 'all'],
    ['req_approve', 0, 0, 0, 'all'],
    ['quote_mgmt', 1, 1, 0, 'all'],
    ['quote_approve', 0, 0, 0, 'all'],
    ['quote_receive', 1, 1, 0, 'all'],
    ['products', 1, 1, 0, 'all'],
    ['stock', 1, 1, 0, 'all'],
    ['stock_count', 1, 1, 0, 'all'],
    ['movements', 1, 1, 0, 'all'],
    ['fuel', 1, 1, 0, 'all'],
    ['vehicle_tracking', 1, 1, 0, 'all'],
    ['fleet_map', 1, 0, 0, 'all'],
    ['assets', 1, 1, 0, 'all'],
    ['system_integrations', 0, 0, 0, 'all'],
    ['admin_sites', 0, 0, 0, 'all'],
    ['admin_categories', 0, 0, 0, 'all'],
    ['admin_subcats', 0, 0, 0, 'all'],
    ['admin_brands', 0, 0, 0, 'all'],
    ['admin_suppliers', 0, 0, 0, 'all'],
    ['admin_subareas', 0, 0, 0, 'all'],
    ['admin_currencies', 0, 0, 0, 'all'],
    ['admin_users', 0, 0, 0, 'all'],
    ['admin_system_flags', 0, 0, 0, 'all'],
    ['admin_permissions', 0, 0, 0, 'all'],
    ['site_transfer', 1, 1, 0, 'assigned'],
    ['guia_despacho', 1, 1, 0, 'all'],
    ['guia_receive', 1, 1, 0, 'all']
  ],
  user: [
    ['req_create', 1, 1, 0, 'assigned'],
    ['req_view', 1, 0, 0, 'assigned'],
    ['req_approve', 0, 0, 0, 'assigned'],
    ['quote_mgmt', 1, 0, 0, 'assigned'],
    ['quote_approve', 0, 0, 0, 'assigned'],
    ['quote_receive', 1, 1, 0, 'assigned'],
    ['products', 1, 0, 0, 'all'],       // View-only catalog
    ['stock', 1, 1, 0, 'assigned'],      // Own site stock management
    ['stock_count', 1, 1, 0, 'assigned'],// Own site stock count
    ['movements', 1, 1, 0, 'assigned'],  // Own site movements
    ['fuel', 1, 1, 0, 'assigned'],       // Own site fuel
    ['vehicle_tracking', 1, 1, 0, 'assigned'],
    ['fleet_map', 1, 0, 0, 'assigned'],
    ['assets', 1, 0, 0, 'assigned'],     // Own site assets
    ['system_integrations', 0, 0, 0, 'all'],
    ['admin_sites', 0, 0, 0, 'all'],
    ['admin_categories', 0, 0, 0, 'all'],
    ['admin_subcats', 0, 0, 0, 'all'],
    ['admin_brands', 0, 0, 0, 'all'],
    ['admin_suppliers', 0, 0, 0, 'all'],
    ['admin_subareas', 0, 0, 0, 'all'],
    ['admin_currencies', 0, 0, 0, 'all'],
    ['admin_users', 0, 0, 0, 'all'],
    ['admin_system_flags', 0, 0, 0, 'all'],
    ['admin_permissions', 0, 0, 0, 'all'],
    ['site_transfer', 1, 1, 0, 'assigned'],  // Own site transfers (sent or received)
    ['guia_despacho', 1, 1, 0, 'assigned'],  // Own site requisitions -> Guia Despacho
    ['guia_receive', 1, 1, 1, 'assigned']    // Receive incoming Guia Despacho for own site
  ],
  driver: [
    ['req_create', 0, 0, 0, 'assigned'],
    ['req_view', 0, 0, 0, 'assigned'],
    ['req_approve', 0, 0, 0, 'assigned'],
    ['quote_mgmt', 0, 0, 0, 'assigned'],
    ['quote_approve', 0, 0, 0, 'assigned'],
    ['quote_receive', 0, 0, 0, 'assigned'],
    ['products', 1, 0, 0, 'all'],       // View-only catalog
    ['stock', 0, 0, 0, 'assigned'],
    ['stock_count', 0, 0, 0, 'assigned'],
    ['movements', 0, 0, 0, 'assigned'],
    ['fuel', 1, 1, 0, 'assigned'],       // Fuel entry
    ['vehicle_tracking', 1, 1, 0, 'assigned'], // Own trips only
    ['fleet_map', 1, 0, 0, 'assigned'],
    ['assets', 0, 0, 0, 'assigned'],
    ['system_integrations', 0, 0, 0, 'all'],
    ['admin_sites', 0, 0, 0, 'all'],
    ['admin_categories', 0, 0, 0, 'all'],
    ['admin_subcats', 0, 0, 0, 'all'],
    ['admin_brands', 0, 0, 0, 'all'],
    ['admin_suppliers', 0, 0, 0, 'all'],
    ['admin_subareas', 0, 0, 0, 'all'],
    ['admin_currencies', 0, 0, 0, 'all'],
    ['admin_users', 0, 0, 0, 'all'],
    ['admin_system_flags', 0, 0, 0, 'all'],
    ['admin_permissions', 0, 0, 0, 'all'],
    ['site_transfer', 0, 0, 0, 'assigned'],
    ['guia_despacho', 0, 0, 0, 'assigned'],
    ['guia_receive', 0, 0, 0, 'assigned']
  ]
};

/**
 * Seeds roles and role_permissions if they do not exist
 * Works with better-sqlite3 instance
 */
function seedPermissions(sqlite) {
  try {
    const tableExists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='roles'").get();
    if (!tableExists) return;

    // Seed roles
    const insertRole = sqlite.prepare(`
      INSERT OR IGNORE INTO roles (id, name, description, is_system)
      VALUES (?, ?, ?, ?)
    `);

    for (const r of DEFAULT_ROLES) {
      insertRole.run(r.id, r.name, r.description, r.is_system);
    }

    // Seed permissions
    const insertPerm = sqlite.prepare(`
      INSERT OR IGNORE INTO role_permissions (role_id, module_key, can_view, can_edit, can_approve, site_scope)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const upsertGmPerm = sqlite.prepare(`
      INSERT INTO role_permissions (role_id, module_key, can_view, can_edit, can_approve, site_scope)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(role_id, module_key) DO UPDATE SET
        can_view = excluded.can_view,
        can_edit = excluded.can_edit,
        can_approve = excluded.can_approve,
        site_scope = excluded.site_scope
    `);

    for (const [roleId, perms] of Object.entries(ROLE_PERMISSIONS_DEFAULTS)) {
      for (const [moduleKey, canView, canEdit, canApprove, siteScope] of perms) {
        const seedPerm = roleId === 'gm' ? upsertGmPerm : insertPerm;
        seedPerm.run(roleId, moduleKey, canView, canEdit, canApprove, siteScope);
      }
    }
  } catch (err) {
    console.error('[seedPermissions] Warning:', err.message);
  }
}

module.exports = {
  DEFAULT_ROLES,
  MODULE_DEFINITIONS,
  ROLE_PERMISSIONS_DEFAULTS,
  seedPermissions
};

