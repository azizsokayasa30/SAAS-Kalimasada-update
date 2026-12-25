'use strict';

const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const crypto = require('crypto');
const bcrypt = require('bcrypt');

function newUuid() {
    return crypto.randomUUID();
}

const DB_PATH = path.join(__dirname, '../../data/billing.db');

let db = null;

function getDb() {
    if (db) return db;
    db = new sqlite3.Database(DB_PATH);
    try {
        db.configure('busyTimeout', 30000);
    } catch (_) { /* older sqlite3 */ }
    db.exec(
        'PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 30000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;'
    );
    return db;
}

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        getDb().run(sql, params, function onRun(err) {
            if (err) reject(err);
            else resolve({ id: this.lastID, changes: this.changes });
        });
    });
}

function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        getDb().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
    });
}

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        getDb().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
}

function parseTenant(row) {
    if (!row) return null;
    let settings = {};
    try {
        settings = row.settings ? JSON.parse(row.settings) : {};
    } catch (_) {
        settings = {};
    }
    return { ...row, settings };
}

const RESERVED_SUBDOMAINS = new Set([
    'manage', 'management', 'mobile', 'api', 'www', 'admin', 'mail', 'ftp', 'cdn', 'static', 'app', 'billing',
    '__master__',
]);
const MASTER_ONLY_SUBDOMAINS = new Set(['billing', '__master__']);

function isReservedSubdomain(subdomain) {
    return RESERVED_SUBDOMAINS.has(String(subdomain || '').toLowerCase());
}

function assertValidSubdomain(subdomain) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) {
        throw new Error('Subdomain wajib diisi: huruf kecil, angka, atau strip (tidak boleh diawali/diakhiri strip).');
    }
}

function resolveAdminCredentials(data, existing = null) {
    const username = String(data.admin_username ?? existing?.admin_username ?? 'admin').trim();
    if (!username) {
        throw new Error('Username admin tenant wajib diisi.');
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(username)) {
        throw new Error('Username admin hanya boleh huruf, angka, titik, strip, dan underscore.');
    }

    const rawPassword = data.admin_password !== undefined ? String(data.admin_password).trim() : '';
    let password;
    if (rawPassword) {
        password = rawPassword;
    } else if (existing?.admin_password) {
        password = existing.admin_password;
    } else {
        password = generatePassword(12);
    }
    if (password.length < 4) {
        throw new Error('Password admin minimal 4 karakter.');
    }

    return { admin_username: username, admin_password: password };
}

function defaultTenantSettings(tenant) {
    const creds = resolveAdminCredentials(
        {
            admin_username: tenant.admin_username ?? tenant.settings?.admin_username,
            admin_password: tenant.admin_password ?? tenant.settings?.admin_password,
        },
        null
    );
    try {
        const { seedSettingsForNewTenant } = require('./tenantSettingsManager');
        const full = seedSettingsForNewTenant({
            ...tenant,
            settings: creds,
        });
        return full;
    } catch (_) {
        return {
            ...creds,
            company_header: require('../companyBranding').DEFAULT_COMPANY_HEADER,
            company_name: require('../companyBranding').DEFAULT_COMPANY_HEADER,
            footer_info: `© ${new Date().getFullYear()} ${require('../companyBranding').DEFAULT_COMPANY_HEADER}`,
            contact_phone: tenant.owner_phone,
            server_port: process.env.PORT || '4555',
            timezone: 'Asia/Jakarta',
        };
    }
}

async function updateTenantSettings(tenantId, settingsObj) {
    await dbRun(
        `UPDATE tenants SET settings = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
        [JSON.stringify(settingsObj), tenantId]
    );
}

async function backfillTenantSettingsFromTemplate() {
    const { getFullSettingsForTenantId, saveFullSettingsForTenantId } = require('./tenantSettingsManager');
    const tenants = await dbAll('SELECT id FROM tenants WHERE deleted_at IS NULL');
    for (const row of tenants) {
        const tenant = await getTenantById(row.id);
        if (!tenant) continue;
        const keys = Object.keys(tenant.settings || {});
        if (keys.length < 15) {
            const full = await getFullSettingsForTenantId(row.id);
            await updateTenantSettings(row.id, full);
            console.log(`[tenantStore] settings backfilled for tenant #${row.id}`);
        }
    }
}

function generatePassword(length = 10) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#';
    let out = '';
    for (let i = 0; i < length; i++) {
        out += chars[Math.floor(Math.random() * chars.length)];
    }
    return out;
}

async function ensurePlatformSchema() {
    const fs = require('fs');
    const migrationPath = path.join(__dirname, '../../migrations/create_saas_platform_tables.sql');
    if (!fs.existsSync(migrationPath)) return;
    const sql = fs.readFileSync(migrationPath, 'utf8');
    const statements = sql.split(';').map((s) => s.trim()).filter(Boolean);
    for (const stmt of statements) {
        try {
            await dbRun(stmt);
        } catch (err) {
            const msg = String(err.message || '').toLowerCase();
            if (!msg.includes('already exists') && !msg.includes('duplicate')) {
                console.warn('[tenantStore] migration warn:', err.message);
            }
        }
    }
}

async function ensureMasterTenantSchema() {
    const fs = require('fs');
    const migrationPath = path.join(__dirname, '../../migrations/add_master_tenant.sql');
    if (!fs.existsSync(migrationPath)) return;
    const sql = fs.readFileSync(migrationPath, 'utf8');
    const statements = sql.split(';').map((s) => s.trim()).filter(Boolean);
    for (const stmt of statements) {
        try {
            await dbRun(stmt);
        } catch (err) {
            const msg = String(err.message || '').toLowerCase();
            if (!msg.includes('duplicate column') && !msg.includes('already exists')) {
                console.warn('[tenantStore] master tenant migration warn:', err.message);
            }
        }
    }
}

const TENANT_SCOPED_TABLES = [
    'customers', 'packages', 'invoices', 'payments', 'routers',
    'technicians', 'collectors', 'areas', 'app_settings', 'agents',
    'members', 'member_packages', 'expenses', 'income', 'odps',
    // Operasional & HR
    'installation_jobs', 'installation_job_status_history', 'trouble_reports',
    'employees', 'employee_attendance', 'employee_payroll', 'employee_leave_requests',
    'employee_overtime_requests',
    'customer_isolir_ledger',
    'attendance_branches', 'attendance_settings', 'attendance_shifts',
    // Gudang
    'warehouse_items', 'warehouse_inbound_batches', 'warehouse_units',
    // Keuangan tambahan
    'finance_categories', 'goods_invoices', 'goods_invoice_items',
    'collector_areas', 'collector_assignments', 'collector_payments',
    'collector_remittance_receipts',
    'voucher_revenue',
    'activity_logs',
    // Kepemilikan user PPPoE RADIUS (manual/gratis) per tenant
    'tenant_pppoe_users',
    // Kepemilikan profil PPPoE RADIUS per tenant
    'tenant_pppoe_profiles',
];

async function tableExists(tableName) {
    const row = await dbGet(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
        [tableName]
    );
    return !!row;
}

async function tableHasColumn(tableName, columnName) {
    const cols = await dbAll(`PRAGMA table_info(${tableName})`);
    return cols.some((c) => c.name === columnName);
}

async function ensureTenantIdColumns() {
    for (const table of TENANT_SCOPED_TABLES) {
        try {
            if (!(await tableExists(table))) continue;
            if (await tableHasColumn(table, 'tenant_id')) continue;
            await dbRun(`ALTER TABLE ${table} ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1`);
            await dbRun(`CREATE INDEX IF NOT EXISTS idx_${table}_tenant_id ON ${table}(tenant_id)`);
            console.log(`[tenantStore] tenant_id added → ${table}`);
        } catch (err) {
            const msg = String(err.message || '').toLowerCase();
            if (msg.includes('duplicate column')) continue;
            console.warn(`[tenantStore] tenant_id migration warn (${table}):`, err.message);
        }
    }
}

async function ensureSuperAdmin(email, password, name = 'Kalimasada Management') {
    const hash = await bcrypt.hash(password, 10);
    const existing = await dbGet('SELECT id FROM super_admins WHERE email = ?', [email]);
    if (existing) {
        await dbRun(
            `UPDATE super_admins SET password_hash = ?, name = ?, is_active = 1, updated_at = datetime('now','localtime') WHERE email = ?`,
            [hash, name, email]
        );
        return existing.id;
    }
    const result = await dbRun(
        `INSERT INTO super_admins (name, email, password_hash) VALUES (?, ?, ?)`,
        [name, email, hash]
    );
    return result.id;
}

async function verifySuperAdmin(email, password) {
    const row = await dbGet('SELECT * FROM super_admins WHERE email = ? AND is_active = 1', [email]);
    if (!row) return null;
    const ok = await bcrypt.compare(password, row.password_hash);
    return ok ? row : null;
}

async function listSubscriptionPlans() {
    return dbAll('SELECT * FROM subscription_plans WHERE is_active = 1 ORDER BY id');
}

async function listTenants({ includeDeleted = false, operationalOnly = false } = {}) {
    const clauses = [];
    if (!includeDeleted) clauses.push('t.deleted_at IS NULL');
    if (operationalOnly) clauses.push('COALESCE(t.is_master, 0) = 0');
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await dbAll(
        `SELECT t.*, sp.name as plan_name, sp.code as plan_code,
                sp.max_customers, sp.max_routers, sp.max_admins
         FROM tenants t
         LEFT JOIN subscription_plans sp ON sp.id = t.subscription_plan_id
         ${where}
         ORDER BY t.id DESC`
    );
    return rows.map(parseTenant);
}

async function listOperationalTenants() {
    return listTenants({ operationalOnly: true });
}

/** id + name only — for filter dropdowns (avoids parsing full settings JSON). */
async function listOperationalTenantsLite() {
    return dbAll(
        `SELECT t.id, t.name
         FROM tenants t
         WHERE t.deleted_at IS NULL AND COALESCE(t.is_master, 0) = 0
         ORDER BY t.name COLLATE NOCASE`
    );
}

async function getMasterTenant() {
    const row = await dbGet(
        `SELECT t.*, sp.name as plan_name, sp.code as plan_code,
                sp.max_customers, sp.max_routers, sp.max_admins
         FROM tenants t
         LEFT JOIN subscription_plans sp ON sp.id = t.subscription_plan_id
         WHERE COALESCE(t.is_master, 0) = 1 AND t.deleted_at IS NULL`
    );
    return parseTenant(row);
}

const MASTER_TENANT_SUBDOMAIN = 'billing';

async function migrateMasterTenantSubdomain() {
    const master = await getMasterTenant();
    if (!master) return null;
    if (String(master.subdomain || '').toLowerCase() === MASTER_TENANT_SUBDOMAIN) {
        return master;
    }
    const taken = await dbGet(
        `SELECT id FROM tenants WHERE subdomain = ? AND id != ? AND deleted_at IS NULL`,
        [MASTER_TENANT_SUBDOMAIN, master.id]
    );
    if (taken) {
        console.warn('[tenantStore] subdomain billing sudah dipakai tenant lain — skip migrate master');
        return master;
    }
    await dbRun(
        `UPDATE tenants SET subdomain = ?, slug = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
        [MASTER_TENANT_SUBDOMAIN, MASTER_TENANT_SUBDOMAIN, master.id]
    );
    console.log(`[tenantStore] master tenant #${master.id} subdomain → ${MASTER_TENANT_SUBDOMAIN}`);
    return getMasterTenant();
}

async function ensureMasterTenantLoginSettings() {
    const master = await getMasterTenant();
    if (!master) return null;
    const current = master.settings || {};
    if (current.admin_username && current.admin_password) {
        if (current.is_master_parent && current.auto_suspension_enabled === false) {
            return master;
        }
    }
    const creds = resolveAdminCredentials(
        {
            admin_username: current.admin_username || 'admin',
            admin_password: current.admin_password,
        },
        current
    );
    let full = {
        ...current,
        ...creds,
        is_master_parent: true,
        auto_suspension_enabled: false,
    };
    try {
        const { getFullSettingsForTenantId } = require('./tenantSettingsManager');
        const merged = await getFullSettingsForTenantId(master.id);
        full = {
            ...merged,
            ...creds,
            is_master_parent: true,
            auto_suspension_enabled: false,
        };
    } catch (_) { /* keep compact settings */ }
    await updateTenantSettings(master.id, full);
    return getMasterTenant();
}

async function ensureMasterTenant(data) {
    const existing = await getMasterTenant();
    if (existing) {
        throw new Error('Master tenant sudah ada.');
    }

    const settings = defaultTenantSettings({
        name: data.name,
        owner_email: data.owner_email,
        owner_phone: data.owner_phone,
        admin_username: data.admin_username || 'admin',
        admin_password: data.admin_password,
    });
    settings.is_master_parent = true;
    settings.auto_suspension_enabled = false;

    const insert = await dbRun(
        `INSERT INTO tenants (
            uuid, name, subdomain, slug, owner_name, owner_email, owner_phone,
            subscription_plan_id, subscription_starts_at, subscription_ends_at,
            status, settings, is_master, provisioned_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, datetime('now','localtime'), datetime('now','+10 years','localtime'), 'active', ?, 1, datetime('now','localtime'))`,
        [
            newUuid(),
            data.name,
            MASTER_TENANT_SUBDOMAIN,
            MASTER_TENANT_SUBDOMAIN,
            data.owner_name,
            data.owner_email,
            data.owner_phone,
            JSON.stringify(settings),
        ]
    );

    return getTenantById(insert.id);
}

async function getTenantById(id) {
    const row = await dbGet(
        `SELECT t.*, sp.name as plan_name, sp.code as plan_code,
                sp.max_customers, sp.max_routers, sp.max_admins
         FROM tenants t
         LEFT JOIN subscription_plans sp ON sp.id = t.subscription_plan_id
         WHERE t.id = ? AND t.deleted_at IS NULL`,
        [id]
    );
    return parseTenant(row);
}

async function getTenantBySubdomain(subdomain) {
    const row = await dbGet(
        `SELECT t.*, sp.name as plan_name, sp.code as plan_code,
                sp.max_customers, sp.max_routers, sp.max_admins
         FROM tenants t
         LEFT JOIN subscription_plans sp ON sp.id = t.subscription_plan_id
         WHERE t.subdomain = ? AND t.deleted_at IS NULL`,
        [String(subdomain).toLowerCase()]
    );
    return parseTenant(row);
}

/**
 * Resolve periode statistik tenant dari query/options.
 * Default: bulan & tahun saat ini. month=all|0 → rekap satu tahun penuh.
 */
function resolveStatsPeriod(options = {}) {
    const now = new Date();
    const yearRaw = options.year != null && String(options.year).trim() !== ''
        ? Number(options.year)
        : now.getFullYear();
    const year = Number.isFinite(yearRaw) && yearRaw >= 2000 && yearRaw <= 2100
        ? yearRaw
        : now.getFullYear();

    const monthRaw = options.month != null && String(options.month).trim() !== ''
        ? String(options.month).trim().toLowerCase()
        : String(now.getMonth() + 1);
    const isFullYear = monthRaw === 'all' || monthRaw === '0';
    let month = null;
    if (!isFullYear) {
        const m = Number(monthRaw);
        month = Number.isFinite(m) && m >= 1 && m <= 12 ? m : (now.getMonth() + 1);
    }

    const monthNames = [
        'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
        'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
    ];
    const label = isFullYear
        ? `Tahun ${year}`
        : `${monthNames[month - 1]} ${year}`;

    return {
        year,
        month: isFullYear ? 'all' : month,
        isFullYear,
        label,
        ymKey: isFullYear ? null : `${year}-${String(month).padStart(2, '0')}`,
        yearKey: String(year),
    };
}

/**
 * @param {number|string} tenantId
 * @param {object} [options] - Jika diberikan (atau options.periodFilter=true), filter
 *   pelanggan baru & tagihan ke periode. Tanpa options: tagihan all-time, baru = bulan ini
 *   (kompatibel pemanggil lama: dashboard, detail, master).
 * @param {string|number} [options.month] - 1–12 atau 'all' / 0 untuk satu tahun
 * @param {string|number} [options.year]
 * @param {boolean} [options.periodFilter] - paksa filter periode (default true jika month/year ada)
 */
async function getTenantStats(tenantId, options = {}) {
    const safeCount = async (table) => {
        if (!(await tableExists(table))) return 0;
        if (!(await tableHasColumn(table, 'tenant_id'))) return 0;
        const row = await dbGet(`SELECT COUNT(*) as c FROM ${table} WHERE tenant_id = ?`, [tenantId]);
        return row?.c || 0;
    };

    const hasExplicitPeriod = options != null && (
        options.periodFilter === true
        || (options.month != null && String(options.month).trim() !== '')
        || (options.year != null && String(options.year).trim() !== '')
    );
    const period = hasExplicitPeriod ? resolveStatsPeriod(options) : resolveStatsPeriod({});
    const filterInvoicesByPeriod = hasExplicitPeriod;

    const customers = { total: 0, active: 0, isolir: 0, inactive: 0, new: 0 };
    const invoices = { total: 0, paid: 0, unpaid: 0, isolir: 0 };

    if (await tableExists('customers') && (await tableHasColumn('customers', 'tenant_id'))) {
        const hasJoinDate = await tableHasColumn('customers', 'join_date');
        const hasCreatedAt = await tableHasColumn('customers', 'created_at');
        const joinExpr = hasJoinDate && hasCreatedAt
            ? 'COALESCE(join_date, created_at)'
            : hasJoinDate
                ? 'join_date'
                : hasCreatedAt
                    ? 'created_at'
                    : null;

        let newExpr = '0';
        const customerParams = [];
        if (joinExpr) {
            // "Baru" selalu berbasis periode (default: bulan berjalan; atau filter eksplisit)
            // Urutan ?: CASE dulu, lalu WHERE tenant_id
            if (period.isFullYear) {
                newExpr = `SUM(CASE WHEN strftime('%Y', date(${joinExpr})) = ? THEN 1 ELSE 0 END)`;
                customerParams.push(period.yearKey);
            } else {
                newExpr = `SUM(CASE WHEN strftime('%Y-%m', date(${joinExpr})) = ? THEN 1 ELSE 0 END)`;
                customerParams.push(period.ymKey);
            }
        }
        customerParams.push(tenantId);

        const {
            sqlIsActive,
            sqlIsIsolir,
            sqlIsInactive
        } = require('../customerStatus');
        const row = await dbGet(
            `SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN ${sqlIsActive('status')} THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN ${sqlIsIsolir('status')} THEN 1 ELSE 0 END) AS isolir,
                SUM(CASE WHEN ${sqlIsInactive('status')} THEN 1 ELSE 0 END) AS inactive,
                ${newExpr} AS new_count
             FROM customers
             WHERE tenant_id = ?`,
            customerParams
        );

        customers.total = row?.total || 0;
        customers.active = row?.active || 0;
        customers.isolir = row?.isolir || 0;
        customers.inactive = row?.inactive || 0;
        customers.new = row?.new_count || 0;
    }

    if (await tableExists('invoices') && (await tableHasColumn('invoices', 'tenant_id'))) {
        const hasInvoiceType = await tableHasColumn('invoices', 'invoice_type');
        const voucherExcl = hasInvoiceType
            ? "(i.invoice_type != 'voucher' OR i.invoice_type IS NULL)"
            : '1=1';
        const hasCustomerId = await tableHasColumn('invoices', 'customer_id');
        const joinCustomers = hasCustomerId ? 'LEFT JOIN customers c ON c.id = i.customer_id' : '';
        const { sqlIsIsolir } = require('../customerStatus');
        const isolirExpr = hasCustomerId
            ? `SUM(CASE WHEN i.status = 'unpaid' AND ${sqlIsIsolir('c.status')} THEN i.amount ELSE 0 END)`
            : '0';

        const invoiceParams = [tenantId];
        let periodSql = '';
        if (filterInvoicesByPeriod) {
            if (period.isFullYear) {
                periodSql = ` AND strftime('%Y', i.created_at) = ?`;
                invoiceParams.push(period.yearKey);
            } else {
                periodSql = ` AND strftime('%Y-%m', i.created_at) = ?`;
                invoiceParams.push(period.ymKey);
            }
        }

        const row = await dbGet(
            `SELECT
                COALESCE(SUM(i.amount), 0) AS total,
                COALESCE(SUM(CASE WHEN i.status = 'paid' THEN i.amount ELSE 0 END), 0) AS paid,
                COALESCE(SUM(CASE WHEN i.status = 'unpaid' THEN i.amount ELSE 0 END), 0) AS unpaid,
                COALESCE(${isolirExpr}, 0) AS isolir
             FROM invoices i
             ${joinCustomers}
             WHERE i.tenant_id = ? AND ${voucherExcl}${periodSql}`,
            invoiceParams
        );

        invoices.total = row?.total || 0;
        invoices.paid = row?.paid || 0;
        invoices.unpaid = row?.unpaid || 0;
        invoices.isolir = row?.isolir || 0;
    }

    return {
        customers,
        invoices,
        routers: await safeCount('routers'),
        period: filterInvoicesByPeriod ? period : null,
    };
}

// Harus sama dengan filter listOperationalTenants() agar total dashboard = jumlah di daftar tenant.
const OPERATIONAL_TENANT_WHERE = 't.deleted_at IS NULL AND COALESCE(t.is_master, 0) = 0';

async function getGlobalStats() {
    const tenants = await dbGet(`SELECT COUNT(*) as total FROM tenants t WHERE ${OPERATIONAL_TENANT_WHERE}`);
    const customers = await dbGet(
        `SELECT COUNT(*) as total FROM customers c
         JOIN tenants t ON t.id = c.tenant_id
         WHERE ${OPERATIONAL_TENANT_WHERE}`
    );
    return {
        totalTenants: tenants?.total || 0,
        totalCustomers: customers?.total || 0,
    };
}

async function getExtendedGlobalStats() {
    const base = await getGlobalStats();
    let totalRouters = 0;
    if (await tableExists('routers')) {
        const row = (await tableHasColumn('routers', 'tenant_id'))
            ? await dbGet(
                `SELECT COUNT(*) as total FROM routers r
                 JOIN tenants t ON t.id = r.tenant_id
                 WHERE ${OPERATIONAL_TENANT_WHERE}`
            )
            : await dbGet('SELECT COUNT(*) as total FROM routers');
        totalRouters = row?.total || 0;
    }
    return {
        ...base,
        totalRouters,
    };
}

async function logProvisionStep(tenantId, step, status, errorMessage = null) {
    await dbRun(
        `INSERT INTO tenant_provisioning_logs (tenant_id, step, status, error_message, started_at, completed_at)
         VALUES (?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))`,
        [tenantId, step, status, errorMessage]
    );
}

async function seedDefaultPackages(tenantId) {
    if (!(await tableHasColumn('packages', 'tenant_id'))) {
        await ensureTenantIdColumns();
    }
    const packages = [
        { name: 'Paket 10 Mbps', price: 150000, speed: '10M/10M' },
        { name: 'Paket 20 Mbps', price: 200000, speed: '20M/20M' },
        { name: 'Paket 50 Mbps', price: 350000, speed: '50M/50M' },
    ];
    for (const pkg of packages) {
        await dbRun(
            `INSERT INTO packages (name, speed, price, description, tenant_id, is_active)
             SELECT ?, ?, ?, ?, ?, 1
             WHERE NOT EXISTS (SELECT 1 FROM packages WHERE tenant_id = ? AND name = ?)`,
            [pkg.name, pkg.speed, pkg.price, `Kecepatan ${pkg.speed}`, tenantId, tenantId, pkg.name]
        );
    }
}

function releasedIdentifier(base, id) {
    const suffix = `__del_${id}`;
    const maxBase = 63 - suffix.length;
    return `${String(base).slice(0, maxBase)}${suffix}`;
}

async function loadSchemaCache(tableNames = []) {
    const existing = new Set(
        (await dbAll(`SELECT name FROM sqlite_master WHERE type = 'table'`)).map((r) => r.name)
    );
    const columns = new Map();
    const unique = [...new Set(tableNames.filter((t) => existing.has(t)))];
    await Promise.all(unique.map(async (table) => {
        const cols = await dbAll(`PRAGMA table_info(${table})`);
        columns.set(table, new Set(cols.map((c) => c.name)));
    }));
    return {
        hasTable: (table) => existing.has(table),
        hasColumn: (table, column) => columns.get(table)?.has(column) === true,
    };
}

async function safePurgeRun(sql, params = [], schema = null) {
    const table = String(sql).match(/\bFROM\s+(\w+)/i)?.[1]
        || String(sql).match(/\bUPDATE\s+(\w+)/i)?.[1]
        || String(sql).match(/\bINTO\s+(\w+)/i)?.[1]
        || '';
    if (table) {
        const exists = schema ? schema.hasTable(table) : await tableExists(table);
        if (!exists) return { changes: 0 };
    }
    try {
        return await dbRun(sql, params);
    } catch (err) {
        console.warn('[tenantStore] purge warn:', table || sql.slice(0, 60), err.message);
        return { changes: 0, error: err };
    }
}

async function deleteTenantScopedRows(table, tenantId, schema = null) {
    const exists = schema ? schema.hasTable(table) : await tableExists(table);
    if (!exists) return;
    const hasTenantId = schema
        ? schema.hasColumn(table, 'tenant_id')
        : await tableHasColumn(table, 'tenant_id');
    if (!hasTenantId) return;
    await dbRun(`DELETE FROM ${table} WHERE tenant_id = ?`, [tenantId]);
}

/**
 * Lepas / pindahkan FK lintas-tenant yang menahan paket tenant yang akan dihapus.
 * invoices.package_id NOT NULL → paket yang masih dipakai tenant lain di-reassign.
 */
async function releaseSharedPackageReferences(tenantId, schema = null) {
    const has = async (table, column = null) => {
        const exists = schema ? schema.hasTable(table) : await tableExists(table);
        if (!exists) return false;
        if (!column) return true;
        return schema ? schema.hasColumn(table, column) : tableHasColumn(table, column);
    };

    if (!(await has('packages'))) return;

    // FK opsional: null-kan referensi dari tenant lain.
    if (await has('customers', 'package_id')) {
        await safePurgeRun(
            `UPDATE customers SET package_id = NULL
             WHERE package_id IN (SELECT id FROM packages WHERE tenant_id = ?)
               AND (tenant_id IS NULL OR tenant_id != ?)`,
            [tenantId, tenantId],
            schema
        );
    }
    if (await has('installation_jobs', 'package_id')) {
        await safePurgeRun(
            `UPDATE installation_jobs SET package_id = NULL
             WHERE package_id IN (SELECT id FROM packages WHERE tenant_id = ?)
               AND (tenant_id IS NULL OR tenant_id != ?)`,
            [tenantId, tenantId],
            schema
        );
    }

    if (!(await has('invoices', 'package_id'))) return;

    // Satu query reassign — hindari UPDATE per-baris.
    await dbRun(
        `UPDATE packages
         SET tenant_id = (
           SELECT i.tenant_id
           FROM invoices i
           WHERE i.package_id = packages.id
             AND i.tenant_id IS NOT NULL
             AND i.tenant_id != ?
           GROUP BY i.tenant_id
           ORDER BY COUNT(*) DESC
           LIMIT 1
         )
         WHERE tenant_id = ?
           AND EXISTS (
             SELECT 1 FROM invoices i
             WHERE i.package_id = packages.id
               AND i.tenant_id IS NOT NULL
               AND i.tenant_id != ?
           )`,
        [tenantId, tenantId, tenantId]
    );
}

async function purgeTenantBillingData(tenantId) {
    const tid = Number(tenantId);
    if (!Number.isFinite(tid) || tid <= 0) return;

    const relationDeletes = [
        // Pelanggan / kolektor
        [`DELETE FROM customer_router_map WHERE customer_id IN (SELECT id FROM customers WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM collector_assignments WHERE customer_id IN (SELECT id FROM customers WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM collector_assignments WHERE collector_id IN (SELECT id FROM collectors WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM collector_areas WHERE collector_id IN (SELECT id FROM collectors WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM collector_payments WHERE collector_id IN (SELECT id FROM collectors WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM collector_payments WHERE customer_id IN (SELECT id FROM customers WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM collector_remittance_receipts WHERE collector_id IN (SELECT id FROM collectors WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM collector_field_notifications WHERE collector_id IN (SELECT id FROM collectors WHERE tenant_id = ?)`, [tid]],
        // Instalasi
        [`DELETE FROM installation_job_status_history WHERE job_id IN (SELECT id FROM installation_jobs WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM installation_job_equipment WHERE job_id IN (SELECT id FROM installation_jobs WHERE tenant_id = ?)`, [tid]],
        // Karyawan
        [`DELETE FROM employee_attendance WHERE employee_id IN (SELECT id FROM employees WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM employee_payroll WHERE employee_id IN (SELECT id FROM employees WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM employee_leave_requests WHERE employee_id IN (SELECT id FROM employees WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM employee_overtime_requests WHERE employee_id IN (SELECT id FROM employees WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM customer_isolir_ledger WHERE tenant_id = ?`, [tid]],
        // ODP / router
        [`DELETE FROM odp_connections WHERE from_odp_id IN (SELECT id FROM odps WHERE tenant_id = ?) OR to_odp_id IN (SELECT id FROM odps WHERE tenant_id = ?)`, [tid, tid]],
        [`DELETE FROM static_ip_pools WHERE router_id IN (SELECT id FROM routers WHERE tenant_id = ?)`, [tid]],
        // Invoice child
        [`DELETE FROM payments WHERE invoice_id IN (SELECT id FROM invoices WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM payment_gateway_transactions WHERE invoice_id IN (SELECT id FROM invoices WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM agent_payments WHERE invoice_id IN (SELECT id FROM invoices WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM agent_monthly_payments WHERE invoice_id IN (SELECT id FROM invoices WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM goods_invoice_items WHERE invoice_id IN (SELECT id FROM goods_invoices WHERE tenant_id = ?)`, [tid]],
        // Platform finance child
        [`DELETE FROM platform_tenant_invoice_items WHERE invoice_id IN (SELECT id FROM platform_tenant_invoices WHERE tenant_id = ?)`, [tid]],
        // Warehouse child
        [`DELETE FROM warehouse_units WHERE item_id IN (SELECT id FROM warehouse_items WHERE tenant_id = ?)`, [tid]],
        [`DELETE FROM warehouse_inbound_batches WHERE item_id IN (SELECT id FROM warehouse_items WHERE tenant_id = ?)`, [tid]],
    ];

    const ordered = [
        'installation_job_status_history',
        'installation_job_equipment',
        'installation_jobs',
        'employee_attendance',
        'employee_payroll',
        'employee_leave_requests',
        'employee_overtime_requests',
        'employees',
        'payment_gateway_transactions',
        'payments',
        'invoices',
        'goods_invoice_items',
        'goods_invoices',
        'collector_payments',
        'collector_assignments',
        'collector_areas',
        'collector_remittance_receipts',
        'collector_field_notifications',
        'customers',
        'collectors',
        'trouble_reports',
        'activity_logs',
        'voucher_revenue',
        'voucher_purchases',
        'static_ip_pools',
        'odp_connections',
        'odps',
        'warehouse_units',
        'warehouse_inbound_batches',
        'warehouse_items',
        'tenant_package_selections',
        'tenant_pppoe_profiles',
        'tenant_pppoe_users',
        'tenant_provisioning_logs',
        'platform_nms_graph_bindings',
        'platform_vpn_peers',
        'platform_tenant_invoice_items',
        'platform_tenant_invoices',
        'expenses',
        'income',
        'finance_categories',
        'members',
        'member_packages',
        'agents',
        'technicians',
        'packages',
        'routers',
        'areas',
        'app_settings',
        'attendance_branches',
        'attendance_settings',
        'attendance_shifts',
    ];

    const schemaTables = [
        ...ordered,
        'customer_router_map',
        'customers',
        'collectors',
        'packages',
        'invoices',
        'installation_jobs',
        'employees',
        'odps',
        'routers',
        'goods_invoices',
        'platform_tenant_invoices',
        'warehouse_items',
        'payments',
        'payment_gateway_transactions',
        'agent_payments',
        'agent_monthly_payments',
        'collector_assignments',
        'collector_areas',
        'collector_payments',
        'collector_remittance_receipts',
        'collector_field_notifications',
        'installation_job_status_history',
        'installation_job_equipment',
        'employee_attendance',
        'employee_payroll',
        'employee_leave_requests',
        'employee_overtime_requests',
        'odp_connections',
        'static_ip_pools',
        'goods_invoice_items',
        'platform_tenant_invoice_items',
        'warehouse_units',
        'warehouse_inbound_batches',
    ];
    const schema = await loadSchemaCache(schemaTables);

    for (const [sql, params] of relationDeletes) {
        await safePurgeRun(sql, params, schema);
    }
    await releaseSharedPackageReferences(tid, schema);
    for (const table of ordered) {
        await deleteTenantScopedRows(table, tid, schema);
    }
}

async function releaseTenantIdentifiers(id) {
    const row = await dbGet('SELECT subdomain, slug FROM tenants WHERE id = ?', [id]);
    if (!row) return;
    const subdomain = releasedIdentifier(row.subdomain.replace(/__del_\d+$/, ''), id);
    const slug = releasedIdentifier(row.slug.replace(/__del_\d+$/, ''), id);
    await dbRun(
        `UPDATE tenants SET subdomain = ?, slug = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
        [subdomain, slug, id]
    );
}

/** Bebaskan subdomain/slug dari tenant deleted/failed agar bisa dipakai lagi. */
async function reclaimSubdomainIfStale(subdomain) {
    const stale = await dbAll(
        `SELECT id FROM tenants
         WHERE (subdomain = ? OR slug = ? OR subdomain LIKE ? OR slug LIKE ?)
           AND (deleted_at IS NOT NULL OR status IN ('failed', 'deleted'))`,
        [subdomain, subdomain, `${subdomain}__del_%`, `${subdomain}__del_%`]
    );
    for (const row of stale) {
        await releaseTenantIdentifiers(row.id);
    }
}

async function releaseDeletedTenantSlugs() {
    const rows = await dbAll(
        `SELECT id, subdomain, slug FROM tenants
         WHERE deleted_at IS NOT NULL AND subdomain NOT LIKE '%__del_%'`
    );
    for (const row of rows) {
        await releaseTenantIdentifiers(row.id);
    }
}

function localSqlDateTime(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function createTenant(data) {
    const subdomain = String(data.subdomain || '').toLowerCase().trim();
    if (!String(data.name || '').trim()) throw new Error('Nama ISP wajib diisi.');
    assertValidSubdomain(subdomain);
    if (isReservedSubdomain(subdomain)) {
        throw new Error(`Subdomain "${subdomain}" tidak boleh digunakan.`);
    }
    await reclaimSubdomainIfStale(subdomain);
    const dup = await dbGet(
        `SELECT id FROM tenants WHERE (subdomain = ? OR slug = ?) AND deleted_at IS NULL AND status NOT IN ('failed', 'deleted')`,
        [subdomain, subdomain]
    );
    if (dup) throw new Error('Subdomain sudah digunakan.');

    // Paket & durasi tidak diisi dari form — default Starter, tanpa batas akhir.
    const planId = data.subscription_plan_id ? Number(data.subscription_plan_id) : 1;
    const plan = await dbGet('SELECT * FROM subscription_plans WHERE id = ?', [planId]);
    if (!plan) throw new Error('Paket subscription default tidak ditemukan.');

    const endsAtSql = data.subscription_months
        ? (() => {
            const endsAt = new Date();
            endsAt.setMonth(endsAt.getMonth() + Number(data.subscription_months));
            return localSqlDateTime(endsAt);
        })()
        : null;
    const settings = defaultTenantSettings({
        name: data.name,
        owner_email: data.owner_email,
        owner_phone: data.owner_phone,
        admin_username: data.admin_username,
        admin_password: data.admin_password,
    });

    const insert = await dbRun(
        `INSERT INTO tenants (
            uuid, name, subdomain, slug, owner_name, owner_email, owner_phone,
            subscription_plan_id, subscription_starts_at, subscription_ends_at,
            status, settings
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'), ?, 'provisioning', ?)`,
        [
            newUuid(),
            data.name,
            subdomain,
            subdomain,
            data.owner_name,
            data.owner_email,
            data.owner_phone,
            planId,
            endsAtSql,
            JSON.stringify(settings),
        ]
    );

    const tenantId = insert.id;

    try {
        await logProvisionStep(tenantId, 'create_record', 'completed');
        await logProvisionStep(tenantId, 'default_packages', 'skipped');
        await logProvisionStep(tenantId, 'default_settings', 'completed');

        await dbRun(
            `UPDATE tenants SET status = 'active', provisioned_at = datetime('now','localtime'), updated_at = datetime('now','localtime') WHERE id = ?`,
            [tenantId]
        );
        await logProvisionStep(tenantId, 'activate', 'completed');
    } catch (err) {
        await logProvisionStep(tenantId, 'provision_failed', 'failed', err.message);
        await dbRun(`UPDATE tenants SET status = 'failed', updated_at = datetime('now','localtime') WHERE id = ?`, [tenantId]);
        throw err;
    }

    return getTenantById(tenantId);
}

async function updateTenant(id, data) {
    const tenant = await getTenantById(id);
    if (!tenant) throw new Error('Tenant tidak ditemukan.');
    if (tenant.is_master) throw new Error('Master tenant tidak bisa diedit dari halaman tenant operasional.');
    const newName = String(data.name ?? tenant.name ?? '').trim();
    if (!newName) throw new Error('Nama ISP wajib diisi.');

    let subdomain = data.subdomain ? String(data.subdomain).toLowerCase().trim() : tenant.subdomain;
    if (subdomain !== tenant.subdomain) assertValidSubdomain(subdomain);
    if (isReservedSubdomain(subdomain)) {
        throw new Error(`Subdomain "${subdomain}" tidak boleh digunakan.`);
    }
    if (subdomain !== tenant.subdomain) {
        const dup = await dbGet('SELECT id FROM tenants WHERE subdomain = ? AND id != ? AND deleted_at IS NULL', [subdomain, id]);
        if (dup) throw new Error('Subdomain sudah digunakan.');
    }

    const months = data.subscription_months ? Number(data.subscription_months) : null;
    let endsAtSql = null;
    if (months) {
        const endsAt = new Date();
        endsAt.setMonth(endsAt.getMonth() + months);
        endsAtSql = localSqlDateTime(endsAt);
    }

    await dbRun(
        `UPDATE tenants SET
            name = ?, subdomain = ?, slug = ?, owner_name = ?, owner_email = ?, owner_phone = ?,
            subscription_plan_id = ?,
            subscription_ends_at = COALESCE(?, subscription_ends_at),
            updated_at = datetime('now','localtime')
         WHERE id = ?`,
        [
            newName,
            subdomain,
            subdomain,
            data.owner_name ?? tenant.owner_name,
            data.owner_email ?? tenant.owner_email,
            data.owner_phone ?? tenant.owner_phone,
            data.subscription_plan_id ?? tenant.subscription_plan_id,
            endsAtSql,
            id,
        ]
    );

    const settings = { ...(tenant.settings || {}) };
    let settingsChanged = false;

    if (newName !== tenant.name || subdomain !== tenant.subdomain) {
        const { DEFAULT_COMPANY_HEADER, isTenantLabel } = require('../companyBranding');
        if (!settings.company_header || isTenantLabel(settings.company_header, { name: tenant.name, subdomain: tenant.subdomain })) {
            settings.company_header = DEFAULT_COMPANY_HEADER;
        }
        if (!settings.company_name || isTenantLabel(settings.company_name, { name: tenant.name, subdomain: tenant.subdomain })) {
            settings.company_name = settings.company_header || DEFAULT_COMPANY_HEADER;
        }
        if (!settings.app_name || isTenantLabel(settings.app_name, { name: tenant.name, subdomain: tenant.subdomain })) {
            settings.app_name = settings.company_header || DEFAULT_COMPANY_HEADER;
        }
        settingsChanged = true;
    }
    if (data.owner_phone) {
        settings.contact_phone = data.owner_phone;
        settings.contact_whatsapp = data.owner_phone;
        settingsChanged = true;
    }

    if (data.admin_username !== undefined || (data.admin_password !== undefined && String(data.admin_password).trim())) {
        const creds = resolveAdminCredentials(data, {
            admin_username: settings.admin_username,
            admin_password: settings.admin_password,
        });
        settings.admin_username = creds.admin_username;
        settings.admin_password = creds.admin_password;
        settingsChanged = true;
    }

    if (settingsChanged) {
        await updateTenantSettings(id, settings);
    }

    return getTenantById(id);
}

/**
 * Ubah HANYA username & password admin tenant (dipakai tombol edit cepat di
 * halaman detail tenant management). Login admin tenant membaca langsung dari
 * tenant.settings.admin_username / admin_password (lihat resolveLoginCredentials),
 * jadi perubahan ini langsung berlaku untuk login.
 * Jika admin_password dikosongkan, password lama dipertahankan.
 */
function isBcryptHashValue(value) {
    return /^\$2[aby]\$\d{2}\$/.test(String(value || ''));
}

function resolveDisplayPassword(settings = {}, incomingPlain = '') {
    const incoming = String(incomingPlain || '').trim();
    if (incoming && !isBcryptHashValue(incoming)) return incoming;
    const storedPlain = String(settings.admin_password_plain || '').trim();
    if (storedPlain && !isBcryptHashValue(storedPlain)) return storedPlain;
    const stored = String(settings.admin_password || '').trim();
    if (stored && !isBcryptHashValue(stored)) return stored;
    return '';
}

async function updateTenantAdminCredentials(id, { admin_username, admin_password, admin_password_plain } = {}) {
    const tenant = await getTenantById(id);
    if (!tenant) throw new Error('Tenant tidak ditemukan.');

    const creds = resolveAdminCredentials(
        { admin_username, admin_password },
        {
            admin_username: tenant.settings?.admin_username,
            admin_password: tenant.settings?.admin_password,
        }
    );

    const displayPassword = resolveDisplayPassword(
        tenant.settings || {},
        admin_password_plain || admin_password
    );

    const settings = {
        ...(tenant.settings || {}),
        admin_username: creds.admin_username,
        admin_password: creds.admin_password,
    };
    if (displayPassword) settings.admin_password_plain = displayPassword;
    await updateTenantSettings(id, settings);
    return { ...creds, admin_password_plain: displayPassword };
}

async function suspendTenant(id, reason = 'Suspended by Super Admin') {
    await dbRun(
        `UPDATE tenants SET status = 'suspended', suspended_at = datetime('now','localtime'),
         suspension_reason = ?, updated_at = datetime('now','localtime') WHERE id = ? AND deleted_at IS NULL`,
        [reason, id]
    );
    return getTenantById(id);
}

async function activateTenant(id) {
    await dbRun(
        `UPDATE tenants SET status = 'active', suspended_at = NULL, suspension_reason = NULL,
         updated_at = datetime('now','localtime') WHERE id = ? AND deleted_at IS NULL`,
        [id]
    );
    return getTenantById(id);
}

async function deleteTenant(id) {
    const row = await dbGet('SELECT is_master FROM tenants WHERE id = ? AND deleted_at IS NULL', [id]);
    if (row?.is_master) {
        throw new Error('Master tenant tidak bisa dihapus dari halaman tenant operasional.');
    }

    // Satu transaksi untuk purge + soft-delete → lebih cepat & atomik.
    await dbRun('BEGIN IMMEDIATE');
    try {
        await purgeTenantBillingData(id);
        await releaseTenantIdentifiers(id);
        await dbRun(
            `UPDATE tenants SET status = 'deleted', deleted_at = datetime('now','localtime'),
             updated_at = datetime('now','localtime') WHERE id = ?`,
            [id]
        );
        await dbRun('COMMIT');
    } catch (err) {
        try { await dbRun('ROLLBACK'); } catch (_) { /* ignore */ }
        throw err;
    }
}

/** Sync nginx di background agar request hapus/tambah tenant tidak menunggu reload. */
function scheduleNginxTenantSync(reason = 'tenant-change') {
    setImmediate(() => {
        Promise.resolve()
            .then(() => {
                const nginxManager = require('./nginxManager');
                return nginxManager.syncTenantsAndApply();
            })
            .then((result) => {
                if (result && result.ok === false) {
                    console.warn(`[platform] nginx sync (${reason}):`, result.message || 'gagal');
                }
            })
            .catch((err) => {
                console.warn(`[platform] nginx sync (${reason}):`, err.message || err);
            });
    });
}

async function auditLog({ tenantId, actorType, actorId, action, details, ip }) {
    await dbRun(
        `INSERT INTO platform_audit_logs (tenant_id, actor_type, actor_id, action, details, ip_address)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [tenantId || null, actorType, actorId || null, action, details ? JSON.stringify(details) : null, ip || null]
    );
}

async function initPlatform() {
    await ensurePlatformSchema();
    await ensureMasterTenantSchema();
    try {
        await migrateMasterTenantSubdomain();
        await ensureMasterTenantLoginSettings();
    } catch (err) {
        console.warn('[tenantStore] master tenant subdomain/login:', err.message);
    }
    try {
        const { ensureMasterMirrorSchema } = require('./masterCustomerCopyService');
        await ensureMasterMirrorSchema();
    } catch (err) {
        console.warn('[tenantStore] master customer mirror schema:', err.message);
    }
    try {
        const { ensureMasterPackageSchema } = require('./masterPackageService');
        await ensureMasterPackageSchema();
    } catch (err) {
        console.warn('[tenantStore] master package schema:', err.message);
    }
    try {
        const { ensureFinanceSchema } = require('./platformFinanceService');
        await ensureFinanceSchema();
    } catch (err) {
        console.warn('[tenantStore] finance schema:', err.message);
    }
    try {
        const { ensurePlatformSettingsSchema } = require('./platformSettingsService');
        await ensurePlatformSettingsSchema();
    } catch (err) {
        console.warn('[tenantStore] platform settings schema:', err.message);
    }
    try {
        const { ensurePopSchema } = require('./popService');
        await ensurePopSchema();
    } catch (err) {
        console.warn('[tenantStore] pop schema:', err.message);
    }
    try {
        const { migrateLegacyPaymentToPlatform } = require('./paymentGatewaySync');
        await migrateLegacyPaymentToPlatform();
    } catch (err) {
        console.warn('[tenantStore] payment gateway migrate:', err.message);
    }
    await ensureTenantIdColumns();
    await releaseDeletedTenantSlugs();
    await backfillTenantSettingsFromTemplate();
    await ensureSuperAdmin('management@kalimasada', 'kalimasada123', 'Kalimasada Management');
    console.log('[platform] SaaS platform initialized');
}

module.exports = {
    initPlatform,
    listSubscriptionPlans,
    listTenants,
    listOperationalTenants,
    listOperationalTenantsLite,
    getMasterTenant,
    ensureMasterTenant,
    migrateMasterTenantSubdomain,
    ensureMasterTenantLoginSettings,
    MASTER_TENANT_SUBDOMAIN,
    MASTER_ONLY_SUBDOMAINS,
    getTenantById,
    getTenantBySubdomain,
    getTenantStats,
    resolveStatsPeriod,
    getGlobalStats,
    getExtendedGlobalStats,
    OPERATIONAL_TENANT_WHERE,
    createTenant,
    updateTenant,
    updateTenantAdminCredentials,
    suspendTenant,
    activateTenant,
    deleteTenant,
    scheduleNginxTenantSync,
    verifySuperAdmin,
    auditLog,
    isReservedSubdomain,
    updateTenantSettings,
    getDb,
    dbRun,
    dbGet,
    dbAll,
};
